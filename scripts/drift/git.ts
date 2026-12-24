import { execFile } from "node:child_process"
import { mkdir, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

const exec = promisify(execFile)
const cache =
  process.env.DRIFT_CACHE_DIR ??
  join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "opencode-mcp-extensions", "drift")
const oid = /^[a-f0-9]{40,64}$/

async function git(args: string[], noMatchesOK = false) {
  try {
    return (
      await exec("git", args, {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        timeout: 180000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
      })
    ).stdout
  } catch (error) {
    if (noMatchesOK && error instanceof Error && "code" in error && error.code === 1) return ""
    throw error
  }
}
function newestV2(refs: string) {
  const tags = refs.split("\n").flatMap((line) => {
    const match = /^\S+\s+refs\/tags\/(v2\.(\d+)\.(\d+))$/.exec(line)
    return match ? [{ tag: match[1], minor: Number(match[2]), patch: Number(match[3]) }] : []
  })
  tags.sort((a, b) => b.minor - a.minor || b.patch - a.patch)
  if (!tags.length) throw new Error("No stable OpenCode V2 release tags found.")
  return tags[0].tag
}
export async function latestOpenCode() {
  return newestV2(
    await git(["ls-remote", "--tags", "--refs", "https://github.com/anomalyco/opencode.git", "refs/tags/v2.*"]),
  )
}
export type TreeEntry = { type: "blob" | "tree"; sha: string; path: string }
export interface Upstream {
  repo: string
  ref: string
  commit: string
  tree: TreeEntry[]
  read(path: string): Promise<string>
  grep(pattern: string, paths: string[]): Promise<{ path: string; match: string }[]>
  diff(
    base: string,
    criticalPaths?: readonly string[],
    maxBytes?: number,
    trackedPaths?: readonly string[],
  ): Promise<string>
}

const auditMaxBytes = 48 * 1024

function bounded(text: string, limit = auditMaxBytes) {
  const clean = text.trimEnd()
  if (Buffer.byteLength(clean) <= limit) return clean
  const lines = clean.split("\n")
  let end = lines.length
  const marker = "[AUDIT TRUNCATED: omitted remaining lines/hunks]"
  while (end > 0 && Buffer.byteLength(lines.slice(0, end).join("\n") + `\n${marker}`) > limit) end--
  return `${lines.slice(0, end).join("\n")}\n${marker}`
}

/** Fetch upstream data without checking out or executing any upstream files. Always resolve the live ref first. */
export async function upstream(repo: string, ref = "HEAD"): Promise<Upstream> {
  if (!/^(modelcontextprotocol\/(?:modelcontextprotocol|ext-[\w-]+)|anomalyco\/opencode)$/.test(repo))
    throw new Error(`Unexpected upstream repo: ${repo}`)
  const url = `https://github.com/${repo}.git`
  const refs = await git(["ls-remote", "--symref", url, ref, ...(ref === "HEAD" ? [] : [`${ref}^{}`])])
  const lines = refs
    .trim()
    .split("\n")
    .map((line) => line.split("\t"))
  const revision = (lines.find(([, name]) => name === `${ref}^{}`) ??
    lines.find(([sha, name]) => name === ref && oid.test(sha)))?.[0]
  if (!revision || !oid.test(revision)) throw new Error(`Cannot resolve ${repo} ${ref}.`)
  const label =
    ref === "HEAD"
      ? (lines.find(([s]) => s.startsWith("ref: refs/heads/"))?.[0].slice("ref: refs/heads/".length) ?? ref)
      : ref.replace(/^refs\/tags\//, "")
  const dir = join(cache, repo + ".git")
  await mkdir(dir, { recursive: true })
  if (!(await stat(join(dir, "HEAD")).catch(() => undefined))) await git(["init", "--quiet", "--bare", dir])
  const local = (args: string[], noMatchesOK = false) => git(["--git-dir", dir, ...args], noMatchesOK)
  try {
    await local(["cat-file", "-e", `${revision}^{commit}`])
  } catch {
    await local(["fetch", "--quiet", "--no-tags", "--depth=1", url, revision])
  }
  const commit = (await local(["rev-parse", `${revision}^{commit}`])).trim()
  const raw = await local(["ls-tree", "-r", "-t", "-z", commit])
  const tree = raw
    .split("\0")
    .filter(Boolean)
    .flatMap((row) => {
      const m = /^\d+ (blob|tree) ([a-f0-9]+)\t([\s\S]+)$/.exec(row)
      return m ? [{ type: m[1] as "blob" | "tree", sha: m[2], path: m[3] }] : []
    })
  return {
    repo,
    ref: label,
    commit,
    tree,
    read: (path) => local(["show", `${commit}:${path}`]),
    async grep(pattern, paths) {
      const result = await local(
        ["grep", "--no-color", "--full-name", "--null", "-I", "-H", "-o", "-E", "-e", pattern, commit, "--", ...paths],
        true,
      )
      // git prints <commit>:<path>\0<match>\n; the match pattern is single-line.
      return [...result.matchAll(/(?:^|\n)[a-f0-9]+:([^\0]+)\0([^\n]+)/g)].map(([, path, match]) => ({ path, match }))
    },
    async diff(base, criticalPaths = [], maxBytes = auditMaxBytes, trackedPaths = criticalPaths) {
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 1024)
        throw new Error("Audit byte limit must be an integer of at least 1024 bytes.")
      if (!oid.test(base)) throw new Error("Audit base must be a full Git commit SHA.")
      try {
        await local(["cat-file", "-e", `${base}^{commit}`])
      } catch {
        // Only audit old history on demand. Fetching into a bare cache never executes upstream code.
        await local(["fetch", "--quiet", "--no-tags", url, base])
      }
      await local(["cat-file", "-e", `${base}^{commit}`])
      if ((await local(["rev-parse", "--is-shallow-repository"])).trim() === "true") {
        // Depth-one snapshots cannot reliably enumerate intervening commits. Expand once, only for an audit.
        await local(["fetch", "--quiet", "--no-tags", "--unshallow", url])
      }
      const range = `${base}..${commit}`
      const [tracked, log, status, stat, patch] = await Promise.all([
        trackedPaths.length
          ? local(["log", "--format=%h %s", "--max-count=40", range, "--", ...trackedPaths])
          : Promise.resolve(""),
        local(["log", "--format=%h %s", "--max-count=40", range]),
        local(["diff", "--name-status", base, commit], true),
        local(["diff", "--stat", "--stat-width=80", base, commit], true),
        criticalPaths.length
          ? local(["diff", "--unified=3", base, commit, "--", ...criticalPaths], true)
          : Promise.resolve(""),
      ])
      const changed = status.trim() || "(no changed paths)"
      const summary = stat.trim() || "(no stat)"
      const subjects = log.trim() || "(no commit subjects; the refs may point to the same history position)"
      const header = [
        `compare: ${base}...${commit}`,
        "tracked-path commit subjects (max 40):",
        bounded(tracked.trim() || "(none)", Math.min(3 * 1024, Math.floor(maxBytes / 8))),
        "commit subjects (max 40):",
        bounded(subjects, Math.min(3 * 1024, Math.floor(maxBytes / 8))),
        "name-status:",
        bounded(changed, Math.min(3 * 1024, Math.floor(maxBytes / 8))),
        "stat:",
        bounded(summary, Math.min(2 * 1024, Math.floor(maxBytes / 12))),
        "critical-path unified patch:",
      ].join("\n")
      const patchLimit = Math.max(512, maxBytes - Buffer.byteLength(header) - 1)
      return bounded(`${header}\n${bounded(patch.trim() || "(no critical-path patch)", patchLimit)}`, maxBytes)
    },
  }
}

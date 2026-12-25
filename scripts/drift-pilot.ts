/** Evidence, validation and rendering for the Agentic Workflows drift audit pilot. */
import { execFile, spawnSync } from "node:child_process"
import { writeFileSync } from "node:fs"
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { placePilotReport, plainText, scopes, type Scope } from "./drift-pr.ts"

const exec = promisify(execFile)
export const commentMarker = "<!-- drift-audit-pilot -->"

const oid = /^[a-f0-9]{40}$/
// Git's empty tree: a newly tracked source is compared against it.
const emptyTree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"
const upstreamRepo = /^(?:modelcontextprotocol\/(?:modelcontextprotocol|ext-[\w-]+)|anomalyco\/opencode)$/

type Reference = { sources: Record<string, SourceRecord> }
type SourceRecord = {
  repo: string
  ref: string
  commit: string
  facts: Record<string, string>
  files: Record<string, string>
}
export type Source = {
  name: string
  repo: string
  before: { ref: string; commit: string }
  after: { ref: string; commit: string }
  commits: { sha: string; subject: string }[]
  paths: string[]
  watched: string[]
  facts: { name: string; before?: string; after?: string }[]
}
export type Evidence = { head: string; sources: Source[]; files: string[] }
export type Result = { name: string; ok: boolean; note?: string }

// In the order a reviewer cares about them. The legend under the table explains the icons it uses.
const impacts = {
  action: { icon: "⛔", meaning: "Needs work before merging" },
  divergence: { icon: "🔀", meaning: "The plugin behaves differently on purpose" },
  updated: { icon: "🔧", meaning: "Touches the plugin, and this PR already updates it" },
  covered: { icon: "✅", meaning: "Touches the plugin, and existing code already handles it" },
  none: { icon: "⚪", meaning: "No effect on this plugin" },
} as const
type Impact = keyof typeof impacts

export type Findings = {
  verdict: "merge" | "do not merge yet"
  summary: string
  changes: {
    source: string
    title: string
    impact: Impact
    meaning: string
    commits: string[]
    files: string[]
    local: string[]
    /** Only for impact "action": what to do, and the evidence. */
    fix?: string
    why?: string
  }[]
  unverified: string[]
}

export function slug(name: string) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
}

/** Sources whose reviewed commit moved, with everything that changed between the two recorded versions. */
export function changedSources(base: Reference, head: Reference) {
  return Object.entries(head.sources).flatMap(([name, after]) => {
    const before = base.sources[name] ?? { ref: "new", commit: emptyTree, facts: {}, files: {} }
    if (before.commit === after.commit) return []
    if (!upstreamRepo.test(after.repo)) throw new Error(`Unexpected upstream repository: ${after.repo}`)
    if (!oid.test(before.commit) || !oid.test(after.commit)) throw new Error(`Unexpected commit id in ${name}.`)
    const differing = <T>(a: Record<string, T>, b: Record<string, T>) =>
      [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((key) => a[key] !== b[key]).sort()
    return [
      {
        name,
        repo: after.repo,
        before: { ref: before.ref, commit: before.commit },
        after: { ref: after.ref, commit: after.commit },
        watched: differing(before.files, after.files),
        facts: differing(before.facts, after.facts).map((key) => ({
          name: key,
          before: before.facts[key],
          after: after.facts[key],
        })),
      },
    ]
  })
}

async function git(dir: string, ...args: string[]) {
  return (await exec("git", ["--git-dir", dir, ...args], { maxBuffer: 256 * 1024 * 1024 })).stdout
}

async function upstreamCommits(repo: string, before: string, after: string) {
  const token = process.env.GH_TOKEN
  const commits: Source["commits"] = []
  for (let page = 1; page <= 5; page++) {
    const response = await fetch(`https://api.github.com/repos/${repo}/compare/${before}...${after}?page=${page}`, {
      headers: { Accept: "application/vnd.github+json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      signal: AbortSignal.timeout(60_000),
    })
    if (!response.ok) throw new Error(`Cannot compare ${repo}: HTTP ${response.status}.`)
    const { commits: batch } = (await response.json()) as { commits: { sha: string; commit: { message: string } }[] }
    commits.push(...batch.map(({ sha, commit }) => ({ sha, subject: commit.message.split("\n")[0] })))
    if (batch.length < 100) break
  }
  return commits
}

/** Write the full upstream patch and source tree of every changed source. Upstream files are never executed. */
export async function collectEvidence(base: Reference, head: Reference, out: string): Promise<Source[]> {
  const sources: Source[] = []
  for (const source of changedSources(base, head)) {
    const dir = join(out, slug(source.name))
    const bare = join(dir, "repo.git")
    const tree = join(dir, "src")
    await mkdir(tree, { recursive: true })
    await exec("git", ["init", "--quiet", "--bare", bare])
    const { before, after } = source
    await git(
      bare,
      "fetch",
      "--quiet",
      "--no-tags",
      "--depth=1",
      `https://github.com/${source.repo}.git`,
      ...(before.commit === emptyTree ? [] : [before.commit]),
      after.commit,
    )
    const range = [before.commit, after.commit]
    const paths = (await git(bare, "diff", "--name-only", "--no-renames", ...range)).split("\n").filter(Boolean)
    const commits = before.commit === emptyTree ? [] : await upstreamCommits(source.repo, before.commit, after.commit)
    await git(bare, "--work-tree", tree, "checkout", "--quiet", after.commit, "--", ".")
    await writeFile(
      join(dir, "watched.patch"),
      source.watched.length ? await git(bare, "diff", "--unified=8", ...range, "--", ...source.watched) : "",
    )
    await writeFile(join(dir, "stat.txt"), await git(bare, "diff", "--stat", "--stat-width=160", ...range))
    await writeFile(join(dir, "commits.txt"), commits.map((c) => `${c.sha} ${c.subject}`).join("\n") + "\n")
    await writeFile(join(dir, "facts.json"), JSON.stringify(source.facts, null, 2) + "\n")
    await writeFile(join(dir, "watched.txt"), source.watched.join("\n") + "\n")
    sources.push({ ...source, commits, paths })
  }
  return sources
}

/** Run the repository checks outside the agent, so their results cannot be talked into passing. */
export function runChecks(
  versions: readonly string[],
  probe: boolean,
  out: string,
  scripts: Record<string, string>,
): Result[] {
  const run = (name: string, args: string[], env: Record<string, string> = {}): Result => {
    const done = spawnSync("bun", ["run", ...args], {
      encoding: "utf8",
      env: { ...process.env, ...env },
      maxBuffer: 64 * 1024 * 1024,
      timeout: 15 * 60_000,
    })
    const log = `${done.stdout ?? ""}${done.stderr ?? ""}${done.error?.message ?? ""}`
    writeFileSync(join(out, `${slug(name)}.log`), log)
    const count = (label: string) => [...log.matchAll(new RegExp(`^ℹ ${label} (\\d+)$`, "gm"))].at(-1)?.[1]
    const passed = count("pass")
    const note = passed ? `${passed} passed, ${count("skipped") ?? 0} skipped` : undefined
    return { name, ok: done.status === 0, ...(note ? { note } : {}) }
  }
  const checks: [name: string, script: string, env?: Record<string, string>][] = [
    ["Format", "format:check"],
    ["Types", "typecheck"],
    ["Tests", "test"],
    ...(probe ? [["OpenCode CLI probe", "drift:probe"] as [string, string]] : []),
    ...versions.map((version): [string, string, Record<string, string>] => [
      `Desktop ${version}`,
      "smoke:desktop",
      { TEST_OPENCODE_VERSION: version, TEST_DESKTOP_SMOKE_SOFTWARE: "1" },
    ]),
  ]
  // A replayed older tree may not have every check yet; that is not a failure.
  return checks.filter(([, script]) => script in scripts).map(([name, script, env]) => run(name, [script], env))
}

const text = (value: unknown, limit: number) =>
  typeof value === "string" && !!value.trim() && value.length <= limit && !/[\r\n]/.test(value)
const list = (value: unknown): value is unknown[] => Array.isArray(value)
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !list(value) ? (value as Record<string, unknown>) : {}

/** Everything that keeps findings from being publishable. Claims must point at evidence that exists. */
export function findingProblems(value: unknown, evidence: Evidence): string[] {
  const problems: string[] = []
  const findings = record(value)
  const expect = (ok: boolean, message: string) => {
    if (!ok) problems.push(message)
  }
  const changes = list(findings.changes) ? findings.changes.map(record) : []
  expect(["merge", "do not merge yet"].includes(findings.verdict as string), 'verdict: "merge" or "do not merge yet".')
  expect(text(findings.summary, 240), "summary: one line, at most 240 characters.")
  expect(
    list(findings.unverified) && findings.unverified.every((note) => text(note, 240)),
    "unverified: an array of single lines, at most 240 characters each.",
  )
  expect(
    (findings.verdict === "do not merge yet") === changes.some((change) => change.impact === "action"),
    'verdict is "do not merge yet" exactly when a change has impact "action".',
  )
  expect(changes.length >= 1 && changes.length <= 12, "changes: 1 to 12 entries; group related upstream edits.")
  const local = new Set(evidence.files)
  for (const [index, change] of changes.entries()) {
    const at = `changes[${index}]`
    const source = evidence.sources.find((item) => item.name === change.source)
    expect(!!source, `${at}.source: one of ${evidence.sources.map((item) => `"${item.name}"`).join(", ")}.`)
    expect(text(change.title, 100), `${at}.title: one line, at most 100 characters.`)
    expect(Object.hasOwn(impacts, change.impact as string), `${at}.impact: one of ${Object.keys(impacts).join(", ")}.`)
    expect(text(change.meaning, 240), `${at}.meaning: one line, at most 240 characters.`)
    if (change.impact === "action") {
      expect(text(change.fix, 300), `${at}.fix: what to do, one line, at most 300 characters.`)
      expect(text(change.why, 1_000), `${at}.why: the evidence, one line, at most 1000 characters.`)
    }
    for (const key of ["commits", "files", "local"] as const) expect(list(change[key]), `${at}.${key}: an array.`)
    const commits = list(change.commits) ? (change.commits as string[]) : []
    const files = list(change.files) ? (change.files as string[]) : []
    expect(commits.length + files.length > 0, `${at}: name at least one upstream commit or file.`)
    for (const sha of commits)
      expect(
        /^[a-f0-9]{7,40}$/.test(sha) && !!source?.commits.some((item) => item.sha.startsWith(sha)),
        `${at}.commits: ${sha} is not in ${change.source}'s commits.txt.`,
      )
    for (const file of files)
      expect(!!source?.paths.includes(file), `${at}.files: ${file} did not change in ${change.source}.`)
    const own = list(change.local) ? (change.local as string[]) : []
    expect(own.length <= 3, `${at}.local: at most the three most relevant files.`)
    for (const file of own) expect(local.has(file), `${at}.local: ${file} is not a file of this repository.`)
  }
  for (const source of evidence.sources) {
    const own = changes.filter((change) => change.source === source.name)
    expect(own.length > 0, `changes: cover ${source.name}.`)
    const covered = new Set(own.flatMap((change) => (list(change.files) ? (change.files as string[]) : [])))
    const missed = source.watched.filter((file) => !covered.has(file))
    expect(!missed.length, `changes: these watched ${source.name} files are in no entry's files: ${missed.join(", ")}`)
  }
  return problems
}

const bullets = (items: readonly string[]) => items.map((item) => `- ${item}`).join("\n")
const details = (summary: string, body: string) => `<details>\n<summary>${summary}</summary>\n\n${body}\n\n</details>`
const code = (value: string) => `\`${value.replace(/[`|\r\n]/g, "")}\``
const urlPath = (value: string) => value.split("/").map(encodeURIComponent).join("/")
const count = (amount: number, noun: string) => `${amount} ${noun}${amount === 1 ? "" : "s"}`

/** What a reviewer reads: verdict, what to fix, what else changed, what was checked. */
export function renderReport(
  findings: Findings,
  evidence: Evidence,
  results: readonly Result[],
  context: { repository: string; runUrl: string; model: string },
) {
  const failed = results.filter((result) => !result.ok)
  const sourceOf = (name: string) => evidence.sources.find((source) => source.name === name)!
  const upstreamLink = (change: Findings["changes"][number]) => {
    const source = sourceOf(change.source)
    const commit = source.commits.find((item) => change.commits.some((sha) => item.sha.startsWith(sha)))
    return commit
      ? `https://github.com/${source.repo}/commit/${commit.sha}`
      : `https://github.com/${source.repo}/blob/${source.after.commit}/${urlPath(change.files[0])}`
  }
  const local = (files: readonly string[]) =>
    files
      .map((file) => `[${code(file)}](https://github.com/${context.repository}/blob/${evidence.head}/${urlPath(file)})`)
      .join(", ")
  const fixes = [
    ...failed.map((result) => `**${plainText(result.name)} failed.** See the [run log](${context.runUrl}).`),
    ...findings.changes
      .filter((change) => change.impact === "action")
      .map((change) =>
        [
          // Comments keep line breaks as written.
          `**${plainText(change.title, 100)}**`,
          plainText(change.meaning, 240),
          `**Fix:** ${plainText(change.fix!, 300)}`,
          `<sub>[Upstream change](${upstreamLink(change)})${change.local.length ? ` · here: ${local(change.local)}` : ""}</sub>`,
          details("Evidence", plainText(change.why!, 1_000)),
        ].join("\n"),
      ),
  ]
  const order = Object.keys(impacts)
  const rest = findings.changes
    .filter((change) => change.impact !== "action")
    .sort((a, b) => order.indexOf(a.impact) - order.indexOf(b.impact))
  const table = (changes: typeof rest) =>
    [
      "| Effect | Change | What it means for this plugin |",
      "| :---: | --- | --- |",
      ...changes.map((change) => {
        const where = change.local.length && change.impact !== "none" ? `<br><sub>${local(change.local)}</sub>` : ""
        return `| ${impacts[change.impact].icon} | [${plainText(change.title, 100)}](${upstreamLink(change)}) | ${plainText(change.meaning, 240)}${where} |`
      }),
    ].join("\n")
  const legend = (changes: typeof rest) =>
    `<sub>${Object.entries(impacts)
      .filter(([impact]) => changes.some((change) => change.impact === impact))
      .map(([, { icon, meaning }]) => `${icon} ${meaning}`)
      .join("<br>")}</sub>`
  // Changes without any effect are only interesting when there is nothing else to show.
  const relevant = rest.filter((change) => change.impact !== "none")
  const quiet = relevant.length || fixes.length ? rest.filter((change) => change.impact === "none") : []
  const shown = quiet.length ? relevant : rest
  const checked = results
    .map((result) => `${result.ok ? "✅" : "❌"} ${plainText(result.name)}${result.note ? ` (${result.note})` : ""}`)
    .join(" · ")
  const sources = evidence.sources.map((source) => {
    const range = `${source.before.commit.slice(0, 7)}...${source.after.commit.slice(0, 7)}`
    const compare = `https://github.com/${source.repo}/compare/${source.before.commit}...${source.after.commit}`
    const watched = source.watched.map(
      (file) => `[${code(file)}](https://github.com/${source.repo}/blob/${source.after.commit}/${urlPath(file)})`,
    )
    return [
      `**${plainText(source.name)}** [${range}](${compare}): ${count(source.commits.length, "commit")}, ${count(source.paths.length, "changed file")}, ${source.watched.length} of them watched`,
      ...(watched.length ? [bullets(watched.slice(0, 30))] : []),
    ].join("\n\n")
  })
  return [
    fixes.length ? "## ⛔ Pilot audit: do not merge yet" : "## ✅ Pilot audit: safe to merge",
    failed.length && findings.verdict === "merge"
      ? "A check failed, so this cannot be merged whatever the upstream changes mean."
      : plainText(findings.summary, 240),
    ...(fixes.length
      ? [
          "### ⛔ Fix before merging",
          fixes.map((item, index) => `${index + 1}. ${item.replaceAll("\n", "\n   ")}`).join("\n"),
        ]
      : []),
    ...(shown.length
      ? [fixes.length ? "### Also changed upstream" : "### Effect on this plugin", table(shown), legend(shown)]
      : []),
    ...(quiet.length ? [details(`${count(quiet.length, "change")} with no effect here`, table(quiet))] : []),
    `**Checked:** ${checked}`,
    ...(findings.unverified.length
      ? [`**Not checked:**\n${bullets(findings.unverified.map((note) => plainText(note, 240)))}`]
      : []),
    details("Upstream range and watched files", sources.join("\n\n")),
    `<sub>Pilot audit of ${evidence.head.slice(0, 7)} by ${plainText(context.model)} · [run log](${context.runUrl}) · not part of the drift automation</sub>`,
  ].join("\n\n")
}

/**
 * Put the report into the PR description and keep one comment that points to it.
 * A description without room for it gets the whole report as the comment instead.
 */
export async function publishReport(repository: string, pr: number, auditedSha: string, report: string) {
  const call = async (path: string, method = "GET", payload?: object) => {
    const response = await fetch(`https://api.github.com/repos/${repository}/${path}`, {
      method,
      headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${process.env.GH_TOKEN}` },
      ...(payload ? { body: JSON.stringify(payload) } : {}),
      signal: AbortSignal.timeout(60_000),
    })
    if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status}.`)
    return response.json()
  }
  const current = (await call(`pulls/${pr}`)) as { body?: string | null; head: { sha: string } }
  const description = placePilotReport(current.body ?? "", auditedSha, report, current.head.sha)
  if (description) await call(`pulls/${pr}`, "PATCH", { body: description })
  const headline = report.split("\n", 1)[0].replace(/^## /, "")
  const body = [commentMarker, description ? `**${headline}.** Details are in the PR description.` : report].join(
    "\n\n",
  )
  const comments = (await call(`issues/${pr}/comments?per_page=100`)) as {
    id: number
    body?: string
    user?: { login: string }
  }[]
  const previous = comments.find(
    (comment) => comment.user?.login === "github-actions[bot]" && comment.body?.startsWith(commentMarker),
  )
  const saved = previous
    ? await call(`issues/comments/${previous.id}`, "PATCH", { body })
    : await call(`issues/${pr}/comments`, "POST", { body })
  return (saved as { html_url: string }).html_url
}

const json = async <T>(file: string) => JSON.parse(await readFile(file, "utf8")) as T
const need = (name: string) => {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is not set.`)
  return value
}

async function main([command, ...rest]: string[]) {
  // In the PR checkout, before the agent starts.
  if (command === "prepare" && rest.length === 4) {
    const [scope, baseFile, headSha, out] = rest
    const reference = scopes[scope as Scope].reference
    const head = await json<Reference>(reference)
    const sources = await collectEvidence(await json<Reference>(baseFile), head, out)
    if (!sources.length) throw new Error("No reviewed upstream commit changed, so there is nothing to audit.")
    const files = (await exec("git", ["ls-files"], { maxBuffer: 16 * 1024 * 1024 })).stdout.split("\n").filter(Boolean)
    await writeFile(join(out, "evidence.json"), JSON.stringify({ head: headSha, sources, files } satisfies Evidence))
    return
  }
  if (command === "checks" && rest.length === 2) {
    const [scope, out] = rest
    const pkg = await json<{ scripts: Record<string, string>; devDependencies: Record<string, string> }>("package.json")
    const release = (await json<Reference>(scopes[scope as Scope].reference)).sources["OpenCode release"]
    const versions = [
      ...new Set([release?.ref.replace(/^v/, ""), pkg.devDependencies["@opencode/plugin"]].filter((v) => v)),
    ] as string[]
    const results = runChecks(versions, scope === "opencode", out, pkg.scripts)
    await writeFile(join(out, "results.json"), JSON.stringify(results, null, 2) + "\n")
    for (const result of results) console.log(`${result.ok ? "pass" : "FAIL"} ${result.name} ${result.note ?? ""}`)
    return
  }
  // The agent validates its own findings with this until it passes.
  if (command === "check" && rest.length === 2) {
    const [findingsFile, evidenceFile] = rest
    const problems = findingProblems(await json(findingsFile), await json<Evidence>(evidenceFile))
    if (problems.length) throw new Error(problems.join("\n"))
    console.log("Findings are publishable.")
    return
  }
  // After the agent: validate again with the untouched evidence, render, and post.
  if (command === "publish" && rest.length === 2) {
    const [evidenceDir, outputFile] = rest
    const evidence = await json<Evidence>(join(evidenceDir, "evidence.json"))
    const results = await json<Result[]>(join(evidenceDir, "results.json"))
    // gh-aw downloads the agent's declared findings file beside its output.
    const findings = await json<Findings>(join(dirname(need("GH_AW_AGENT_OUTPUT")), "agent", "findings.json"))
    const problems = findingProblems(findings, evidence)
    if (problems.length) throw new Error(`The findings are not publishable:\n${problems.join("\n")}`)
    const repository = need("GITHUB_REPOSITORY")
    const report = renderReport(findings, evidence, results, {
      repository,
      runUrl: `${need("GITHUB_SERVER_URL")}/${repository}/actions/runs/${need("GITHUB_RUN_ID")}`,
      model: need("PILOT_MODEL"),
    })
    await writeFile(outputFile, report + "\n")
    console.log(report)
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, report + "\n")
    const pr = Number(process.env.PR_NUMBER)
    if (pr && process.env.DRY_RUN !== "true") console.log(await publishReport(repository, pr, evidence.head, report))
    return
  }
  throw new Error(
    "Usage: drift-pilot.ts prepare <scope> <base-reference> <head-sha> <out> | checks <scope> <out> | check <findings> <evidence> | publish <evidence-dir> <output>",
  )
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
}

/** Evidence, validation, rendering and follow-up of the agentic drift audit and fix workflows. */
import { execFile, spawnSync } from "node:child_process"
import { writeFileSync } from "node:fs"
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { promisify } from "node:util"
import {
  ageAuditComment,
  auditMarker,
  commitBullets,
  plainText,
  scopes,
  workCommits,
  type Commit,
  type Scope,
} from "./drift-pr.ts"

const exec = promisify(execFile)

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

/** MCP snapshots track dated directories. Ask Git for the individual files covered by the watched patch. */
export async function diffEvidence(bare: string, range: string[], tracked: string[]) {
  const diff = (options: string[], paths: string[]) =>
    git(bare, "--literal-pathspecs", "diff", "--no-renames", ...options, ...range, "--", ...paths)
  const names = async (paths: string[]) => (await diff(["--name-only", "-z"], paths)).split("\0").filter(Boolean)
  return {
    paths: await names([]),
    watched: tracked.length ? await names(tracked) : [],
    patch: tracked.length ? await diff(["--unified=8"], tracked) : "",
  }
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
    const { paths, watched, patch } = await diffEvidence(bare, range, source.watched)
    const commits = before.commit === emptyTree ? [] : await upstreamCommits(source.repo, before.commit, after.commit)
    await git(bare, "--work-tree", tree, "checkout", "--quiet", after.commit, "--", ".")
    await writeFile(join(dir, "watched.patch"), patch)
    await writeFile(join(dir, "stat.txt"), await git(bare, "diff", "--stat", "--stat-width=160", ...range))
    await writeFile(join(dir, "commits.txt"), commits.map((c) => `${c.sha} ${c.subject}`).join("\n") + "\n")
    await writeFile(join(dir, "facts.json"), JSON.stringify(source.facts, null, 2) + "\n")
    await writeFile(join(dir, "watched.txt"), watched.join("\n") + "\n")
    sources.push({ ...source, commits, paths, watched })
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

/** The comment a reviewer reads: verdict, what to fix, what else changed, what was checked. */
export function renderComment(
  findings: Findings,
  evidence: Evidence,
  results: readonly Result[],
  context: { repository: string; runUrl: string; model: string; next?: string; commits?: readonly Commit[] },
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
    `${auditMarker}\n<!-- audited:${evidence.head} -->`,
    fixes.length ? "## ⛔ Drift audit: do not merge yet" : "## ✅ Drift audit: safe to merge",
    ...(context.next ? [context.next] : []),
    failed.length && findings.verdict === "merge"
      ? "A check failed, so this cannot be merged whatever the upstream changes mean."
      : plainText(findings.summary, 240),
    ...(fixes.length
      ? [
          "### ⛔ Fix before merging",
          fixes.map((item, index) => `${index + 1}. ${item.replaceAll("\n", "\n   ")}`).join("\n"),
        ]
      : []),
    // What the fix agent already changed on this branch, explained where the verdict is read.
    ...(context.commits?.length ? [`### Changes in this PR\n\n${commitBullets(context.commits)}`] : []),
    ...(shown.length
      ? [fixes.length ? "### Also changed upstream" : "### What changed upstream", table(shown), legend(shown)]
      : []),
    ...(quiet.length ? [details(`${count(quiet.length, "change")} with no effect here`, table(quiet))] : []),
    `**Checked:** ${checked}`,
    ...(findings.unverified.length
      ? [`**Not checked:**\n${bullets(findings.unverified.map((note) => plainText(note, 240)))}`]
      : []),
    details("Upstream range and watched files", sources.join("\n\n")),
    `<sub>🤖 Automated audit of ${evidence.head.slice(0, 7)} by ${plainText(context.model)} · [run log](${context.runUrl})</sub>`,
  ].join("\n\n")
}

export const statusContext = "drift-audit"
// Audit, fix, re-audit, fix, re-audit; after that a human decides.
export const maxFixRounds = 2
const staleMinutes = 60
const maxAttempts = 3
const referenceCommit = /^chore\(drift\): update \w+ reference$/
const fixWorkflow = "drift-fix.lock.yml"
const auditWorkflow = "drift-audit.lock.yml"

export const nextSteps = {
  ready: "**Your turn:** review and merge.",
  fixing:
    "**Nothing to do yet:** a fix agent is working on this. The result is audited again and this comment is replaced.",
  stuck: "**Your turn:** the agents could not resolve this. Fix it on this branch, or close the PR.",
} as const

type Pull = {
  number: number
  node_id: string
  state: string
  draft: boolean
  head: { sha: string; ref: string; repo: { full_name: string } | null }
}
type Status = { context: string; state: string; created_at: string }

/** GitHub REST and GraphQL. `bot` uses the bot account's token, which drafts and follow-up runs need. */
async function github<T = unknown>(path: string, method = "GET", payload?: object, bot = false): Promise<T> {
  const token = (bot && process.env.BOT_TOKEN) || process.env.GH_TOKEN
  const response = await fetch(`https://api.github.com/${path}`, {
    method,
    headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}` },
    ...(payload ? { body: JSON.stringify(payload) } : {}),
    signal: AbortSignal.timeout(60_000),
  })
  if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status}.`)
  return (response.status === 204 ? undefined : await response.json()) as T
}

async function auditComment(repository: string, pr: number) {
  const comments = await github<{ id: number; body?: string; user?: { login: string } }[]>(
    `repos/${repository}/issues/${pr}/comments?per_page=100`,
  )
  return comments.find((item) => item.user?.login === "github-actions[bot]" && item.body?.startsWith(auditMarker))
}

/** Create the audit comment, or update it, so reruns do not pile up. */
export async function postComment(repository: string, pr: number, body: string) {
  const previous = await auditComment(repository, pr)
  const saved = previous
    ? await github<{ html_url: string }>(`repos/${repository}/issues/comments/${previous.id}`, "PATCH", { body })
    : await github<{ html_url: string }>(`repos/${repository}/issues/${pr}/comments`, "POST", { body })
  return saved.html_url
}

async function setStatus(repository: string, sha: string, state: string, description: string) {
  const runUrl =
    process.env.GITHUB_RUN_ID &&
    `${process.env.GITHUB_SERVER_URL}/${repository}/actions/runs/${process.env.GITHUB_RUN_ID}`
  await github(`repos/${repository}/statuses/${sha}`, "POST", {
    context: statusContext,
    state,
    description,
    ...(runUrl ? { target_url: runUrl } : {}),
  })
}

const statuses = async (repository: string, sha: string) =>
  (await github<Status[]>(`repos/${repository}/commits/${sha}/statuses?per_page=100`)).filter(
    (status) => status.context === statusContext,
  )

/** A draft cannot be merged, so a PR stays one until its audit passes. */
async function setDraft(pull: Pull, draft: boolean) {
  if (pull.draft === draft) return
  const mutation = draft ? "convertPullRequestToDraft" : "markPullRequestReadyForReview"
  const result = await github<{ errors?: { message: string }[] }>(
    "graphql",
    "POST",
    {
      query: `mutation($id: ID!) { ${mutation}(input: { pullRequestId: $id }) { clientMutationId } }`,
      variables: { id: pull.node_id },
    },
    true,
  )
  if (result.errors?.length) throw new Error(`${mutation}: ${result.errors[0].message}`)
}

/** The review request is what notifies the maintainer. */
async function requestReview(repository: string, pr: number) {
  const reviewers = [repository.split("/")[0]]
  await github(`repos/${repository}/pulls/${pr}/requested_reviewers`, "POST", { reviewers }, true).catch((error) =>
    console.log(`Could not request a review: ${(error as Error).message}`),
  )
}

/** Failed audits since the reference last changed: how often fixing has already been tried. */
async function failedRounds(repository: string, head: string, commits: readonly Commit[]) {
  const start = commits.findLastIndex((item) => referenceCommit.test(item.message.split("\n")[0]))
  let rounds = 0
  for (const { sha } of commits.slice(Math.max(start, 0))) {
    if (sha !== head && (await statuses(repository, sha)).some((status) => status.state === "failure")) rounds++
  }
  return rounds
}

/** What the fix agent is asked to resolve. */
export function blockersOf(findings: Findings, results: readonly Result[]) {
  return [
    ...results
      .filter((result) => !result.ok)
      .map((result) => ({ title: `${result.name} failed`, fix: "Make this check pass." })),
    ...findings.changes
      .filter((change) => change.impact === "action")
      .map(({ title, meaning, fix, why, local, source, commits, files }) => ({
        ...{ title, meaning, fix, why, local, source, commits, files },
      })),
  ]
}

/** Publish an audit and take the next step: hand over, fix, or give up. */
export async function finishAudit(
  repository: string,
  pr: number,
  findings: Findings,
  evidence: Evidence,
  results: readonly Result[],
  context: { runUrl: string; model: string },
) {
  const pull = await github<Pull>(`repos/${repository}/pulls/${pr}`)
  const audited = evidence.head
  const current = pull.state === "open" && pull.head.sha === audited
  const blockers = blockersOf(findings, results)
  const commits = (
    await github<{ sha: string; commit: { message: string } }[]>(`repos/${repository}/pulls/${pr}/commits?per_page=100`)
  ).map((item) => ({ sha: item.sha, message: item.commit.message }))
  const outcome = !blockers.length
    ? "ready"
    : (await failedRounds(repository, audited, commits)) < maxFixRounds
      ? "fixing"
      : "stuck"
  const report = renderComment(findings, evidence, results, {
    repository,
    ...context,
    ...(current ? { next: nextSteps[outcome], commits: workCommits(commits) } : {}),
  })
  const url = await postComment(repository, pr, ageAuditComment(report, pull.head.sha))
  const summary = blockers.length
    ? `${blockers.length} thing${blockers.length === 1 ? "" : "s"} to fix`
    : "Safe to merge"
  await setStatus(repository, audited, blockers.length ? "failure" : "success", summary)
  if (!current) return { url, outcome: "outdated" as const }
  await setDraft(pull, outcome !== "ready")
  if (outcome === "fixing") {
    await github(`repos/${repository}/actions/workflows/${fixWorkflow}/dispatches`, "POST", {
      ref: process.env.DEFAULT_BRANCH || "main",
      inputs: { pull_request: String(pr), head: audited, blockers: JSON.stringify(blockers).slice(0, 60_000) },
    })
  } else await requestReview(repository, pr)
  return { url, outcome }
}

/** After the fix agent: a new commit gets audited by itself; without one, hand over to the maintainer. */
export async function finishFix(repository: string, pr: number, head: string) {
  const pull = await github<Pull>(`repos/${repository}/pulls/${pr}`)
  if (pull.state !== "open" || pull.head.sha !== head) return "pushed"
  const comment = await auditComment(repository, pr)
  if (comment?.body) {
    const body = comment.body.replace(nextSteps.fixing, nextSteps.stuck)
    await github(`repos/${repository}/issues/comments/${comment!.id}`, "PATCH", { body })
  }
  await setStatus(repository, head, "failure", "The fix agent made no change")
  await requestReview(repository, pr)
  return "stuck"
}

/**
 * A fix run that pushed nothing leaves the audit comment saying a fix is on its way. Say so no longer.
 * The fix workflow's own follow-up does this first; this is the backstop when that job could not run.
 */
async function handOver(repository: string, pull: Pull, own: Status[]) {
  const failed = own.find((status) => status.state === "failure")
  if (!failed) return false
  const comment = await auditComment(repository, pull.number)
  const body = comment?.body
  if (!body?.includes(nextSteps.fixing)) return false
  const runs = await github<{ workflow_runs: { updated_at: string }[] }>(
    `repos/${repository}/actions/workflows/${fixWorkflow}/runs?status=completed&per_page=20`,
  )
  if (!runs.workflow_runs.some((run) => Date.parse(run.updated_at) > Date.parse(failed.created_at))) return false
  console.log(`Fix run finished without a new commit for #${pull.number}; handing over.`)
  await github(`repos/${repository}/issues/comments/${comment!.id}`, "PATCH", {
    body: body.replace(nextSteps.fixing, nextSteps.stuck),
  })
  await setStatus(repository, pull.head.sha, "failure", "The fix agent made no change")
  await requestReview(repository, pull.number)
  return true
}

/**
 * Start an audit for every drift PR head that has none. This one rule covers new PRs, new upstream versions,
 * rebases, fix commits, manual pushes and audit runs that died.
 */
export async function reconcile(repository: string, now = Date.now()) {
  const branches: string[] = Object.values(scopes).map((scope) => scope.branch)
  const pulls = await github<Pull[]>(`repos/${repository}/pulls?state=open&base=main&per_page=100`)
  const started: number[] = []
  for (const pull of pulls) {
    if (pull.head.repo?.full_name !== repository || !branches.includes(pull.head.ref)) continue
    const own = await statuses(repository, pull.head.sha)
    if (await handOver(repository, pull, own)) continue
    const [latest] = own
    const minutes = latest ? (now - Date.parse(latest.created_at)) / 60_000 : 0
    if (latest && (latest.state !== "pending" || minutes < staleMinutes)) continue
    if (own.filter((status) => status.state === "pending").length >= maxAttempts) {
      await setStatus(repository, pull.head.sha, "error", "The audit keeps failing; see the runs")
      await requestReview(repository, pull.number)
      continue
    }
    const comment = await auditComment(repository, pull.number)
    const aged = comment?.body && ageAuditComment(comment.body, pull.head.sha)
    if (comment && aged !== comment.body) {
      await github(`repos/${repository}/issues/comments/${comment.id}`, "PATCH", { body: aged })
    }
    await setDraft(pull, true)
    await setStatus(repository, pull.head.sha, "pending", "Audit running")
    await github(`repos/${repository}/actions/workflows/${auditWorkflow}/dispatches`, "POST", {
      ref: process.env.DEFAULT_BRANCH || "main",
      inputs: { pull_request: String(pull.number) },
    })
    started.push(pull.number)
  }
  return started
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
    const context = {
      runUrl: `${need("GITHUB_SERVER_URL")}/${repository}/actions/runs/${need("GITHUB_RUN_ID")}`,
      model: need("AUDIT_MODEL"),
    }
    const report = renderComment(findings, evidence, results, { repository, ...context })
    await writeFile(outputFile, report + "\n")
    console.log(report)
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, report + "\n")
    const pr = Number(process.env.PR_NUMBER)
    if (!pr || process.env.DRY_RUN === "true") return
    console.log(await finishAudit(repository, pr, findings, evidence, results, context))
    return
  }
  if (command === "reconcile" && !rest.length) {
    const started = await reconcile(need("GITHUB_REPOSITORY"))
    console.log(started.length ? `Started audits for #${started.join(", #")}.` : "Nothing to audit.")
    return
  }
  if (command === "fix-result" && rest.length === 2) {
    console.log(await finishFix(need("GITHUB_REPOSITORY"), Number(rest[0]), rest[1]))
    return
  }
  throw new Error(
    "Usage: drift-agent.ts prepare <scope> <base-reference> <head-sha> <out> | checks <scope> <out> | check <findings> <evidence> | publish <evidence-dir> <output> | reconcile | fix-result <pr> <head-sha>",
  )
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
}

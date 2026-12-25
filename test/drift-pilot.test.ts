import assert from "node:assert/strict"
import { test } from "node:test"
import {
  changedSources,
  commentMarker,
  findingProblems,
  renderReport,
  runChecks,
  type Evidence,
  type Findings,
  publishReport,
} from "../scripts/drift-pilot.ts"
import { carryPilotReport, placePilotReport, recordTask, renderBody } from "../scripts/drift-pr.ts"

const before = "a".repeat(40)
const after = "b".repeat(40)
const head = "c".repeat(40)
const source = (commit: string, files: Record<string, string>, facts: Record<string, string> = {}) => ({
  repo: "anomalyco/opencode",
  ref: "dev",
  commit,
  facts,
  files,
})

const evidence: Evidence = {
  head,
  files: ["src/index.ts"],
  sources: [
    {
      name: "OpenCode development",
      repo: "anomalyco/opencode",
      before: { ref: "dev", commit: before },
      after: { ref: "dev", commit: after },
      commits: [{ sha: "d".repeat(40), subject: "fix: poll less" }],
      paths: ["packages/a.ts", "packages/b.ts"],
      watched: ["packages/a.ts"],
      facts: [],
    },
  ],
}

const findings: Findings = {
  verdict: "merge",
  summary: "Upstream only reorders its own flags.",
  changes: [
    {
      source: "OpenCode development",
      title: "Flags resolve per key",
      impact: "none",
      meaning: "The plugin reads no flags.",
      commits: ["ddddddd"],
      files: ["packages/a.ts"],
      local: ["src/index.ts"],
    },
  ],
  unverified: [],
}

const context = {
  repository: "owner/repo",
  runUrl: "https://github.com/owner/repo/actions/runs/1",
  model: "Model",
}

test("evidence covers only sources whose reviewed commit moved", () => {
  const moved = changedSources(
    { sources: { dev: source(before, { "a.ts": "1", "b.ts": "1" }, { flag: "old" }), same: source(before, {}) } },
    { sources: { dev: source(after, { "a.ts": "2", "b.ts": "1" }, { flag: "new" }), same: source(before, {}) } },
  )
  assert.equal(moved.length, 1)
  assert.deepEqual(moved[0].watched, ["a.ts"])
  assert.deepEqual(moved[0].facts, [{ name: "flag", before: "old", after: "new" }])
  assert.throws(
    () => changedSources({ sources: {} }, { sources: { dev: { ...source(after, {}), repo: "evil/repo" } } }),
    /Unexpected upstream repository/,
  )
})

test("findings must cite evidence that exists and cover every watched file", () => {
  assert.deepEqual(findingProblems(findings, evidence), [])
  const change = { ...findings.changes[0], commits: ["eeeeeee"], files: ["packages/z.ts"], local: ["src/no.ts"] }
  const problems = findingProblems({ ...findings, changes: [change] }, evidence).join("\n")
  assert.match(problems, /eeeeeee is not in OpenCode development/)
  assert.match(problems, /packages\/z\.ts did not change/)
  assert.match(problems, /src\/no\.ts is not a file/)
  assert.match(problems, /in no entry's files: packages\/a\.ts/)
  assert.match(findingProblems({}, evidence).join("\n"), /cover OpenCode development/)
})

test("a verdict and the changes that need work must agree", () => {
  const action = { ...findings.changes[0], impact: "action" as const }
  const problems = findingProblems({ ...findings, changes: [action] }, evidence).join("\n")
  assert.match(problems, /fix: what to do/)
  assert.match(problems, /exactly when a change has impact "action"/)
  assert.match(findingProblems({ ...findings, verdict: "do not merge yet" }, evidence).join(), /exactly when/)
})

test("the comment leads with the verdict and links each change to its source", () => {
  const covered: Findings = { ...findings, changes: [{ ...findings.changes[0], impact: "covered" }] }
  const body = renderReport(covered, evidence, [{ name: "Tests", ok: true, note: "3 passed, 0 skipped" }], context)
  assert.ok(body.startsWith(`## ✅ Pilot audit: safe to merge\n\nUpstream only reorders its own flags.`))
  assert.match(body, /\| ✅ \| \[Flags resolve per key\]\(https:\/\/github\.com\/anomalyco\/opencode\/commit\/d{40}\)/)
  assert.match(body, /\[`src\/index\.ts`\]\(https:\/\/github\.com\/owner\/repo\/blob\/c{40}\/src\/index\.ts\)/)
  assert.match(body, /\*\*Checked:\*\* ✅ Tests \(3 passed, 0 skipped\)/)
  assert.match(body, /<sub>✅ Touches the plugin, and existing code already handles it<\/sub>/)
  // The legend explains only the icons in the table above it.
  assert.doesNotMatch(body, /⚪|⛔|Fix before merging|Not checked/)
})

test("what to fix comes first, once, and quiet changes are folded away", () => {
  const change = findings.changes[0]
  const blocked: Findings = {
    ...findings,
    verdict: "do not merge yet",
    summary: "Polling is now too fast.",
    changes: [
      { ...change, title: "Unrelated" },
      { ...change, impact: "action", title: "Polling too fast", fix: "Wait three seconds", why: "Ask @someone #1." },
      { ...change, impact: "covered", title: "Titles" },
    ],
  }
  const body = renderReport(blocked, evidence, [{ name: "Types", ok: false }], context)
  assert.match(body, /## ⛔ Pilot audit: do not merge yet/)
  assert.ok(body.indexOf("**Types failed.**") < body.indexOf("**Polling too fast**"))
  assert.ok(body.indexOf("**Fix:** Wait three seconds") < body.indexOf("### Also changed upstream"))
  assert.equal(body.split("Polling too fast").length, 2)
  assert.ok(body.indexOf("Titles") < body.indexOf("1 change with no effect here"))
  assert.ok(body.indexOf("1 change with no effect here") < body.indexOf("Unrelated"))
  assert.doesNotMatch(body, /@someone|#1\b/)
  const failed = renderReport(findings, evidence, [{ name: "Types", ok: false }], context)
  assert.match(failed, /## ⛔ Pilot audit: do not merge yet\n\nA check failed/)
})

const audited = "c".repeat(40)
const verdict = "<!-- DRIFT-VERDICT:BEGIN -->\nstatus\n<!-- DRIFT-VERDICT:END -->"

test("the report sits below the status, is replaced by reruns, and ages with the branch", () => {
  const first = placePilotReport(`${verdict}\n\n## What changed upstream`, audited, "## first", audited)!
  assert.ok(first.startsWith(`${verdict}\n\n<!-- DRIFT-PILOT:BEGIN ${audited} -->\n## first\n`))
  assert.ok(first.endsWith("<!-- DRIFT-PILOT:END -->\n\n## What changed upstream"))
  const second = placePilotReport(first, audited, "## second", audited)!
  assert.equal(second, first.replace("## first", "## second"))
  // A blocker moves above the status, and back below it once outdated.
  const blocked = placePilotReport(second, audited, "## ⛔ blocked", audited)!
  assert.ok(blocked.startsWith(`<!-- DRIFT-PILOT:BEGIN ${audited} -->\n## ⛔ blocked\n`))
  assert.ok(blocked.endsWith(`<!-- DRIFT-PILOT:END -->\n\n${verdict}\n\n## What changed upstream`))
  assert.ok(carryPilotReport(blocked, blocked, "d".repeat(40)).startsWith(verdict))
  // A rebuilt description keeps it; a moved branch collapses it, once.
  assert.equal(carryPilotReport(`${verdict}\n\n## What changed upstream`, second, audited), second)
  const moved = carryPilotReport(second, second, "d".repeat(40))
  assert.match(moved, /<summary>Outdated pilot audit of ccccccc; the branch has changed since<\/summary>\n\n## second/)
  assert.equal(carryPilotReport(moved, moved, "e".repeat(40)), moved)
  assert.equal(carryPilotReport("no report", "none before", audited), "no report")
})

test("a full description gives up source evidence before the report, and never exceeds GitHub's limit", () => {
  // As the drift workflow builds it: the evidence fills the description up to its own limit.
  const pack = `--- AUDIT PACK ---\n${"x".repeat(80_000)}\n--- END AUDIT PACK ---`
  const full = recordTask(renderBody("opencode", pack, ["drift/opencode.json"], [], audited), audited)
  assert.ok(full.length > 60_000)
  const fitted = placePilotReport(full, audited, "r".repeat(10_000), audited)!
  assert.equal(fitted.length, 65_000)
  assert.ok(fitted.includes("r".repeat(10_000)))
  assert.match(
    fitted,
    /full output is in the workflow log\.\n```\n\n<\/details>\n<!-- copilot-task-requested:c{40} -->\n$/,
  )
  assert.equal(placePilotReport("y".repeat(64_000), audited, "r".repeat(5_000), audited), undefined)
  assert.equal(carryPilotReport("y".repeat(64_000), fitted, audited), "y".repeat(64_000))
})

test("publishing writes the description and keeps one pointer comment", async (t) => {
  const calls: { call: string; body?: string }[] = []
  let comments: object[] = [{ id: 1, body: `${commentMarker} quoted`, user: { login: "someone" } }]
  let description = verdict
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const path = url.split("/repos/owner/repo/")[1]
    const body = init.body ? JSON.parse(init.body as string).body : undefined
    calls.push({ call: `${init.method} ${path}`, body })
    if (init.method !== "GET") return Response.json({ html_url: "url" })
    return Response.json(path.startsWith("pulls/") ? { body: description, head: { sha: audited } } : comments)
  })
  await publishReport("owner/repo", 7, audited, "## ✅ Pilot audit: safe to merge\n\nWhy.")
  comments = [...comments, { id: 2, body: commentMarker, user: { login: "github-actions[bot]" } }]
  description = "y".repeat(65_000)
  await publishReport("owner/repo", 7, audited, "## ✅ Pilot audit: safe to merge\n\nWhy.")
  const writes = calls.filter(({ call }) => !call.startsWith("GET"))
  assert.deepEqual(
    writes.map(({ call }) => call),
    ["PATCH pulls/7", "POST issues/7/comments", "PATCH issues/comments/2"],
  )
  assert.match(writes[0].body!, /## ✅ Pilot audit: safe to merge/)
  assert.equal(
    writes[1].body,
    `${commentMarker}\n\n**✅ Pilot audit: safe to merge.** Details are in the PR description.`,
  )
  // Without room in the description, the comment carries the report.
  assert.equal(writes[2].body, `${commentMarker}\n\n## ✅ Pilot audit: safe to merge\n\nWhy.`)
})

test("checks a tree does not define are left out rather than failed", () => {
  assert.deepEqual(runChecks(["2.5.1"], true, ".", {}), [])
})

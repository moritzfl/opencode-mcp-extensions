import assert from "node:assert/strict"
import { test } from "node:test"
import {
  changedSources,
  commentMarker,
  findingProblems,
  renderComment,
  runChecks,
  type Evidence,
  type Findings,
  postComment,
} from "../scripts/drift-pilot.ts"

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
  const body = renderComment(covered, evidence, [{ name: "Tests", ok: true, note: "3 passed, 0 skipped" }], context)
  assert.ok(body.startsWith(`${commentMarker}\n\n## ✅ Safe to merge\n\nUpstream only reorders its own flags.`))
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
  const body = renderComment(blocked, evidence, [{ name: "Types", ok: false }], context)
  assert.match(body, /## ⛔ Do not merge yet/)
  assert.ok(body.indexOf("**Types failed.**") < body.indexOf("**Polling too fast**"))
  assert.ok(body.indexOf("**Fix:** Wait three seconds") < body.indexOf("### Also changed upstream"))
  assert.equal(body.split("Polling too fast").length, 2)
  assert.ok(body.indexOf("Titles") < body.indexOf("1 change with no effect here"))
  assert.ok(body.indexOf("1 change with no effect here") < body.indexOf("Unrelated"))
  assert.doesNotMatch(body, /@someone|#1\b/)
  const failed = renderComment(findings, evidence, [{ name: "Types", ok: false }], context)
  assert.match(failed, /## ⛔ Do not merge yet\n\nA check failed/)
})

test("reruns update the pilot's own comment instead of adding one", async (t) => {
  const calls: string[] = []
  let comments: object[] = [{ id: 1, body: `${commentMarker} quoted`, user: { login: "someone" } }]
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    calls.push(`${init.method} ${url.split("/repos/owner/repo/")[1]}`)
    return Response.json(init.method === "GET" ? comments : { html_url: "url" })
  })
  await postComment("owner/repo", 7, "body")
  comments = [...comments, { id: 2, body: commentMarker, user: { login: "github-actions[bot]" } }]
  await postComment("owner/repo", 7, "body")
  assert.deepEqual(
    calls.filter((call) => !call.startsWith("GET")),
    ["POST issues/7/comments", "PATCH issues/comments/2"],
  )
})

test("checks a tree does not define are left out rather than failed", () => {
  assert.deepEqual(runChecks(["2.5.1"], true, ".", {}), [])
})

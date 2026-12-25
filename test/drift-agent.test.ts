import assert from "node:assert/strict"
import { test } from "node:test"
import {
  changedSources,
  findingProblems,
  renderComment,
  runChecks,
  type Evidence,
  type Findings,
  blockersOf,
  finishAudit,
  finishFix,
  nextSteps,
  postComment,
  reconcile,
} from "../scripts/drift-agent.ts"
import { ageAuditComment, auditMarker as commentMarker, renderBody } from "../scripts/drift-pr.ts"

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
  assert.ok(
    body.startsWith(
      `${commentMarker}\n<!-- audited:${evidence.head} -->\n\n## ✅ Drift audit: safe to merge\n\nUpstream only reorders its own flags.`,
    ),
  )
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
  assert.match(body, /## ⛔ Drift audit: do not merge yet/)
  assert.ok(body.indexOf("**Types failed.**") < body.indexOf("**Polling too fast**"))
  assert.ok(body.indexOf("**Fix:** Wait three seconds") < body.indexOf("### Also changed upstream"))
  assert.equal(body.split("Polling too fast").length, 2)
  assert.ok(body.indexOf("Titles") < body.indexOf("1 change with no effect here"))
  assert.ok(body.indexOf("1 change with no effect here") < body.indexOf("Unrelated"))
  assert.doesNotMatch(body, /@someone|#1\b/)
  const failed = renderComment(findings, evidence, [{ name: "Types", ok: false }], context)
  assert.match(failed, /## ⛔ Drift audit: do not merge yet\n\nA check failed/)
})

test("reruns update the audit's own comment instead of adding one", async (t) => {
  const calls: string[] = []
  let comments: object[] = [{ id: 1, body: `${commentMarker} quoted`, user: { login: "someone" } }]
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const path = url.split("/repos/owner/repo/")[1]
    calls.push(`${init.method} ${path}`)
    if (init.method !== "GET") return Response.json({ html_url: "url" })
    return Response.json(path.startsWith("pulls/") ? { head: { sha: "c".repeat(40) } } : comments)
  })
  await postComment("owner/repo", 7, "body")
  comments = [...comments, { id: 2, body: commentMarker, user: { login: "github-actions[bot]" } }]
  await postComment("owner/repo", 7, "body")
  assert.deepEqual(
    calls.filter((call) => !call.startsWith("GET")),
    ["POST issues/7/comments", "PATCH issues/comments/2"],
  )
})

test("an audit comment is collapsed once the branch moves on", () => {
  const body = renderComment(findings, evidence, [], context)
  assert.equal(ageAuditComment(body, evidence.head), body)
  const old = ageAuditComment(body, "d".repeat(40))
  assert.ok(old.startsWith(`${commentMarker}\n<!-- audited:${evidence.head} -->\n\n<details>\n<summary>⚠️ Outdated`))
  assert.match(old, /of ccccccc: the branch has changed since<\/summary>\n\n## ✅ Drift audit: safe to merge/)
  assert.equal(ageAuditComment(old, "e".repeat(40)), old)
})

test("checks a tree does not define are left out rather than failed", () => {
  assert.deepEqual(runChecks(["2.5.1"], true, ".", {}), [])
})

/** A fake GitHub: one drift PR with commits, statuses and comments. */
function fakeGitHub(t: import("node:test").TestContext, options: { draft?: boolean; head?: string } = {}) {
  const head = options.head ?? evidence.head
  const pull = {
    number: 7,
    node_id: "PR_7",
    state: "open",
    draft: options.draft ?? true,
    head: { sha: head, ref: "drift/opencode-source", repo: { full_name: "owner/repo" } },
  }
  const state = {
    fixRuns: [] as string[],
    commits: [{ sha: head, commit: { message: "chore(drift): update opencode reference" } }],
    statuses: {} as Record<string, { context: string; state: string; created_at: string; description?: string }[]>,
    comments: [] as { id: number; body: string; user: { login: string } }[],
    writes: [] as string[],
    dispatches: [] as { workflow: string; inputs: Record<string, string> }[],
  }
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const path = url.replace("https://api.github.com/", "").replace("repos/owner/repo/", "").split("?")[0]
    const sent = init.body ? JSON.parse(init.body as string) : undefined
    if (init.method === "GET") {
      if (path === "pulls") return Response.json([pull])
      if (path === "pulls/7") return Response.json(pull)
      if (path === "pulls/7/commits") return Response.json(state.commits)
      if (path.startsWith("actions/workflows/"))
        return Response.json({ workflow_runs: state.fixRuns.map((updated_at) => ({ updated_at })) })
      if (path === "issues/7/comments") return Response.json(state.comments)
      return Response.json(state.statuses[path.split("/")[1]] ?? [])
    }
    if (path === "graphql") {
      state.writes.push(/convertPullRequestToDraft/.test(sent.query) ? "draft" : "ready")
      return Response.json({})
    }
    const dispatched = /^actions\/workflows\/(.+)\/dispatches$/.exec(path)
    if (dispatched) {
      state.dispatches.push({ workflow: dispatched[1], inputs: sent.inputs })
      return new Response(null, { status: 204 })
    }
    if (path.startsWith("statuses/")) {
      const sha = path.split("/")[1]
      const status = { ...sent, created_at: new Date().toISOString() }
      state.statuses[sha] = [status, ...(state.statuses[sha] ?? [])]
      state.writes.push(`status ${sent.state}`)
    } else if (path === "pulls/7/requested_reviewers") state.writes.push(`review ${sent.reviewers}`)
    else if (path === "issues/7/comments")
      state.comments.push({ id: 1, body: sent.body, user: { login: "github-actions[bot]" } })
    else state.comments[0].body = sent.body
    return Response.json({ html_url: "url" })
  })
  return state
}

const failing: Findings = {
  ...findings,
  verdict: "do not merge yet",
  changes: [{ ...findings.changes[0], impact: "action", fix: "Wait longer", why: "Because." }],
}
const audit = (result: Findings, state = evidence) => finishAudit("owner/repo", 7, result, state, [], context)
const failure = { context: "drift-audit", state: "failure", created_at: new Date().toISOString() }

test("a clean audit marks the PR ready and asks for the review", async (t) => {
  const github = fakeGitHub(t)
  assert.equal((await audit(findings)).outcome, "ready")
  assert.deepEqual(github.writes, ["status success", "ready", "review owner"])
  assert.deepEqual(github.dispatches, [])
  assert.ok(github.comments[0].body.includes(`## ✅ Drift audit: safe to merge\n\n${nextSteps.ready}`))
})

test("blockers go to the fix agent twice, then to the maintainer", async (t) => {
  const github = fakeGitHub(t)
  const reference = github.commits[0]
  assert.equal((await audit(failing)).outcome, "fixing")
  assert.deepEqual(github.writes, ["status failure"])
  assert.ok(github.comments[0].body.includes(nextSteps.fixing))
  assert.equal(github.dispatches[0].workflow, "drift-fix.lock.yml")
  assert.equal(github.dispatches[0].inputs.head, evidence.head)
  assert.deepEqual(JSON.parse(github.dispatches[0].inputs.blockers), blockersOf(failing, []))
  // Two earlier heads since the reference update already failed: the reference commit and the first fix.
  const earlier = ["1".repeat(40), "2".repeat(40)]
  github.commits = [
    { ...reference, sha: earlier[0] },
    { sha: earlier[1], commit: { message: "Fix it" } },
    { sha: evidence.head, commit: { message: "Fix it better" } },
  ]
  for (const sha of earlier) github.statuses[sha] = [failure]
  github.writes.length = 0
  assert.equal((await audit(failing)).outcome, "stuck")
  assert.deepEqual(github.writes, ["status failure", "review owner"])
  assert.equal(github.dispatches.length, 1)
  assert.ok(github.comments[0].body.includes(nextSteps.stuck))
  // New upstream versions start over.
  github.commits.push({ sha: evidence.head, commit: { message: "chore(drift): update opencode reference" } })
  assert.equal((await audit(failing)).outcome, "fixing")
})

test("an audit of a head the branch has left changes nothing but its own record", async (t) => {
  const github = fakeGitHub(t, { head: "d".repeat(40) })
  assert.equal((await audit(failing)).outcome, "outdated")
  assert.deepEqual(github.writes, ["status failure"])
  assert.deepEqual(github.dispatches, [])
  assert.match(github.comments[0].body, /Outdated audit/)
})

test("a fix that pushed nothing is handed to the maintainer", async (t) => {
  const github = fakeGitHub(t)
  await audit(failing)
  assert.equal(await finishFix("owner/repo", 7, "d".repeat(40)), "pushed")
  github.writes.length = 0
  assert.equal(await finishFix("owner/repo", 7, evidence.head), "stuck")
  assert.deepEqual(github.writes, ["status failure", "review owner"])
  assert.ok(github.comments[0].body.includes(nextSteps.stuck))
  assert.ok(!github.comments[0].body.includes(nextSteps.fixing))
})

test("every head without a verdict gets one audit, and a dead audit is retried", async (t) => {
  const github = fakeGitHub(t, { draft: false })
  github.comments.push({
    id: 1,
    body: renderComment(findings, { ...evidence, head: "a".repeat(40) }, [], context),
    user: { login: "github-actions[bot]" },
  })
  assert.deepEqual(await reconcile("owner/repo"), [7])
  assert.deepEqual(github.writes, ["draft", "status pending"])
  assert.match(github.comments[0].body, /Outdated audit/)
  assert.deepEqual(github.dispatches, [{ workflow: "drift-audit.lock.yml", inputs: { pull_request: "7" } }])
  // Running: nothing to do. An hour without a verdict: try again, three times in all.
  assert.deepEqual(await reconcile("owner/repo"), [])
  const later = () => Date.now() + 2 * 60 * 60_000
  assert.deepEqual(await reconcile("owner/repo", later()), [7])
  assert.deepEqual(await reconcile("owner/repo", later()), [7])
  github.writes.length = 0
  assert.deepEqual(await reconcile("owner/repo", later()), [])
  assert.deepEqual(github.writes, ["status error", "review owner"])
  // A verdict is final for its head.
  github.writes.length = 0
  assert.deepEqual(await reconcile("owner/repo", later()), [])
  assert.deepEqual(github.writes, [])
})

test("the description of an agent-audited PR never claims a verdict", () => {
  const body = renderBody("opencode", "report", ["drift/opencode.json"], [], "c".repeat(40))
  assert.match(body, /The review is the audit comment below/)
  assert.match(body, /at most twice/)
  assert.doesNotMatch(body, /Copilot/)
})

test("a fix run that pushed nothing is handed over by the reconciler", async (t) => {
  const github = fakeGitHub(t, { draft: false })
  assert.equal((await audit(failing)).outcome, "fixing")
  // No fix run yet: the reconciler leaves it alone.
  github.writes.length = 0
  assert.deepEqual(await reconcile("owner/repo"), [])
  assert.deepEqual(github.writes, [])
  // The fix finished after the failure and the head never moved.
  github.fixRuns = [new Date(Date.now() + 60_000).toISOString()]
  assert.deepEqual(await reconcile("owner/repo"), [])
  assert.deepEqual(github.writes, ["status failure", "review owner"])
  assert.ok(github.comments[0].body.includes(nextSteps.stuck))
  // Once handed over, it stays handed over.
  github.writes.length = 0
  assert.deepEqual(await reconcile("owner/repo"), [])
  assert.deepEqual(github.writes, [])
})

test("the audit comment explains the fix commits already on the branch", async (t) => {
  const github = fakeGitHub(t, { head: "e".repeat(40) })
  github.commits.push({
    sha: "e".repeat(40),
    commit: { message: "Forward upstream error details\n\nError data was dropped, so limits were invisible." },
  })
  github.commits[0] = { sha: "f".repeat(40), commit: { message: "chore(drift): update opencode reference" } }
  const state = { ...evidence, head: "e".repeat(40) }
  await finishAudit("owner/repo", 7, failing, state, [], context)
  const body = github.comments[0].body
  assert.ok(body.indexOf("### Changes in this PR") > body.indexOf("### ⛔ Fix before merging"))
  assert.match(body, /Forward upstream error details/)
  assert.match(body, /Error data was dropped/)
  assert.doesNotMatch(body, /chore\(drift\)/)
})

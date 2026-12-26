import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { test, type TestContext } from "node:test"
import { pathToFileURL } from "node:url"
import { diffEvidence } from "../scripts/drift-agent.ts"

// Real git trees, tags, moving branches, caches and CLI exit statuses. Forbid
// network access even if an upstream URL stops matching the fixture rewrite.
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "mcp-drift-test-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const remotes = join(root, "upstream")
  const project = join(root, "project")
  await cp("scripts", join(project, "scripts"), { recursive: true })
  await symlink(resolve("node_modules"), join(project, "node_modules"), "junction")
  await writeFile(join(project, "package.json"), '{"type":"module"}')
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
    GIT_ALLOW_PROTOCOL: "file",
    GIT_AUTHOR_NAME: "fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.org",
    GIT_COMMITTER_NAME: "fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.org",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.${pathToFileURL(remotes).href}/.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://github.com/",
    DRIFT_CACHE_DIR: join(root, "cache"),
    DRIFT_DESKTOP_FEED: `data:application/json,${encodeURIComponent(JSON.stringify({ history: [] }))}`,
  }
  async function repository(name: string, branch = "main") {
    const dir = join(remotes, name + ".git")
    await mkdir(dir, { recursive: true })
    const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { env, encoding: "utf8" })
    git("init", "-q", "-b", branch)
    return {
      git,
      async commit(files: Record<string, string>) {
        for (const [path, content] of Object.entries(files)) {
          const file = join(dir, path)
          await mkdir(dirname(file), { recursive: true })
          await writeFile(file, content)
        }
        git("add", "--all")
        git("commit", "-qm", "upstream fixture")
      },
    }
  }
  function check(status: number, scope: string, ...args: string[]) {
    const run = spawnSync(process.execPath, ["--experimental-strip-types", "scripts/drift.ts", scope, ...args], {
      cwd: project,
      env,
      encoding: "utf8",
      timeout: 20000,
    })
    if (run.error) throw run.error
    const output = run.stdout + run.stderr
    assert.equal(run.status, status, output)
    return output
  }
  return { repository, check, baseline: (scope: string) => readFile(join(project, "drift", scope + ".json"), "utf8") }
}

test("spec watch: promotions, new repositories, method and protocol revisions; ignore drafts and fail on unreadable input", async (t) => {
  const f = await fixture(t)
  const core = await f.repository("modelcontextprotocol/modelcontextprotocol")
  const alpha = await f.repository("modelcontextprotocol/ext-alpha")
  const beta = await f.repository("modelcontextprotocol/ext-beta")
  const catalog = (stage: string, next: string) => `## Official Extension Repositories
### Alpha
https://github.com/modelcontextprotocol/ext-alpha
| [Alpha](/extensions/alpha) | ${stage} | Alpha |
### Beta
https://github.com/modelcontextprotocol/ext-beta
| [Beta](/extensions/beta) | ${next} | Beta |
## Other material
`
  const revision = (date: string) => ({
    "docs/docs.json": JSON.stringify({
      redirects: [{ source: "/specification/latest", destination: `/specification/${date}` }],
    }),
    [`docs/specification/${date}/index.mdx`]: "Published",
    [`schema/${date}/schema.ts`]: 'interface Discover { method: "server/discover" }',
  })
  const overview = "docs/extensions/overview.mdx"
  const published = "specification/beta/alpha/alpha.mdx"
  await core.commit({ [overview]: catalog("Beta", "Experimental"), ...revision("2026-01-01") })
  await alpha.commit({ [published]: "#### Request: `alpha/list`" })
  f.check(0, "spec", "--write-baseline")
  const original = await f.baseline("spec")
  await alpha.commit({ "specification/stable/alpha/draft/alpha.mdx": "new idea" })
  f.check(0, "spec")
  await core.commit({ [overview]: catalog("Stable", "Beta, to Core"), ...revision("2026-06-01") })
  await alpha.commit({ [published]: "#### Request: `alpha/list`\n#### Request: `alpha/get`" })
  await beta.commit({ "specification/beta/beta/spec.md": "Beta" })
  const report = f.check(1, "spec")
  for (const change of [
    "~ extension: Alpha",
    "+ extension: Beta",
    "+ ext-beta",
    "~ latest published protocol",
    "+ method: alpha/get",
    `~ ${published}`,
  ]) {
    assert.ok(report.includes(change), report)
  }
  assert.match(report, /--- AUDIT PACK ---/)
  assert.match(report, /## MCP \(main [0-9a-f]+ -> main [0-9a-f]+\)/)
  assert.match(report, /## ext-alpha \(main [0-9a-f]+ -> main [0-9a-f]+\)/)
  assert.match(report, /## ext-beta\nnew source modelcontextprotocol\/ext-beta main [0-9a-f]+/)
  assert.match(report, /diff --git a\/specification\/beta\/alpha\/alpha\.mdx/)
  assert.doesNotMatch(report, /SPEC AUDIT PACK TRUNCATED/)
  assert.equal(await f.baseline("spec"), original)
  await core.commit({ [overview]: "unrecognized new format" })
  assert.match(f.check(2, "spec"), /catalog section missing/i)
  assert.equal(await f.baseline("spec"), original)
})

test("audit evidence expands watched directories into exactly the files changed in the patch", async (t) => {
  const f = await fixture(t)
  const core = await f.repository("modelcontextprotocol/modelcontextprotocol")
  const docs = "docs/specification/2026-07-28"
  const schema = "schema/2026-07-28"
  await core.commit({ [`${docs}/old.mdx`]: "old", [`${schema}/schema.ts`]: "v1", [`${schema}/same.ts`]: "same" })
  core.git("rm", "-q", `${docs}/old.mdx`)
  await core.commit({
    [`${docs}/basic/index.mdx`]: "new",
    [`${schema}/schema.ts`]: "v2",
    [`${schema}-draft/schema.ts`]: "draft",
    "spec/[beta].md": "published",
    "spec/b.md": "unrelated",
  })
  const bare = core.git("rev-parse", "--absolute-git-dir").trim()
  const range = ["HEAD^", "HEAD"]
  const { paths, watched, patch } = await diffEvidence(bare, range, [docs, schema, "spec/[beta].md"])
  assert.deepEqual(watched, [`${docs}/basic/index.mdx`, `${docs}/old.mdx`, `${schema}/schema.ts`, "spec/[beta].md"])
  assert.deepEqual(
    watched,
    paths.filter((path) => !path.includes("-draft") && path !== "spec/b.md"),
  )
  assert.deepEqual(
    [...patch.matchAll(/^diff --git a\/(\S+) b\//gm)].map((match) => match[1]),
    watched,
  )
  assert.deepEqual(await diffEvidence(bare, range, []), { paths, watched: [], patch: "" })
})

test("OpenCode watch: independent development and stable refs, opt-in flags and promotion to default", async (t) => {
  const f = await fixture(t)
  const host = await f.repository("anomalyco/opencode", "dev")
  const registry = "packages/schema/src/config/flag.ts"
  const client = "packages/core/src/mcp/client.ts"
  const flags = (extra = "") => `export const registry = {\n  other: "Unrelated",\n${extra}} as const\n`
  await host.commit({
    [registry]: flags(),
    [client]: 'export const method = "events/list"',
    "packages/core/package.json": '{"dependencies":{"@modelcontextprotocol/client":"2.0.0"}}',
  })
  host.git("tag", "v2.9.9")
  host.git("tag", "-a", "v2.10.0", "-m", "release")
  f.check(0, "opencode", "--write-baseline")
  const original = await f.baseline("opencode")
  assert.match(original, /"ref": "v2\.10\.0"/)
  await host.commit({ "README.md": "unrelated development changes" })
  f.check(0, "opencode")
  await host.commit({
    [registry]: flags('  mcp_tasks: "Enable task polling",\n'),
    [client]: 'export const method = "tasks/get"',
  })
  host.git("tag", "v2.11.0-beta.1")
  host.git("tag", "v3.0.0")
  const dev = f.check(1, "opencode")
  assert.match(dev, /OpenCode development \(dev → dev\)/)
  assert.match(dev, /\+ experimental\.mcp_tasks/)
  assert.match(dev, /\+ source reference: tasks\/get/)
  assert.match(dev, /--- AUDIT PACK ---/)
  assert.match(dev, /UNTRUSTED UPSTREAM DATA/)
  assert.match(dev, /commit subjects \(max 40\):\n[0-9a-f]+ upstream fixture/)
  assert.match(dev, /diff --git a\/packages\/core\/src\/mcp\/client\.ts/)
  assert.match(dev, /## OpenCode release \(v2\.10\.0 [0-9a-f]+ -> v2\.10\.0 [0-9a-f]+\)/)
  assert.match(dev, /Evidence unchanged: source commit and repository did not change\./)
  assert.match(dev, /## OpenCode development \(dev [0-9a-f]+ -> dev [0-9a-f]+\)/)
  assert.match(dev, /Desktop AppImage feed for 2\.10\.0:/)
  assert.match(dev, /linux-x64-appimage: unavailable/)
  assert.equal(await f.baseline("opencode"), original)
  f.check(0, "opencode", "--write-baseline")
  host.git("tag", "v2.11.0")
  await host.commit({ [registry]: flags(), [client]: 'export const method = "tasks/get" // now always enabled' })
  const released = f.check(1, "opencode")
  assert.match(released, /OpenCode release \(v2\.10\.0 → v2\.11\.0\)/)
  assert.match(released, /- experimental\.mcp_tasks/)
  assert.match(released, /\+ experimental\.mcp_tasks/)
  assert.match(released, /## OpenCode release \(v2\.10\.0 [0-9a-f]+ -> v2\.11\.0 [0-9a-f]+\)/)
  assert.match(released, /## OpenCode development \(dev [0-9a-f]+ -> dev [0-9a-f]+\)/)
  assert.equal(released.match(/diff --git a\/packages\/core\/src\/mcp\/client\.ts/g)?.length, 2)
  assert.doesNotMatch(released, /AUDIT PACK TRUNCATED/)
  assert.ok(Buffer.byteLength(released.slice(released.indexOf("--- AUDIT PACK ---"))) < 44 * 1024 + 100)
})

test("OpenCode watch includes the Desktop plugin contract", async (t) => {
  const f = await fixture(t)
  const host = await f.repository("anomalyco/opencode", "dev")
  await host.commit({
    "packages/schema/src/config/flag.ts": 'export const registry = {\n  other: "Unrelated",\n} as const\n',
    "packages/core/src/mcp/client.ts": 'export const method = "events/list"',
    "packages/core/package.json": '{"dependencies":{"@modelcontextprotocol/client":"2.0.0"}}',
  })
  host.git("tag", "v2.10.0")
  f.check(0, "opencode", "--write-baseline")

  await host.commit({ "packages/desktop/crates/opencode-plugin-spec/contract.json": '{"contract":"1.21"}' })
  const contract = f.check(1, "opencode")
  assert.match(contract, /\+ packages\/desktop\/crates\/opencode-plugin-spec\/contract\.json/)

  await host.commit({ "packages/plugin/src/host.ts": 'export const gui = "psychoscript"' })
  const hostEntry = f.check(1, "opencode")
  assert.match(hostEntry, /\+ packages\/plugin\/src\/host\.ts/)

  const paths = [
    "packages/core/src/plugin.ts",
    "packages/core/src/plugin/gui.ts",
    "packages/core/src/plugin/module.ts",
    "packages/desktop/apps/desktop/src/plugin_host/runtime/sources.rs",
    "packages/desktop/features/plugin-boot/src/core.rs",
    "packages/desktop/features/plugin-dormancy/src/dormant/core.rs",
    "packages/desktop/crates/opencode-runtime/src/machines/plugin_warmth.rs",
    "packages/desktop/crates/opencode-kit/src/client/mcp/native/dial.rs",
    "packages/desktop/crates/opencode-kit/src/client/plugins.rs",
  ]
  await host.commit(Object.fromEntries(paths.map((path) => [path, "// runtime change"])))
  const runtime = f.check(1, "opencode")
  for (const path of paths) assert.ok(runtime.includes(`+ ${path}`), runtime)

  await host.commit({ "packages/desktop/Cargo.toml": '[package]\nname = "desktop"\n' })
  const toolchain = f.check(1, "opencode")
  assert.match(toolchain, /\+ packages\/desktop\/Cargo\.toml/)
})

import assert from "node:assert/strict"
import { access, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { $ } from "bun"
import { Host } from "@opencode/plugin/host"

const scratch = await mkdtemp(join(tmpdir(), "opencode-mcp-pack-"))
try {
  // Prepack also runs under npm pack --dry-run. Make the inner pack and install real.
  const result = await $`npm pack --dry-run=false --ignore-scripts --json --pack-destination ${scratch}`.quiet()
  const [packed] = result.json() as { name: string; filename: string }[]
  assert.ok(packed?.filename, "npm pack did not produce a tarball")
  const tarball = join(scratch, packed.filename)
  await $`npm install --prefix ${scratch} --dry-run=false --ignore-scripts --install-strategy=nested --no-audit --no-fund ${tarball}`

  const installed = join(scratch, "node_modules", packed.name)
  const dist = join(installed, "dist")
  await access(join(installed, "LICENSE"))
  await access(join(dist, "THIRD-PARTY-NOTICES.txt"))
  for (const name of ["apps", "client-credentials", "enterprise-auth", "events", "server-cards", "tasks"]) {
    const id = `mcp-${name}`
    const { server, gui } = Host.resolve({ directory: join(dist, id) })
    assert.ok(server, `${id}: no server entry in the tarball`)
    const module = (await Host.load(server)) as { default?: { id: string; setup: unknown } }
    assert.equal(module.default?.id, id)
    assert.equal(typeof module.default?.setup, "function")
    if (name === "apps" || name === "tasks") assert.ok(gui?.endsWith(".cjs"), `${id}: no Desktop entry in the tarball`)
  }

  await $`node --experimental-strip-types --test test/apps-browser.test.ts test/auth.test.ts test/events.test.ts test/opencode.test.ts`.env(
    { ...process.env, TEST_PLUGIN_DIST: dist },
  )
  console.log("Smoke passed: all six plugins loaded from the installed tarball.")
} finally {
  await rm(scratch, { recursive: true, force: true })
}

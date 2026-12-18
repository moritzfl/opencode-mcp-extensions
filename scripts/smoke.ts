import assert from "node:assert/strict"
import { access, cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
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
  const { server, gui, guiError } = Host.resolve({ directory: installed, name: packed.name })
  assert.ok(server, "No root server entry in the tarball")
  assert.ifError(guiError)
  assert.equal(gui?.format, "psychoscript", "No Psychoscript Desktop entry in the tarball")
  if (gui?.format !== "psychoscript") throw new Error("Wrong Desktop entrypoint format")
  const manifestPath = fileURLToPath(gui.manifest)
  const manifestText = await readFile(manifestPath, "utf8")
  assert.match(manifestText, /^contract = "1\.21"$/m)
  assert.match(manifestText, /^entry = "init\.js"$/m)
  assert.match(manifestText, /^capabilities = \["server-write"\]$/m)
  await access(join(dirname(manifestPath), "init.js"))
  await access(join(dirname(manifestPath), "locales", "en.json"))
  await access(join(dirname(manifestPath), "locales", "de.json"))
  const module = (await Host.load(server)) as { default?: { id: string; setup: unknown } }
  assert.equal(module.default?.id, packed.name)
  assert.equal(typeof module.default?.setup, "function")

  const manifest = JSON.parse(await readFile(join(installed, "package.json"), "utf8"))
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TEST_PLUGIN_DIST: dist,
    TEST_PLUGIN_TARBALL: tarball,
    TEST_PLUGIN_VERSION: manifest.version,
  }
  if (env.TEST_OPENCODE) {
    // Make a second, unpublished revision of the same payload for the registry's update test.
    const update = join(scratch, "update")
    await cp(installed, update, { recursive: true })
    const [major, minor, patch] = manifest.version.split(".")
    const version = `${major}.${minor}.${Number.parseInt(patch, 10) + 1}`
    await writeFile(join(update, "package.json"), JSON.stringify({ ...manifest, version }))
    const result =
      await $`npm pack ${update} --dry-run=false --ignore-scripts --json --pack-destination ${scratch}`.quiet()
    const [packed] = result.json() as { filename: string }[]
    env.TEST_PLUGIN_UPDATE_TARBALL = join(scratch, packed.filename)
    env.TEST_PLUGIN_UPDATE_VERSION = version
  }

  // Run sequentially to avoid competing with multiple sidecars on small runners.
  await $`node --experimental-strip-types --test --test-concurrency=1 test/auth-saml.test.ts test/auth-sso.test.ts test/auth.test.ts test/events.test.ts test/extensions.test.ts test/headers.test.ts test/keychain.test.ts test/opencode.test.ts test/server-cards.test.ts test/tasks-gui.test.ts test/tasks-model.test.ts test/tasks.test.ts test/version.test.ts`.env(
    env,
  )
  console.log("Smoke passed: server and Psychoscript Desktop entries resolved from the packed npm package.")
} finally {
  await rm(scratch, { recursive: true, force: true })
}

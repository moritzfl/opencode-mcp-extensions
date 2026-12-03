import { execFileSync, spawnSync } from "node:child_process"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { releaseProbeTarget } from "./drift/opencode.ts"

// Run the same plugin-free contract locally and in CI. Only the tagged npm
// release is executed; development-branch checks inspect git objects.
const { version, flags } = await releaseProbeTarget()
const scratch = await mkdtemp(join(tmpdir(), "opencode-drift-"))
try {
  let binary = process.env.TEST_OPENCODE
  if (!binary) {
    const windows = process.platform === "win32"
    const npm = windows ? "npm.cmd" : "npm"
    execFileSync(npm, ["install", "--no-save", "--no-audit", "--no-fund", `@opencode/cli@${version}`], {
      cwd: scratch,
      stdio: "inherit",
      shell: windows,
    })
    const dir = join(scratch, "node_modules", "@opencode", "cli")
    const manifest = JSON.parse(await readFile(join(dir, "package.json"), "utf8"))
    binary = join(dir, manifest.bin.opencode)
  }
  console.log(`Probing OpenCode ${version}: release defaults; experimental all_flags + ${flags.join(", ")}.`)
  const run = spawnSync("node", ["--experimental-strip-types", "--test", "test/opencode.test.ts"], {
    stdio: "inherit",
    env: {
      ...process.env,
      TEST_OPENCODE: binary,
      TEST_OPENCODE_VERSION: version,
      TEST_MCP_FLAGS: flags.join(","),
      TEST_OPENCODE_NATIVE_ONLY: "1",
    },
  })
  if (run.error) throw run.error
  process.exitCode = run.status ?? 1
} finally {
  await rm(scratch, { recursive: true, force: true })
}

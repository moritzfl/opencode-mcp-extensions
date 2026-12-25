import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { createReadStream, createWriteStream, existsSync } from "node:fs"
import { chmod, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import type { ReadableStream } from "node:stream/web"
import { desktopTarget } from "./desktop-feed.ts"

if (process.platform !== "linux" || !["x64", "arm64"].includes(process.arch))
  throw new Error("The AppImage smoke requires Linux x64 or arm64; use the native DMG smoke on macOS.")
const targetName = process.arch === "x64" ? "linux-x64-appimage" : "linux-arm64-appimage"

const pkg = JSON.parse(await readFile("package.json", "utf8"))
const hostVersion = process.env.TEST_OPENCODE_VERSION ?? pkg.devDependencies["@opencode/plugin"]
const packageVersion = pkg.version
// `--fetch` only downloads, for environments that lose network access before the test runs.
const fetchOnly = process.argv.includes("--fetch")
const cached = join(homedir(), ".cache", "opencode-mcp-desktop", `${hostVersion}-${targetName}.AppImage`)
const root = await mkdtemp(join(tmpdir(), "opencode-mcp-desktop-"))
const out = join(root, "out")
for (const directory of [
  out,
  join(root, "home"),
  join(root, "tmp"),
  join(root, "rune"),
  join(root, "runtime"),
  join(root, "xdg", "config"),
  join(root, "xdg", "data"),
  join(root, "xdg", "state"),
  join(root, "xdg", "cache"),
])
  await mkdir(directory, { recursive: true })
await chmod(join(root, "runtime"), 0o700)

async function download(): Promise<string> {
  const existing = process.env.TEST_OPENCODE_DESKTOP
  if (existing) return resolve(existing)
  // Only verified downloads are moved into the cache.
  if (existsSync(cached)) return cached
  const response = await fetch("https://opencode.ai/update/api/latest/desktop/opencode/")
  if (!response.ok) throw new Error(`Desktop update feed: HTTP ${response.status}`)
  const feed = (await response.json()) as any
  const target = desktopTarget(feed, hostVersion, targetName)
  if (!target) throw new Error(`No checksummed ${targetName} AppImage for OpenCode ${hostVersion}`)
  const file = fetchOnly ? `${cached}.part` : join(root, "opencode-desktop.AppImage")
  await mkdir(dirname(file), { recursive: true })
  const artifact = await fetch(target.url)
  if (!artifact.ok || !artifact.body) throw new Error(`AppImage download: HTTP ${artifact.status}`)
  await pipeline(Readable.fromWeb(artifact.body as ReadableStream), createWriteStream(file))
  const info = await stat(file)
  if (target.size !== undefined && info.size !== target.size)
    throw new Error(`AppImage size mismatch: expected ${target.size}, got ${info.size}`)
  const digest = createHash("sha256")
  for await (const chunk of createReadStream(file)) digest.update(chunk)
  assert.equal(digest.digest("hex"), target.sha256, "AppImage SHA-256 mismatch")
  await chmod(file, 0o755)
  if (!fetchOnly) return file
  await rename(file, cached)
  return cached
}

if (fetchOnly) {
  console.log(await download())
  await rm(root, { recursive: true, force: true })
  process.exit(0)
}

let succeeded = false
try {
  const appimage = await download()
  const script = join(out, "events.json")
  await writeFile(
    script,
    JSON.stringify([
      { t: 0.1, type: "key", name: "k", cmd: true },
      { t: 0.3, type: "type", text: "Open MCP Tasks", every: 0.02 },
      { t: 1.0, type: "key", name: "Enter" },
    ]),
  )
  const args = [...(process.env.TEST_OPENCODE_DESKTOP ? [] : ["--appimage-extract-and-run"]), "--version"]
  const versionOutput = await new Promise<string>((resolve, reject) => {
    const child = spawn(appimage, args)
    let output = ""
    child.stdout.on("data", (chunk) => (output += chunk))
    child.stderr.on("data", (chunk) => (output += chunk))
    child.on("error", reject)
    child.on("close", (code) =>
      code === 0 ? resolve(output) : reject(new Error(`Desktop --version exited ${code}: ${output}`)),
    )
  })
  assert.match(versionOutput, new RegExp(`\\b${hostVersion.replaceAll(".", "\\.")}\\b`), versionOutput)

  const child = spawn(
    appimage,
    [
      ...(process.env.TEST_OPENCODE_DESKTOP ? [] : ["--appimage-extract-and-run"]),
      "--scene",
      "session",
      "--directory",
      resolve("."),
      "--plugin-dir",
      resolve("dist/gui"),
      "--plugin-index",
      "--read-only",
      "--script",
      script,
      "--snap",
      join(out, "tasks.png"),
      "--tree",
      join(out, "tasks.tree.json"),
      "--at",
      "2",
      "--size",
      "1440x1000",
      "--scale",
      "1",
      "--settle",
    ],
    {
      env: {
        PATH: process.env.PATH,
        HOME: join(root, "home"),
        TMPDIR: join(root, "tmp"),
        LANG: process.env.LANG ?? "en_US.UTF-8",
        RUNE_DIRS_ROOT: join(root, "rune"),
        XDG_RUNTIME_DIR: join(root, "runtime"),
        RUNE_CPU_FIRST: "only",
        ...(process.env.TEST_DESKTOP_SMOKE_SOFTWARE ? { WGPU_ADAPTER_NAME: "llvmpipe" } : {}),
        XDG_CONFIG_HOME: join(root, "xdg", "config"),
        XDG_DATA_HOME: join(root, "xdg", "data"),
        XDG_STATE_HOME: join(root, "xdg", "state"),
        XDG_CACHE_HOME: join(root, "xdg", "cache"),
        OPENCODE_CONFIG_DIR: join(root, "xdg", "config", "opencode"),
        OPENCODE_DISABLE_AUTOUPDATE: "1",
        OPENCODE_NO_LOCAL_SERVER: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  )
  let logs = ""
  child.stdout.on("data", (chunk) => (logs += chunk))
  child.stderr.on("data", (chunk) => (logs += chunk))
  const timeout = setTimeout(() => child.kill("SIGKILL"), 120_000)
  const code = await new Promise<number | null>((resolve, reject) => {
    child.on("error", reject)
    child.on("close", resolve)
  }).finally(() => clearTimeout(timeout))
  await writeFile(join(out, "desktop.log"), logs)
  assert.equal(code, 0, logs)
  assert.match(
    logs,
    new RegExp(`plugin: opencode-mcp-extensions ${packageVersion.replaceAll(".", "\\.")} \\(contract 1\\.21`),
  )
  assert.match(logs, /panel: opencode-mcp-extensions\.tasks MCP Tasks/)
  assert.match(logs, /command: opencode-mcp-extensions\.tasks\.open Open MCP Tasks/)
  assert.doesNotMatch(logs, /Couldn.t sync the MCP task form|error: opencode-mcp-extensions/)
  const tree = await readFile(join(out, "tasks.tree.json"), "utf8")
  assert.match(tree, /panel-opencode-mcp-extensions:tasks/)
  assert.match(tree, /MCP Tasks/)
  assert.match(tree, /Connect to an OpenCode server to inspect MCP tasks\./)
  assert.ok((await stat(join(out, "tasks.png"))).size > 0)
  succeeded = true
  console.log(`Native Desktop ${hostVersion} Psychoscript panel rendered and passed tree/log checks.`)
} catch (error) {
  console.error(`Native Desktop evidence: ${out}`)
  throw error
} finally {
  if (succeeded && !process.env.TEST_DESKTOP_SMOKE_KEEP) await rm(root, { recursive: true, force: true })
  else if (succeeded) console.log(`Native Desktop evidence: ${out}`)
}

import { cp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { build } from "esbuild"

const bundledPackages = new Set<string>()

function collectPackages(files: Iterable<string>) {
  for (const file of files) {
    const path = file.replace(/^\0/, "").replaceAll("\\", "/")
    // Match the innermost node_modules directory, including scoped packages.
    const directory = /^(?:.*\/)?node_modules\/(?:@[^/]+\/)?[^/]+(?=\/)/.exec(path)?.[0]
    if (directory) bundledPackages.add(directory)
  }
}

const server = await build({
  entryPoints: { server: "src/index.ts", proxy: "src/auth/proxy.ts", relay: "src/events/relay.ts" },
  outdir: "dist",
  platform: "node",
  target: "node22",
  format: "esm",
  bundle: true,
  external: ["@napi-rs/keyring"],
  metafile: true,
  banner: {
    js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
  },
})
collectPackages(Object.keys(server.metafile.inputs))

// Psychoscript loads CommonJS directly. Bundle shared TypeScript logic but
// leave the two host-provided modules external.
await rm("dist/gui", { recursive: true, force: true })
await rm("dist/gui-experimental.cjs", { force: true })
const gui = await build({
  entryPoints: { "gui/init": "src/tasks/gui/index.ts" },
  outdir: "dist",
  platform: "browser",
  target: "es2022",
  format: "cjs",
  bundle: true,
  external: ["@opencode/plugin", "@opencode/ui"],
  metafile: true,
})
collectPackages(Object.keys(gui.metafile.inputs))

const pkg = JSON.parse(await readFile("package.json", "utf8"))
const manifest = await readFile("src/tasks/gui/plugin.toml", "utf8")
if (!/^version\s*=/m.test(manifest)) throw new Error("GUI manifest has no version field")
await writeFile("dist/gui/plugin.toml", manifest.replace(/^version\s*=.*$/m, `version = "${pkg.version}"`))
await cp("src/tasks/gui/locales", "dist/gui/locales", { recursive: true })

const packageDirectories = new Set(await Promise.all([...bundledPackages].map((directory) => realpath(directory))))
const notices = await Promise.all(
  [...packageDirectories].sort().map(async (directory) => {
    const { name, version, license } = JSON.parse(await readFile(join(directory, "package.json"), "utf8"))
    const files = await readdir(directory)
    const licenses = files.filter((file) => /^(?:licen[cs]e|copying)(?:[.-].*)?$/i.test(file))
    if (!licenses.length) throw new Error(`Missing license file for bundled package ${name}@${version}`)
    const notices = files.filter((file) => /^notice(?:[.-].*)?$/i.test(file))
    const texts = await Promise.all([...licenses, ...notices].map((file) => readFile(join(directory, file), "utf8")))
    return [`${name}@${version} (${license})`, ...texts.map((text) => text.trim())].join("\n\n")
  }),
)
await writeFile("dist/THIRD-PARTY-NOTICES.txt", `${notices.join("\n\n---\n\n")}\n`)

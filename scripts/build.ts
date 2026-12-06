import { readdir, readFile, realpath, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { build } from "esbuild"
import { build as buildGui } from "vite"
import { gui } from "@opencode/plugin/gui/vite"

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
  external: ["@napi-rs/keyring", "@node-saml/node-saml"],
  metafile: true,
  banner: {
    js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
  },
})
collectPackages(Object.keys(server.metafile.inputs))

const sandbox = await build({
  entryPoints: ["src/apps/sandbox.ts"],
  bundle: true,
  format: "iife",
  metafile: true,
  platform: "browser",
  write: false,
  minify: true,
})
collectPackages(Object.keys(sandbox.metafile.inputs))
const script = sandbox.outputFiles[0].text.replaceAll("</script", "<\\/script")
// Keep the Desktop URL out of the child document's inherited base URL.
const html = `<head><base href="about:blank"><style>html,body{margin:0;height:100%}</style></head><body><script>${script}</script></body>`

await buildGui({
  configFile: false,
  define: { __MCP_SANDBOX_HTML__: JSON.stringify(html) },
  plugins: [
    gui({ entry: "src/gui.ts" }),
    {
      name: "collect-bundled-packages",
      generateBundle(_options, bundle) {
        for (const output of Object.values(bundle)) {
          if (output.type === "chunk") collectPackages(output.moduleIds)
        }
      },
    },
  ],
  esbuild: { jsx: "automatic" },
  build: { emptyOutDir: false },
})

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

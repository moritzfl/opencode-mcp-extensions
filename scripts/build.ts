import { mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { build } from "esbuild"
import { build as buildGui } from "vite"
import { gui } from "@opencode/plugin/gui/vite"

const { version, dependencies } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"))
const bundledPackages = new Set<string>()

function collectPackages(files: Iterable<string>) {
  for (const file of files) {
    const path = file.replace(/^\0/, "").replaceAll("\\", "/")
    // Match the innermost node_modules directory, including scoped packages.
    const directory = /^(?:.*\/)?node_modules\/(?:@[^/]+\/)?[^/]+(?=\/)/.exec(path)?.[0]
    if (directory) bundledPackages.add(directory)
  }
}

for (const file of (await readdir("src")).filter((file) => file.endsWith(".ts"))) {
  const plugin = file.slice(0, -3)
  const name = `mcp-${plugin}`
  const directory = `dist/${name}`
  await mkdir(directory, { recursive: true })
  const entries: Record<string, string> = { server: `src/${file}` }
  if (plugin === "client-credentials" || plugin === "enterprise-auth") entries.proxy = "src/auth/proxy.ts"
  if (existsSync(`src/${plugin}/relay.ts`)) entries.relay = `src/${plugin}/relay.ts`
  const server = await build({
    entryPoints: entries,
    outdir: directory,
    platform: "node",
    target: "node22",
    format: "esm",
    bundle: true,
    metafile: true,
    external: ["@opencode/plugin", "@opencode/plugin/*"],
    banner: {
      js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
    },
  })
  collectPackages(Object.keys(server.metafile.inputs))
  const exports: Record<string, string> = { ".": "./server.js" }
  if (existsSync(`src/${plugin}/gui.tsx`)) {
    exports["./gui-experimental"] = "./gui-experimental.cjs"
    const define: Record<string, string> = {}
    if (plugin === "apps") {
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
      define.__MCP_SANDBOX_HTML__ = JSON.stringify(html)
    }
    await buildGui({
      configFile: false,
      define,
      plugins: [
        gui({ entry: `src/${plugin}/gui.tsx`, outFile: `${directory}/gui-experimental.cjs` }),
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
  }
  await writeFile(
    `${directory}/package.json`,
    JSON.stringify(
      {
        name: `opencode-${name}`,
        version,
        type: "module",
        exports,
        peerDependencies: { "@opencode/plugin": dependencies["@opencode/plugin"] },
      },
      null,
      2,
    ) + "\n",
  )
}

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

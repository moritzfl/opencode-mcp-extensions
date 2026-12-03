import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { build } from "esbuild"
import { build as buildGui } from "vite"
import { gui } from "@opencode/plugin/gui/vite"

const { version, devDependencies } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"))

for (const file of (await readdir("src")).filter((file) => file.endsWith(".ts"))) {
  const plugin = file.slice(0, -3)
  const name = `mcp-${plugin}`
  const directory = `dist/${name}`
  await mkdir(directory, { recursive: true })
  const entries: Record<string, string> = { server: `src/${file}` }
  if (plugin === "client-credentials" || plugin === "enterprise-auth") entries.proxy = "src/auth/proxy.ts"
  if (existsSync(`src/${plugin}/relay.ts`)) entries.relay = `src/${plugin}/relay.ts`
  await build({
    entryPoints: entries,
    outdir: directory,
    platform: "node",
    target: "node22",
    format: "esm",
    bundle: true,
    external: ["@opencode/plugin", "@opencode/plugin/*"],
    banner: {
      js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
    },
  })
  const exports: Record<string, string> = { ".": "./server.js" }
  if (existsSync(`src/${plugin}/gui.tsx`)) {
    exports["./gui-experimental"] = "./gui-experimental.cjs"
    const define: Record<string, string> = {}
    if (plugin === "apps") {
      const sandbox = await build({
        entryPoints: ["src/apps/sandbox.ts"],
        bundle: true,
        format: "iife",
        platform: "browser",
        write: false,
        minify: true,
      })
      const script = sandbox.outputFiles[0].text.replaceAll("</script", "<\\/script")
      // Keep the Desktop URL out of the child document's inherited base URL.
      const html = `<head><base href="about:blank"><style>html,body{margin:0;height:100%}</style></head><body><script>${script}</script></body>`
      define.__MCP_SANDBOX_HTML__ = JSON.stringify(html)
    }
    await buildGui({
      configFile: false,
      define,
      plugins: [gui({ entry: `src/${plugin}/gui.tsx`, outFile: `${directory}/gui-experimental.cjs` })],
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
        peerDependencies: { "@opencode/plugin": devDependencies["@opencode/plugin"] },
      },
      null,
      2,
    ) + "\n",
  )
}

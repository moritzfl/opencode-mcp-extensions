import { fileURLToPath } from "node:url"
import { openCode, openCodeAudit } from "./drift/opencode.ts"
import { spec, specAudit } from "./drift/spec.ts"
import { baseline, changes, save } from "./drift/state.ts"

async function main() {
  const [scope, option, ...extra] = process.argv.slice(2)
  if ((scope !== "spec" && scope !== "opencode") || (option && option !== "--write-baseline") || extra.length) {
    throw new Error("Usage: bun scripts/drift.ts <spec|opencode> [--write-baseline]")
  }
  const file = fileURLToPath(new URL(`../drift/${scope}.json`, import.meta.url))
  const current = await (scope === "spec" ? spec() : openCode())
  for (const [name, src] of Object.entries(current.sources).sort(([a], [b]) => a.localeCompare(b))) {
    console.log(`${name}: ${src.ref} https://github.com/${src.repo}/tree/${src.commit}`)
  }
  if (option === "--write-baseline") {
    await save(file, current)
    console.log(`Wrote ${file}.`)
    return 0
  }
  const previous = await baseline(file)
  const diff = changes(previous, current)
  if (!diff.length) {
    console.log("No drift from the reviewed baseline.")
    return 0
  }
  console.log("\nUpstream changes need review:\n" + diff.join("\n"))
  console.log(`\n${await (scope === "opencode" ? openCodeAudit(previous, current) : specAudit(previous, current))}`)
  return 1
}

try {
  process.exitCode = await main()
} catch (error) {
  console.error(`Drift check incomplete: ${error instanceof Error ? error.message : error}`)
  process.exitCode = 2
}

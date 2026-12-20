import { latestOpenCode, upstream, type Upstream } from "./git.ts"
import { source, type Snapshot } from "./state.ts"

const repo = "anomalyco/opencode"
const registry = "packages/schema/src/config/flag.ts"
const relevant = /\bmcp\b|model context protocol|server cards?|id-jag/i

/** Read the public flag registry as data; never import or evaluate upstream code. */
function mcpFlags(text: string): Record<string, string> {
  const body = /^export const registry\s*=\s*\{([\s\S]*?)^\}/mu.exec(text)?.[1]?.trim()
  if (!body) throw new Error(`Cannot find the experimental flag registry in ${registry}.`)
  const entry = /\s*([a-z][a-z0-9_]*)\s*:\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)')\s*(?:,|$)/gy
  const flags: Record<string, string> = {}
  while (entry.lastIndex < body.length) {
    const offset = entry.lastIndex
    const match = entry.exec(body)
    if (!match) throw new Error(`Unknown flag registry syntax near ${body.slice(offset, offset + 60)}.`)
    const [, key, double, single] = match
    const description = double ?? single
    if (relevant.test(key.replaceAll("_", " ")) || relevant.test(description)) flags[key] = description
  }
  return flags
}

function flagGroups(text: string, name: string) {
  // A flag can change from local-only or explicit opt-in without being renamed.
  const declarations = text.matchAll(/export const (\w+)[^=\n]*=\s*(?:new Set\(\s*)?\[([^\]]*)\]/gu)
  return [...declarations]
    .filter(([, , keys]) => [...keys.matchAll(/["'](\w+)["']/g)].some(([, key]) => key === name))
    .map(([, group]) => group)
    .sort()
}

// Watch negotiation/transport and the Desktop plugin contract even when no
// recognizable literal changes. The 2.6 Psychoscript migration changed the
// latter without altering any MCP wire method.
const implementation =
  /^packages\/(?:core\/src\/(?:mcp\/|(?:tool\/)?plugin\/mcp[-.]|plugin\/(?:gui|module)\.ts$|flag\/resolve\.ts$|plugin\.ts$)|schema\/src\/(?:config\/)?mcp[-./]|plugin\/src\/host\.ts$)/
// Desktop split plugin startup and dormancy out of plugin_host in 2.6.5.
const desktop =
  /^packages\/desktop\/(?:Cargo\.(?:toml|lock)$|apps\/desktop\/src\/plugin_host\/|features\/plugin-(?:boot|dormancy)\/|crates\/(?:opencode-plugin-(?:spec|runtime)\/|opencode-runtime\/src\/machines\/plugin_warmth\.rs$))/
// Desktop MCP transport and remote GUI loading also sit outside plugin_host.
const desktopClient = /^packages\/desktop\/crates\/opencode-kit\/src\/client\/(?:mcp\/|plugins\.rs$)/
const markers = [
  "io[.]modelcontextprotocol/[[:alnum:]_.-]+",
  "@modelcontextprotocol/([[:alnum:]_-]+/ext/|ext-)[[:alnum:]_./-]+",
  "(notifications/)?(tasks|ui|skills|events)/[[:alnum:]_/-]+",
  "[.]well-known/ai-catalog[.]json|application/mcp-server-card[+]json|text/html;profile=mcp-app",
  "client_credentials|urn:ietf:params:oauth:(token-type:id-jag|grant-type:jwt-bearer)",
]
const literals = `["'\`](${markers.join("|")})["'\`]`
const code = ["ts", "tsx", "rs"].map((ext) => `:(glob)packages/**/src/**/*.${ext}`)

async function openCodeSource(up: Upstream) {
  const observed = source(up)
  const [flagFile, references, manifest] = await Promise.all([
    up.read(registry),
    up.grep(literals, code),
    up.read("packages/core/package.json"),
  ])
  for (const [name, description] of Object.entries(mcpFlags(flagFile))) {
    const groups = flagGroups(flagFile, name)
    observed.facts[`experimental.${name}`] = groups.length ? `${description} [${groups.join(", ")}]` : description
  }
  const locations = new Map<string, Set<string>>()
  for (const { path, match } of references) {
    const token = match.slice(1, -1)
    if (!locations.has(token)) locations.set(token, new Set())
    locations.get(token)!.add(path)
  }
  for (const [token, paths] of locations) observed.facts[`source reference: ${token}`] = [...paths].sort().join(", ")
  for (const [name, version] of Object.entries<string>(JSON.parse(manifest).dependencies)) {
    if (name.startsWith("@modelcontextprotocol/")) observed.facts[`MCP dependency: ${name}`] = version
  }
  for (const item of up.tree) {
    if (
      item.type === "blob" &&
      (implementation.test(item.path) ||
        desktop.test(item.path) ||
        desktopClient.test(item.path) ||
        /^patches\/@modelcontextprotocol(%2f|\/)/i.test(item.path))
    )
      observed.files[item.path] = item.sha
  }
  if (!Object.hasOwn(observed.files, "packages/core/src/mcp/client.ts"))
    throw new Error("OpenCode's MCP client moved. Review its new location before updating the watch.")
  return observed
}

export async function openCode(): Promise<Snapshot> {
  const release = await latestOpenCode()
  // Both refs share a bare git cache. Finish each fetch before starting the next.
  const stable = await upstream(repo, `refs/tags/${release}`)
  const development = await upstream(repo)
  const [released, dev] = await Promise.all([openCodeSource(stable), openCodeSource(development)])
  return { format: 1, sources: { "OpenCode release": released, "OpenCode development": dev } }
}

export async function releaseProbeTarget() {
  const tag = await latestOpenCode()
  const released = await upstream(repo, `refs/tags/${tag}`)
  return { version: tag.slice(1), flags: Object.keys(mcpFlags(await released.read(registry))).sort() }
}

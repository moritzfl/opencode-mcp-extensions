import { upstream, type TreeEntry } from "./git.ts"
import { source, type Snapshot } from "./state.ts"

type CatalogEntry = { name: string; stage: string; repo: string; link: string }
function catalog(markdown: string): CatalogEntry[] {
  const sections = markdown.split(/^## Official Extension Repositories[ \t]*\r?$/m)[1]?.split(/^## /m, 1)[0]
  if (!sections) throw new Error("Official MCP extension catalog section missing.")
  const entries: CatalogEntry[] = []
  for (const section of sections.split(/^### /m).slice(1)) {
    const repo = section.match(/https:\/\/github\.com\/(modelcontextprotocol\/ext-[a-z0-9-]+)\b/)?.[1]
    let sawTable = false
    for (const line of section.split("\n")) {
      if (!line.trimStart().startsWith("|") || /^\s*\|\s*(?:Extension\s*\||:?-+)/i.test(line)) continue
      const row = /^\s*\|\s*\[([^\]]+)\]\(([^)]+)\)\s*\|\s*([^|]+)\|/u.exec(line)
      if (!row) throw new Error(`Cannot parse extension catalog row: ${line}`)
      sawTable = true
      const stage = row[3].replaceAll("*", "").trim()
      if (/^(Experimental|Archived|Core|Promoted|Retired|Ended)\b/i.test(stage)) continue
      if (!repo || !/^(Beta|Stable)\b/i.test(stage)) throw new Error(`Unrecognized stage or repository for ${row[1]}.`)
      if (entries.some((e) => e.name === row[1])) throw new Error(`Duplicate extension: ${row[1]}`)
      entries.push({ name: row[1], stage, repo, link: row[2] })
    }
    if (repo && !sawTable) throw new Error(`No catalog table found for ${repo}.`)
  }
  if (!entries.length) throw new Error("Parsed no Beta/Stable MCP extensions.")
  return entries
}
function publishedFile({ type, path }: TreeEntry, repo: string) {
  if (type !== "blob" || /(?:^|\/)(draft|experimental|archived)(?:\/|$)/.test(path)) return false
  return (
    /^(?:specification|schemas?)\/(?:stable|beta|\d{4}-\d{2}-\d{2})(?:\/|\.|$)/.test(path) ||
    (repo === "modelcontextprotocol/ext-server-card" && /^(?:schema\.(?:ts|json)|docs\/discovery\.md)$/.test(path))
  )
}
function wireMethods(text: string) {
  const fields = text.matchAll(/(?:["']method["']|\bmethod)\s*:\s*["'`]([a-z][\w.-]*(?:\/[\w.-]+)*)["'`]/g)
  const headings = text.matchAll(/^#{1,6}\s+(?:Request|Notification|Method):\s*`([a-z][\w.-]*(?:\/[\w.-]+)*)`/gm)
  return [...new Set([...fields, ...headings].map((m) => m[1]))].sort()
}
export async function spec(): Promise<Snapshot> {
  const core = await upstream("modelcontextprotocol/modelcontextprotocol")
  const catalogFile = "docs/extensions/overview.mdx"
  const entries = catalog(await core.read(catalogFile))
  const primary = source(core)
  const snapshot: Snapshot = { format: 1, sources: { MCP: primary } }
  for (const entry of entries)
    primary.facts[`extension: ${entry.name}`] = `${entry.stage} | ${entry.repo} | ${entry.link}`
  // A published schema and its dated normative prose can change independently.
  const docs = JSON.parse(await core.read("docs/docs.json"))
  const redirect = docs.redirects.find((entry: { source: string }) => entry.source === "/specification/latest")
  const latest = /^\/specification\/(\d{4}-\d{2}-\d{2})$/.exec(redirect?.destination)?.[1]
  if (!latest) throw new Error("Cannot resolve MCP's published /specification/latest revision.")
  primary.facts["latest published protocol"] = latest
  for (const item of core.tree) {
    const date = /^(?:schema|docs\/specification)\/(\d{4}-\d{2}-\d{2})$/.exec(item.path)?.[1]
    if (item.type === "tree" && date && date <= latest) primary.files[item.path] = item.sha
  }
  if (!primary.files[`schema/${latest}`] || !primary.files[`docs/specification/${latest}`])
    throw new Error(`Missing published MCP schema or prose for ${latest}.`)
  const methods = wireMethods(await core.read(`schema/${latest}/schema.ts`))
  if (!methods.length) throw new Error(`No wire methods found in schema/${latest}/schema.ts.`)
  for (const name of methods) primary.facts[`method: ${name}`] = "published"
  await Promise.all(
    [...new Set(entries.map((e) => e.repo))].map(async (repo) => {
      const ext = await upstream(repo)
      const observed = source(ext)
      const files = ext.tree.filter((e) => publishedFile(e, repo))
      if (!files.length) {
        const names = entries
          .filter((e) => e.repo === repo)
          .map((e) => `${e.name} (${e.stage})`)
          .join(", ")
        throw new Error(
          `Catalog lists ${names}, but no published specification was found in ${repo}. Review its layout.`,
        )
      }
      for (const file of files) {
        observed.files[file.path] = file.sha
        if (/\.(mdx?|ts)$/.test(file.path) && !file.path.endsWith("spec.types.ts")) {
          for (const name of wireMethods(await ext.read(file.path))) observed.facts[`method: ${name}`] = "published"
        }
      }
      snapshot.sources[repo.split("/")[1]] = observed
    }),
  )
  return snapshot
}

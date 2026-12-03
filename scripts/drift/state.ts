import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import { Schema as S } from "effect"
import type { Upstream } from "./git.ts"

const dictionary = S.Record(S.String, S.String)
const sourceSchema = S.Struct({
  repo: S.String,
  ref: S.String,
  commit: S.String.check(S.isPattern(/^[a-f0-9]{40,64}$/)),
  facts: dictionary,
  files: dictionary,
})
const snapshotSchema = S.Struct({ format: S.Literal(1), sources: S.Record(S.String, sourceSchema) })
type Source = {
  repo: string
  ref: string
  commit: string
  facts: Record<string, string>
  files: Record<string, string>
}
export type Snapshot = { format: 1; sources: Record<string, Source> }
export function source(repo: Pick<Upstream, "repo" | "ref" | "commit">): Source {
  return { repo: repo.repo, ref: repo.ref, commit: repo.commit, facts: {}, files: {} }
}
function ordered<T>(data: Record<string, T>) {
  return Object.fromEntries(
    Object.keys(data)
      .sort()
      .map((key) => [key, data[key]]),
  ) as Record<string, T>
}
export async function baseline(file: string) {
  return S.decodeUnknownSync(snapshotSchema)(JSON.parse(await readFile(file, "utf8")))
}
export async function save(file: string, state: Snapshot) {
  for (const src of Object.values(state.sources)) {
    src.facts = ordered(src.facts)
    src.files = ordered(src.files)
  }
  state.sources = ordered(state.sources)
  await mkdir(dirname(file), { recursive: true })
  const temp = `${file}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, JSON.stringify(state, null, 2) + "\n", { flag: "wx" })
    await rename(temp, file)
  } finally {
    await rm(temp, { force: true })
  }
}
export function changes(previous: typeof snapshotSchema.Type, current: Snapshot): string[] {
  const out: string[] = []
  for (const key of [...new Set([...Object.keys(previous.sources), ...Object.keys(current.sources)])].sort()) {
    const before = previous.sources[key],
      after = current.sources[key]
    if (!before || !after) {
      out.push(
        `${after ? "+" : "-"} ${key}: ${after ? "new" : "removed"} source https://github.com/${(after ?? before).repo}`,
      )
      continue
    }
    const lines: string[] = []
    for (const group of ["facts", "files"] as const) {
      const a = before[group],
        b = after[group]
      for (const name of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
        if (a[name] === b[name]) continue
        const mark = a[name] === undefined ? "+" : b[name] === undefined ? "-" : "~"
        const value = group === "facts" ? ` — ${[a[name], b[name]].filter((v) => v !== undefined).join(" → ")}` : ""
        lines.push(`  ${mark} ${name}${value}`)
      }
    }
    if (lines.length) {
      out.push(
        `${key} (${before.ref} → ${after.ref}): https://github.com/${after.repo}/compare/${before.commit}...${after.commit}`,
        ...lines,
      )
    }
  }
  return out
}

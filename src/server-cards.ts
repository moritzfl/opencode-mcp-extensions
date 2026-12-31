import type { Plugin } from "@opencode/plugin"
import { Schema as S } from "effect"
import { fromJsonSchema } from "@modelcontextprotocol/client"
import { createHash } from "node:crypto"
import { address, automaticBrowse, endpoint, env, envName, serverName, strict, text } from "./shared/config.ts"
import { registerProbe, type Check } from "./shared/diagnostics.ts"
import { object, message, type Json } from "./shared/types.ts"

const cardType = "application/mcp-server-card+json"
const catalogType = "application/ai-catalog+json"
const cardSchema = "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json"
const sourceConfig = S.Struct({
  url: address,
  type: S.optionalKey(S.Literals(["card", "catalog", "domain"])),
  // A linked card can live on another host. Only contact origins named by the operator.
  origins: S.optionalKey(S.Array(address)),
})
const selection = S.Struct({
  source: text,
  name: text,
  endpoint: address,
  remote: S.optionalKey(S.Int.check(S.isGreaterThanOrEqualTo(0))),
  variables: S.optionalKey(S.Record(S.String, S.String)),
  headersFromEnv: S.optionalKey(S.Record(S.String, envName)),
})
const options = S.Struct({
  sources: S.optionalKey(S.Record(serverName, sourceConfig)),
  servers: S.optionalKey(S.Record(serverName, selection)),
})

async function readJson(url: URL, accept: string, signal?: AbortSignal): Promise<unknown> {
  const res = await fetch(url, { headers: { Accept: accept }, redirect: "error", signal })
  if (!res.ok) throw new Error(`Discovery failed: HTTP ${res.status} from ${url.origin}`)
  const chunks = []
  let bytes = 0
  if (!res.body) throw new Error("Missing discovery document.")
  for await (const chunk of res.body) {
    bytes += chunk.length
    if (bytes > 1024 * 1024) throw new Error("Discovery document exceeds 1 MiB.")
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"))
}

const variable = S.Struct({
  default: S.optionalKey(S.String),
  value: S.optionalKey(S.String),
  choices: S.optionalKey(S.Array(S.String)),
  isSecret: S.optionalKey(S.Boolean),
})
const card = S.Struct({
  $schema: S.Literal(cardSchema),
  name: S.String.check(S.isPattern(/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/)),
  version: text,
  description: text,
  title: S.optionalKey(S.String),
  remotes: S.optionalKey(
    S.Array(
      S.Struct({
        type: S.Literals(["streamable-http", "sse"]),
        url: text,
        supportedProtocolVersions: S.optionalKey(S.Array(S.String)),
        headers: S.optionalKey(
          S.Array(S.Struct({ ...variable.fields, name: text, isRequired: S.optionalKey(S.Boolean) })),
        ),
        variables: S.optionalKey(S.Record(S.String, variable)),
      }),
    ),
  ),
})
const parseCard = S.decodeUnknownSync(card)
type Card = typeof card.Type

type Input = { isSecret?: boolean; value?: string; default?: string }
function redactInput<T extends Input>(input: T): T {
  if (input.isSecret !== true) return input
  const redacted = { ...input }
  delete redacted.value
  delete redacted.default
  return redacted
}

/** Remove secret values only at the model-output boundary; connection setup uses the original card. */
export function redactCardSecrets(card: Card): Card {
  return {
    ...card,
    ...(card.remotes
      ? {
          remotes: card.remotes.map((remote) => ({
            ...remote,
            ...(remote.headers ? { headers: remote.headers.map(redactInput) } : {}),
            ...(remote.variables
              ? {
                  variables: Object.fromEntries(
                    Object.entries(remote.variables).map(([name, input]) => [name, redactInput(input)]),
                  ),
                }
              : {}),
          })),
        }
      : {}),
  }
}

type Registration = { type: "remote"; url: string; protocol?: "2026-07-28"; headers?: Record<string, string> }

export async function discover(source: typeof sourceConfig.Type, signal?: AbortSignal): Promise<Card[]> {
  const base = endpoint(source.url)
  if (!source.type || source.type === "card") return [parseCard(await readJson(base, cardType, signal))]
  const catalog = source.type === "domain" ? new URL("/.well-known/ai-catalog.json", base) : base
  const data = await readJson(catalog, catalogType, signal)
  if (!object(data) || !Array.isArray(data.entries) || data.entries.length > 256)
    throw new Error("Invalid or oversized AI Catalog.")
  const origins = new Set([base.origin, ...(source.origins ?? []).map((x) => endpoint(x).origin)])
  const result = []
  for (const entry of data.entries.filter((x) => x?.type === cardType)) {
    if ("url" in entry === "data" in entry)
      throw new Error("A catalog entry needs exactly one card URL or inline card.")
    if (entry.data) result.push(parseCard(entry.data))
    else {
      const url = endpoint(entry.url)
      if (!origins.has(url.origin))
        throw new Error(`Add ${url.origin} to this source's origins before fetching its card.`)
      result.push(parseCard(await readJson(url, cardType, signal)))
    }
  }
  return result
}

export function connection(cards: readonly Card[], choice: Omit<typeof selection.Type, "source">): Registration {
  const found = cards.filter((x) => x.name === choice.name)
  if (found.length !== 1) throw new Error(`Expected exactly one card named ${choice.name}.`)
  const remote = found[0].remotes?.[choice.remote ?? 0]
  if (remote?.type !== "streamable-http") throw new Error("Choose a Streamable HTTP endpoint from the card.")
  const value = remote.url.replace(/\{(\w+)\}/gu, (_, key) => {
    const input = remote.variables?.[key]
    const value = input?.value ?? choice.variables?.[key] ?? input?.default
    if (!input || input.isSecret || !value || (input.choices && !input.choices.includes(value)))
      throw new Error(`Missing or invalid URL variable: ${key}`)
    return value
  })
  const url = endpoint(value).href
  if (url !== endpoint(choice.endpoint).href)
    throw new Error("Server Card endpoint differs from the selected endpoint.")
  const headers: Record<string, string> = {}
  for (const header of remote.headers ?? []) {
    const variable = choice.headersFromEnv?.[header.name]
    const literal = header.value ?? header.default
    if (variable) headers[header.name] = env(variable)
    else if (!header.isSecret && literal && !literal.includes("{")) headers[header.name] = literal
    else if (header.isRequired) throw new Error(`Provide headersFromEnv for ${header.name}.`)
  }
  const versions = remote.supportedProtocolVersions ?? []
  // Native auto-discovery can fall back to initialize. A 2026-only server can
  // require the version header on the very first discovery request.
  const protocol = versions.length === 1 && versions[0] === "2026-07-28" ? "2026-07-28" : undefined
  return { type: "remote", url, ...(protocol && { protocol }), ...(Object.keys(headers).length ? { headers } : {}) }
}

export default {
  id: "mcp-server-cards",
  async setup(ctx) {
    const config = S.decodeUnknownSync(options, strict)(ctx.options)
    const sources = config.sources ?? {}
    const lookup = (key: string, signal?: AbortSignal) => {
      if (!Object.hasOwn(sources, key)) throw new Error("Unknown card source.")
      return discover(sources[key], AbortSignal.any([AbortSignal.timeout(15000), ...(signal ? [signal] : [])]))
    }
    registerProbe(ctx, {
      extension: "mcp-server-cards",
      async run({ live, signal }) {
        if (!live) return []
        const checks: Check[] = []
        for (const [name, source] of Object.entries(sources)) {
          try {
            const cards = await discover(source, AbortSignal.any([signal, AbortSignal.timeout(10000)]))
            checks.push({
              extension: "mcp-server-cards",
              server: name,
              stage: "discovery",
              status: "ok",
              message: `Discovered ${cards.length} card${cards.length === 1 ? "" : "s"}.`,
            })
          } catch (error) {
            checks.push({
              extension: "mcp-server-cards",
              server: name,
              stage: "discovery",
              status: "error",
              message: message(error),
            })
          }
        }
        return checks
      },
    })
    const lists = new Map<string, Card[]>()
    const registrations = new Map<string, Registration>()
    for (const [name, choice] of Object.entries(config.servers ?? {})) {
      if (!lists.has(choice.source)) lists.set(choice.source, await lookup(choice.source))
      registrations.set(name, connection(lists.get(choice.source)!, choice))
    }
    const prefix = `selection:${createHash("sha256")
      .update(JSON.stringify([ctx.location.directory, ctx.location.workspaceID]))
      .digest("hex")}:`
    const saved = new Map<string, Registration>()
    async function rollback(name: string, value: Json | undefined, selected: Registration | undefined, cause: unknown) {
      try {
        if (value === undefined) await ctx.storage.remove(prefix + name)
        else await ctx.storage.set(prefix + name, value)
      } catch (error) {
        throw new AggregateError([cause, error], "Server Card reload and storage rollback failed")
      }
      if (selected) saved.set(name, selected)
      else saved.delete(name)
      try {
        await ctx.mcp.reload()
      } catch (error) {
        throw new AggregateError([cause, error], "Server Card reload and rollback failed")
      }
    }
    let after: string | undefined
    do {
      const page = await ctx.storage.scan({ prefix, after, limit: 100 })
      for (const { key, value } of page.entries) {
        const name = key.slice(prefix.length)
        if (S.is(serverName)(name) && object(value) && S.is(address)(value.url)) {
          const protocol = value.protocol === "2026-07-28" ? value.protocol : undefined
          saved.set(name, { type: "remote", url: value.url, ...(protocol && { protocol }) })
        }
      }
      after = page.next
    } while (after)
    await ctx.mcp.transform((editor) => {
      for (const [name, config] of registrations) {
        if (editor.get(name) && !(name === "browse" && automaticBrowse(editor.get(name))))
          throw new Error(`MCP server name "${name}" is already in use.`)
        editor.set(name, config)
      }
      // User configuration owns the name if added after a discovery command, unless it is the
      // automatic browse entry, which a saved selection replaces.
      for (const [name, config] of saved)
        if (!editor.get(name) || (name === "browse" && automaticBrowse(editor.get(name)))) editor.set(name, config)
    })
    const changing = new Set<string>()
    await ctx.command.transform((editor) => {
      editor.add({
        name: "mcp-card-connect",
        description: "Connect a chosen card: <alias> <source> <card-name> [remote-index]",
        execute: async ({ sessionID, prompt }) => {
          const [name, key, cardName, index = "0", ...extra] = prompt.text.trim().split(/\s+/)
          if (!S.is(serverName)(name) || !cardName || !/^\d+$/.test(index) || extra.length)
            throw new Error("Usage: /mcp-card-connect <alias> <source> <card-name> [remote-index]")
          if (changing.has(name)) throw new Error(`Already changing ${name}.`)
          changing.add(name)
          try {
            if ((await ctx.mcp.list()).data.some((server) => server.name === name)) {
              // The server list reports names only, so read the current entry through an editor
              // to tell the automatic browse server from a configured one.
              let replaceable = false
              if (name === "browse") {
                const registration = await ctx.mcp.transform((editor) => {
                  replaceable = automaticBrowse(editor.get(name))
                })
                await registration.dispose()
              }
              if (!replaceable) throw new Error(`MCP server name "${name}" is already in use.`)
            }
            const cards = await lookup(key)
            const remote = cards.find((c) => c.name === cardName)?.remotes?.[Number(index)]
            if (!remote || remote.url.includes("{") || remote.headers?.some((h) => h.isRequired || h.value))
              throw new Error(
                "Choose a concrete endpoint without required headers, or configure this card under options.server-cards.servers.",
              )
            const selected = connection(cards, {
              name: cardName,
              remote: Number(index),
              endpoint: remote.url,
              variables: {},
              headersFromEnv: {},
            })
            if (selected.headers)
              throw new Error("Use options.server-cards.servers to approve card-provided HTTP headers.")
            await ctx.permission.assert({ sessionID, action: "mcp_card_connect", resources: [selected.url] })
            const { url, protocol } = selected
            const previous = await ctx.storage.get(prefix + name)
            const previousSaved = saved.get(name)
            try {
              await ctx.storage.set(prefix + name, { url, ...(protocol && { protocol }) })
              saved.set(name, selected)
              await ctx.mcp.reload()
            } catch (error) {
              await rollback(name, previous, previousSaved, error)
              throw error
            }
            await ctx.session.synthetic({
              sessionID,
              text: `Registered MCP server ${name}: ${selected.url}`,
              resume: false,
            })
          } finally {
            changing.delete(name)
          }
        },
      })
      editor.add({
        name: "mcp-card-forget",
        description: "Remove a server previously added by /mcp-card-connect: <alias>",
        execute: async ({ sessionID, prompt }) => {
          const name = prompt.text.trim()
          const selected = saved.get(name)
          if (!selected || changing.has(name)) throw new Error("No available saved selection with that name.")
          changing.add(name)
          try {
            await ctx.permission.assert({ sessionID, action: "mcp_card_forget", resources: [selected.url] })
            const previous = await ctx.storage.get(prefix + name)
            try {
              await ctx.storage.remove(prefix + name)
              saved.delete(name)
              await ctx.mcp.reload()
            } catch (error) {
              await rollback(name, previous, selected, error)
              throw error
            }
            await ctx.session.synthetic({
              sessionID,
              text: `Removed saved Server Card selection ${name}.`,
              resume: false,
            })
          } finally {
            changing.delete(name)
          }
        },
      })
    })
    await ctx.tool.transform((editor) =>
      editor.add({
        name: "mcp_discover_cards",
        description: `List Server Cards from a configured source: ${Object.keys(sources).join(", ") || "(none)"}.`,
        input: fromJsonSchema<{ source: string }>({
          type: "object",
          properties: { source: { type: "string" } },
          required: ["source"],
          additionalProperties: false,
        }),
        execute: async ({ source }, call) => {
          await ctx.permission.assert({
            sessionID: call.sessionID,
            agent: call.agent,
            action: "mcp_discover_cards",
            resources: [source],
          })
          return { content: JSON.stringify((await lookup(source, call.signal)).map(redactCardSecrets)) }
        },
      }),
    )
  },
} satisfies Plugin.Plugin

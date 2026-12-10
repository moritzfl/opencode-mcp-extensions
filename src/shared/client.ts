import { createHash } from "node:crypto"
import { resolve } from "node:path"
import { Client, type ClientCapabilities, type Tool } from "@modelcontextprotocol/client"
import type { Plugin } from "@opencode/plugin"
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio"
import { authExtensions, httpTransport } from "../auth/transport.ts"
import { env, type Servers } from "./config.ts"
import { asJson, object, type PermissionCall } from "./types.ts"

export function fingerprint(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}

export function upstreams(
  ctx: { app: { name: string; version: string }; location?: { directory: string } },
  definitions: Servers,
  extension: string,
  settings: NonNullable<ClientCapabilities["extensions"]>[string],
  options: { capabilities?: ClientCapabilities; allowMissingLegacyDeclaration?: boolean; serverPrefix?: string } = {},
) {
  const pending = new Map<string, Promise<Client>>()
  const clients = new Set<Client>()
  const lifetime = new AbortController()
  const info = { name: ctx.app.name, version: ctx.app.version }
  function advertised(entry: Servers[string]): ClientCapabilities {
    return {
      ...options.capabilities,
      extensions: {
        [extension]: settings,
        ...("auth" in entry && entry.auth ? { [authExtensions[entry.auth.type]]: {} } : {}),
      },
    }
  }
  function config(name: string) {
    if (!Object.hasOwn(definitions, name)) throw new Error(`Unknown configured MCP server: ${name}`)
    return definitions[name]
  }
  function get(name: string): Promise<Client> {
    const existing = pending.get(name)
    if (existing) return existing
    const entry = config(name)
    const client = new Client(info, {
      versionNegotiation: { mode: "auto" },
      capabilities: advertised(entry),
    })
    const transport =
      "url" in entry
        ? httpTransport(entry, { server: `${options.serverPrefix ?? ""}${name}`, signal: lifetime.signal })
        : new StdioClientTransport({
            command: entry.command[0],
            args: entry.command.slice(1),
            cwd: resolve(ctx.location?.directory ?? process.cwd(), entry.cwd ?? "."),
            env: Object.fromEntries((entry.env ?? []).map((name) => [name, env(name)])),
            stderr: "ignore",
          })
    clients.add(client)
    const connection = (async () => {
      await client.connect(transport, { signal: lifetime.signal, timeout: 15000 })
      const declared = client.getServerCapabilities()?.extensions?.[extension]
      const legacy = options.allowMissingLegacyDeclaration && client.getProtocolEra() === "legacy"
      if (declared ? declared.revision !== undefined : !legacy)
        throw new Error(`${name} does not offer a supported revision of ${extension}.`)
      return client
    })()
    function forget() {
      if (pending.get(name) === connection) pending.delete(name)
      clients.delete(client)
    }
    pending.set(name, connection)
    client.onclose = forget
    connection.catch(async () => {
      forget()
      await client.close().catch(() => {})
    })
    return connection
  }
  return {
    get,
    config,
    info,
    capabilities: (name: string) => advertised(config(name)),
    signal: lifetime.signal,
    async close() {
      lifetime.abort()
      await Promise.allSettled([...clients].map((client) => client.close()))
    },
  }
}

export async function permit(ctx: Plugin.Context, call: PermissionCall, server: string, tool: string, args: unknown) {
  await ctx.permission.assert({
    sessionID: call.sessionID,
    agent: call.agent,
    action: `${server}_${tool}`.replace(/[^a-zA-Z0-9_-]/g, "_"),
    resources: ["*"],
    save: ["*"],
    metadata: { input: asJson(args) },
    ...(call.id && call.messageID ? { source: { type: "tool", messageID: call.messageID, id: call.id } } : {}),
  })
}

export async function catalog(client: Client, signal: AbortSignal) {
  return (await client.listTools(undefined, { signal })).tools
}

export function visibleTool(tool: Tool, audience: "app" | "model") {
  const ui = tool._meta?.ui
  return (
    !object(ui) || ui.visibility === undefined || (Array.isArray(ui.visibility) && ui.visibility.includes(audience))
  )
}

// Tool-result _meta is private to the MCP App. Don't put it in OpenCode history.
export function visibleResult(result: unknown) {
  if (!object(result) || !Array.isArray(result.content)) throw new Error("Invalid MCP tool result.")
  const content: string[] = []
  for (const part of result.content) {
    if (!object(part)) continue
    if (part.type === "text" && typeof part.text === "string") content.push(part.text)
    else if (part.type === "resource_link") content.push(String(part.uri))
    else if (part.type === "resource" && object(part.resource))
      content.push(String(part.resource.text ?? part.resource.uri))
    else if (part.type === "image" || part.type === "audio") content.push(`[${part.type}: ${part.mimeType}]`)
  }
  if (result.structuredContent !== undefined) content.push(JSON.stringify(result.structuredContent))
  return content.join("\n") || (result.isError ? "MCP tool failed." : "MCP tool completed.")
}

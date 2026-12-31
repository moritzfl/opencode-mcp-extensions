import { createHash } from "node:crypto"
import { resolve } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { Client, SdkErrorCode, type ClientCapabilities, type Tool } from "@modelcontextprotocol/client"
import type { Plugin } from "@opencode/plugin"
import { authExtensions, httpTransport } from "../auth/transport.ts"
import { env, type Servers } from "./config.ts"
import { asJson, object, type PermissionCall } from "./types.ts"
import { SalvagingStdioTransport } from "./stdio.ts"

export function fingerprint(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}

export class UnsupportedExtension extends Error {}

export function requireExtension(client: Client, name: string, extension: string) {
  if (client.getProtocolEra() !== "modern")
    throw new UnsupportedExtension(`${name} requires MCP 2026-07-28 for ${extension}.`)
  const declared = client.getServerCapabilities()?.extensions?.[extension]
  if (!declared || declared.revision !== undefined)
    throw new UnsupportedExtension(`${name} does not offer a supported revision of ${extension}.`)
}

/** The probe is capped at the shorter of 5s and half the startup time, so a silent server fails fast. */
export function versionNegotiation(startup: number) {
  return { mode: "auto" as const, probe: { timeoutMs: Math.min(5000, Math.max(1, Math.floor(startup / 2))) } }
}

export function httpStatus(error: unknown): number | undefined {
  if (!object(error)) return undefined
  if (typeof error.status === "number") return error.status
  if (object(error.data) && typeof error.data.status === "number") return error.data.status
  return undefined
}

function codeOf(error: unknown): string | undefined {
  return object(error) && typeof error.code === "string" ? error.code : undefined
}

// Fetch reports network failures as a TypeError carrying a system error code: Bun sets it on the TypeError
// itself, Node's undici on its cause ("fetch failed" with cause ENOTFOUND, UND_ERR_CONNECT_TIMEOUT, ...).
function networkCode(error: TypeError) {
  const source = "code" in error ? error : error.cause
  return source instanceof Object && "code" in source && typeof source.code === "string" ? source.code : undefined
}

/**
 * Temporary failures worth a fresh connection attempt: HTTP 408, 429 and 5xx (except 501, which means the
 * server will never support the request), probe timeouts, and network errors, including wrapped causes.
 */
export function transientError(error: unknown): boolean {
  const seen = new Set<object>()
  let current: unknown = error
  while (object(current) && !seen.has(current)) {
    seen.add(current)
    const status = httpStatus(current)
    if (status !== undefined) return status === 408 || status === 429 || (status >= 500 && status !== 501)
    const code = codeOf(current)
    if (code === SdkErrorCode.RequestTimeout) return true
    if (current.name === "TimeoutError") return true
    if (current instanceof TypeError || current.name === "TypeError")
      if (code !== undefined || networkCode(current as unknown as TypeError) !== undefined) return true
    // A failed probe wraps the error it hit; judge the cause it carried.
    if (current.cause !== undefined) {
      current = current.cause
      continue
    }
    break
  }
  return false
}

function eraFailure(error: unknown) {
  const code = codeOf(error)
  return code === SdkErrorCode.EraNegotiationFailed || code === SdkErrorCode.ConnectionClosed
}

const retryDelays = [250, 1000]

/** Two more attempts, 250ms and 1s later, while the failure is transient and the signal has not aborted. */
export async function retryTransient<T>(attempt: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let count = 0; ; count++) {
    try {
      return await attempt()
    } catch (error) {
      if (count >= retryDelays.length || signal?.aborted || !transientError(error)) throw error
      await sleep(retryDelays[count], undefined, { signal })
    }
  }
}

export function upstreams(
  ctx: { app: { name: string; version: string }; location?: { directory: string } },
  definitions: Servers,
  extension: string,
  options: { capabilities?: ClientCapabilities; serverPrefix?: string } = {},
) {
  const pending = new Map<string, Promise<Client>>()
  const clients = new Set<Client>()
  const lifetime = new AbortController()
  const info = { name: ctx.app.name, version: ctx.app.version }
  function advertised(entry: Servers[string]): ClientCapabilities {
    return {
      ...options.capabilities,
      extensions: {
        [extension]: {},
        ...("auth" in entry && entry.auth ? { [authExtensions[entry.auth.type]]: {} } : {}),
      },
    }
  }
  function config(name: string) {
    if (!Object.hasOwn(definitions, name)) throw new Error(`Unknown configured MCP server: ${name}`)
    return definitions[name]
  }
  const target = (name: string) => `${options.serverPrefix ?? ""}${name}`
  function connect(name: string, signal: AbortSignal, legacy = false) {
    const entry = config(name)
    const client = new Client(info, {
      versionNegotiation: legacy ? { mode: "legacy" as const } : versionNegotiation(15000),
      capabilities: advertised(entry),
    })
    const transport =
      "url" in entry
        ? httpTransport(entry, { server: target(name), signal })
        : new SalvagingStdioTransport(name, {
            command: entry.command[0],
            args: entry.command.slice(1),
            cwd: resolve(ctx.location?.directory ?? process.cwd(), entry.cwd ?? "."),
            env: Object.fromEntries((entry.env ?? []).map((name) => [name, env(name)])),
          })
    const connection = (async () => {
      await client.connect(transport, { signal, timeout: 15000 })
      requireExtension(client, name, extension)
      return client
    })()
    return { client, connection }
  }
  async function connectWithRetry(name: string, signal: AbortSignal): Promise<Client> {
    let legacy = false
    let retries = 0
    for (;;) {
      const { client, connection } = connect(name, signal, legacy)
      clients.add(client)
      try {
        return await connection
      } catch (error) {
        clients.delete(client)
        await client.close().catch(() => {})
        // A local server that exits on the probe gets one fresh process on the plain handshake,
        // so a genuine legacy server is reported by the extension check instead of the probe error.
        if (!legacy && !signal.aborted && !("url" in config(name)) && eraFailure(error)) {
          legacy = true
          continue
        }
        if (retries >= retryDelays.length || signal.aborted || !transientError(error)) throw error
        await sleep(retryDelays[retries++], undefined, { signal })
      }
    }
  }
  function get(name: string): Promise<Client> {
    const existing = pending.get(name)
    if (existing) return existing
    let connection!: Promise<Client>
    connection = connectWithRetry(name, lifetime.signal).then((client) => {
      client.onclose = () => {
        if (pending.get(name) === connection) pending.delete(name)
        clients.delete(client)
      }
      return client
    })
    pending.set(name, connection)
    connection.catch(() => {
      if (pending.get(name) === connection) pending.delete(name)
    })
    return connection
  }
  return {
    get,
    config,
    target,
    info,
    async inspect<T>(name: string, signal: AbortSignal, inspect: (client: Client) => Promise<T>) {
      const client = await connectWithRetry(name, signal)
      try {
        return await inspect(client)
      } finally {
        clients.delete(client)
        await client.close().catch(() => {})
      }
    },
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
  const tools: Tool[] = []
  const seen = new Set<string>()
  let cursor: string | undefined
  for (let page = 0; page < 100; page++) {
    const result = await client.listTools(cursor !== undefined ? { cursor } : undefined, { signal })
    tools.push(...result.tools)
    cursor = result.nextCursor
    if (cursor === undefined) return tools
    if (seen.has(cursor)) throw new Error("The MCP tool catalog repeated a cursor.")
    seen.add(cursor)
  }
  throw new Error("Oversized MCP tool catalog.")
}

export function visibleToModel(tool: Tool) {
  const ui = tool._meta?.ui
  return !object(ui) || ui.visibility === undefined || (Array.isArray(ui.visibility) && ui.visibility.includes("model"))
}

// Keep private tool-result _meta out of OpenCode history.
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

export function visibleError(result: unknown) {
  const text = visibleResult(result)
  return text === "MCP tool failed." ? text : `MCP tool failed.\n${text}`
}

import { StdioServerTransport } from "@modelcontextprotocol/server/stdio"
import {
  CLIENT_CAPABILITIES_META_KEY as capabilitiesKey,
  PROTOCOL_VERSION_META_KEY as versionKey,
} from "@modelcontextprotocol/client"
import { Schema as S } from "effect"
import { remote, strict, env } from "../shared/config.ts"
import { httpStatus, retryTransient } from "../shared/client.ts"
import { message, object } from "../shared/types.ts"
import { authExtensions, httpTransport } from "./transport.ts"
import { argumentHeaders, headerValue } from "../shared/headers.ts"
import { SsoSignInRequired } from "./sso.ts"

const config = S.decodeUnknownSync(remote, strict)(JSON.parse(env("OPENCODE_MCP_AUTH_CONFIG")))
if (!config.auth) throw new Error("Missing proxy authorization configuration.")
const upstream = httpTransport(config, { server: process.env.OPENCODE_MCP_AUTH_SERVER })
const downstream = new StdioServerTransport()
const extension = authExtensions[config.auth.type]
const pending = new Map<string | number, { method: string; controller: AbortController }>()
const tools = new Map<string, unknown>()
const events = new Map<string, unknown>()

function advertise(value: unknown) {
  const caps = object(value) ? value : {}
  return { ...caps, extensions: { ...(object(caps.extensions) ? caps.extensions : {}), [extension]: {} } }
}

function replyError(error: unknown) {
  if (error instanceof SsoSignInRequired) return { code: -32603, message: error.message }
  const status = httpStatus(error)
  const numeric =
    object(error) && typeof error.code === "number" && Number.isInteger(error.code) ? error.code : undefined
  const data: Record<string, unknown> = {}
  if (object(error) && object(error.data)) Object.assign(data, error.data)
  if (status !== undefined) data.status = status
  if (object(error) && typeof error.code === "string" && data.code === undefined) data.code = error.code
  const text = message(error)
  return {
    code: numeric ?? -32603,
    message: text
      ? status !== undefined && !text.includes(String(status))
        ? `${text} (HTTP ${status})`
        : text
      : "Upstream MCP request failed. Check endpoint, issuer and credential configuration.",
    ...(Object.keys(data).length ? { data } : {}),
  }
}

// The host skips malformed list entries itself, so cache only entries it would keep and
// forward every list unchanged for the host to filter.
function cacheSchemas(target: Map<string, unknown>, entries: unknown[]) {
  for (const entry of entries)
    if (object(entry) && typeof entry.name === "string" && entry.name && object(entry.inputSchema))
      target.set(entry.name, entry.inputSchema)
}

// Pass both directions through intact. OpenCode owns request IDs, permissions and version negotiation.
downstream.onmessage = async (message) => {
  const request = "method" in message && "id" in message
  const method = "method" in message ? message.method : ""
  const params = "params" in message ? message.params : undefined
  if (method === "initialize" && params) params.capabilities = advertise(params.capabilities)
  const meta = params?._meta
  if (meta?.[versionKey]) meta[capabilitiesKey] = advertise(meta[capabilitiesKey])
  if (
    method === "notifications/cancelled" &&
    meta?.[versionKey] &&
    (typeof params?.requestId === "number" || typeof params?.requestId === "string")
  ) {
    const entry = pending.get(params.requestId)
    if (entry) {
      entry.controller.abort()
      pending.delete(params.requestId)
      return
    }
  }
  const controller = new AbortController()
  if (request) pending.set(message.id, { method, controller })
  try {
    const headers: Record<string, string> = {}
    if (meta?.[versionKey] && typeof params?.name === "string") {
      const isEvent = method.startsWith("events/")
      const schema = (isEvent ? events : tools).get(params.name)
      if (schema && (isEvent || method === "tools/call"))
        Object.assign(headers, argumentHeaders(schema, params.arguments ?? {}))
      if (isEvent) headers["Mcp-Name"] = headerValue(params.name)
    }
    const send = () => upstream.send(message, { requestSignal: controller.signal, headers })
    // The host retries temporary version-check failures on direct connections; do the same here before
    // replying, so a transient upstream answer is not mistaken for an old-style server.
    if (method === "server/discover" && request) await retryTransient(send, controller.signal)
    else await send()
  } catch (error) {
    if (request && pending.delete(message.id)) {
      await downstream.send({
        jsonrpc: "2.0",
        id: message.id,
        error: replyError(error),
      })
    }
  }
}
upstream.onmessage = async (message) => {
  if (!("method" in message) && message.id != null) {
    const entry = pending.get(message.id)
    const result = "result" in message ? message.result : undefined
    if (entry?.method === "initialize" && typeof result?.protocolVersion === "string")
      upstream.setProtocolVersion(result.protocolVersion)
    if (entry?.method === "tools/list" && Array.isArray(result?.tools)) cacheSchemas(tools, result.tools)
    if (entry?.method === "events/list" && Array.isArray(result?.events)) cacheSchemas(events, result.events)
    pending.delete(message.id)
  }
  await downstream.send(message)
}
downstream.onclose = async () => {
  for (const { controller } of pending.values()) controller.abort()
  await upstream.close()
}
await upstream.start()
await downstream.start()

import { StdioServerTransport } from "@modelcontextprotocol/server/stdio"
import {
  CLIENT_CAPABILITIES_META_KEY as capabilitiesKey,
  PROTOCOL_VERSION_META_KEY as versionKey,
} from "@modelcontextprotocol/client"
import { Schema as S } from "effect"
import { remote, strict, env } from "../shared/config.ts"
import { object } from "../shared/types.ts"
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
    await upstream.send(message, { requestSignal: controller.signal, headers })
  } catch (error) {
    if (request && pending.delete(message.id)) {
      await downstream.send({
        jsonrpc: "2.0",
        id: message.id,
        error: {
          code: -32603,
          message:
            error instanceof SsoSignInRequired
              ? error.message
              : "Upstream MCP request failed. Check endpoint, issuer and credential configuration.",
        },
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
    if (entry?.method === "tools/list" && Array.isArray(result?.tools))
      for (const tool of result.tools) tools.set(tool.name, tool.inputSchema)
    if (entry?.method === "events/list" && Array.isArray(result?.events))
      for (const event of result.events) events.set(event.name, event.inputSchema)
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

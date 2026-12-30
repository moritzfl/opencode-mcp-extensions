import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { fromJsonSchema, SERVER_INFO_META_KEY, SUBSCRIPTION_ID_META_KEY } from "@modelcontextprotocol/client"
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio"
import { Schema as S } from "effect"
import { upstreams } from "../shared/client.ts"
import { env, strict } from "../shared/config.ts"
import { object, message } from "../shared/types.ts"
import { version as packageVersion } from "../shared/version.ts"
import { argumentHeaders, headerValue } from "../shared/headers.ts"
import { followWebhook, receiver } from "./webhook.ts"
import {
  relayConfig,
  occurrence,
  pollResult,
  nextPollDelayMs,
  eventType,
  listEventTypes,
  subscribeParams,
  type EventRequest,
  type EventStream,
} from "./protocol.ts"

const version = "2026-07-28"
const extension = "io.modelcontextprotocol/events"
const config = S.decodeUnknownSync(relayConfig, strict)(JSON.parse(env("OPENCODE_MCP_EVENTS_CONFIG")))
const info = { name: "opencode-mcp-events", version: packageVersion }
const name = process.env.OPENCODE_MCP_EVENTS_SERVER ?? "remote"
const pool = upstreams({ app: info }, { [name]: config.upstream }, extension)
const downstream = new StdioServerTransport()
const running = new Map<number | string, AbortController>()
const statusFile = process.env.OPENCODE_MCP_EVENTS_STATUS
let statusWrite = Promise.resolve()

function updateStatus(patch: Record<string, unknown>) {
  if (!statusFile) return
  statusWrite = statusWrite
    .then(async () => {
      let current: Record<string, unknown> = {}
      try {
        current = JSON.parse(await readFile(statusFile, "utf8")) as Record<string, unknown>
      } catch {}
      const value = { ...current, ...patch, updatedAt: new Date().toISOString() }
      await mkdir(dirname(statusFile), { recursive: true, mode: 0o700 })
      const temporary = `${statusFile}.${process.pid}.tmp`
      await writeFile(temporary, JSON.stringify(value), { mode: 0o600 })
      await rename(temporary, statusFile)
    })
    .catch(() => {})
}

void updateStatus({
  startedAt: new Date().toISOString(),
  upstream: config.upstream.url,
  ...(config.webhook
    ? { webhook: { state: "awaiting", port: config.webhook.port, publicBase: config.webhook.publicBase } }
    : {}),
})
const listener =
  config.webhook &&
  (await receiver(config.webhook, {
    onVerification: () =>
      updateStatus({
        webhook: { state: "verified", verifiedAt: new Date().toISOString(), port: config.webhook!.port },
      }),
  }))
const availableMode = (type: typeof eventType.Type) => {
  if (listener && type.delivery.includes("webhook") && (config.prefer === "webhook" || !type.delivery.includes("poll")))
    return "webhook"
  if (type.delivery.includes("poll")) return "poll"
}

async function list(signal: AbortSignal) {
  const client = await pool.get(name)
  return (await listEventTypes(client, signal)).filter((type) => {
    if (!availableMode(type)) return false
    try {
      argumentHeaders(type.inputSchema, {})
      return true
    } catch {
      return false
    }
  })
}

async function follow(id: string | number, params: typeof subscribeParams.Type, abort: AbortController) {
  const signal = abort.signal
  const type = (await list(signal)).find((type) => type.name === params.name)
  if (!type) throw Object.assign(new Error("Event not available through this relay."), { code: -32023 })
  const args = params.arguments ?? {}
  const validate = (schema: Record<string, unknown>) => fromJsonSchema(schema)["~standard"].validate
  if ((await validate(type.inputSchema)(args)).issues)
    throw Object.assign(new Error("Invalid subscription arguments."), { code: -32602 })
  const payload = validate(type.payloadSchema)
  const headers = { "Mcp-Name": headerValue(type.name), ...argumentHeaders(type.inputSchema, args) }
  const heartbeatMs = Math.max(1000, Math.min(60000, params.heartbeatMs ?? 15000))
  const notify = (method: string, fields: Record<string, unknown>) =>
    downstream.send({
      jsonrpc: "2.0",
      method: `notifications/events/${method}`,
      params: { ...fields, _meta: { [SUBSCRIPTION_ID_META_KEY]: id } },
    })
  let position = params.cursor
  let active = false
  const stream: EventStream = {
    signal,
    notify,
    stop: () => abort.abort(),
    maxAgeMs: params.maxAgeMs,
    get cursor() {
      return position
    },
    async active(value, truncated) {
      await notify("active", { cursor: value, truncated, heartbeatMs })
      position = value
      active = true
    },
    async event(data, value) {
      const event = S.decodeUnknownSync(occurrence)(data)
      if (event.name !== type.name || (await payload(event.data)).issues) return
      await notify("event", { ...event, cursor: value })
      position = value
      void updateStatus({ lastEventAt: new Date().toISOString(), lastEventName: event.name })
    },
  }
  const client = await pool.get(name)
  const request: EventRequest = (method, fields, schema, signal) =>
    client.request({ method, params: { name: type.name, arguments: args, ...fields } }, schema, { signal, headers })
  const heartbeat = setInterval(() => {
    if (active && !signal.aborted) void notify("heartbeat", { cursor: position }).catch(() => abort.abort())
  }, heartbeatMs)
  try {
    if (listener && availableMode(type) === "webhook") return await followWebhook(listener, request, stream)
    let initial = true
    while (!signal.aborted) {
      const requestCursor = position
      const batch = await request(
        "events/poll",
        {
          cursor: requestCursor,
          // Limit replay age only when resuming. Later polls carry no limit, so a long wait cannot move the window past the cursor.
          ...(initial && typeof params.cursor === "string" ? { maxAgeMs: params.maxAgeMs } : {}),
          maxEvents: 100,
        },
        pollResult,
        signal,
      )
      initial = false
      // The batch cursor commits *all* events. Using it on the first event
      // would skip the remainder if OpenCode disconnected mid-batch.
      if (!active || batch.truncated)
        await stream.active(batch.events.length ? position : batch.cursor, batch.truncated)
      for (const [index, event] of batch.events.entries())
        await stream.event(event, index === batch.events.length - 1 ? batch.cursor : position)
      void updateStatus({ lastPollAt: new Date().toISOString() })
      if (position !== batch.cursor) {
        await notify("heartbeat", { cursor: batch.cursor })
        position = batch.cursor
      }
      const progress = batch.events.length > 0 || batch.cursor !== requestCursor
      if (!batch.hasMore || !progress) await sleep(nextPollDelayMs(batch.nextPollMs), undefined, { signal })
    }
  } finally {
    clearInterval(heartbeat)
  }
}

downstream.onmessage = async (frame) => {
  if (!("method" in frame)) return
  const { method, params = {} } = frame
  if (
    method === "notifications/cancelled" &&
    (typeof params.requestId === "string" || typeof params.requestId === "number")
  ) {
    running.get(params.requestId)?.abort()
    return
  }
  if (!("id" in frame)) return
  const id = frame.id
  const respond = (result: Record<string, unknown>) =>
    downstream.send({ jsonrpc: "2.0", id, result: { resultType: "complete", ...result } })
  const reject = async (code: number, message: string, data?: unknown) => {
    if (pool.signal.aborted) return
    await downstream.send({ jsonrpc: "2.0", id, error: { code, message, data } }).catch(() => {})
  }
  try {
    if (method === "server/discover")
      return await respond({
        supportedVersions: [version],
        capabilities: { extensions: { [extension]: {} } },
        _meta: { [SERVER_INFO_META_KEY]: info },
        ttlMs: 600000,
        cacheScope: "private",
      })
    if (method === "ping") return await respond({})
    if (method === "events/list")
      return await respond({
        events: (await list(pool.signal)).map((t) => ({ ...t, delivery: ["push"] })),
        ttlMs: 30000,
        cacheScope: "private",
      })
    if (method !== "events/stream") return await reject(-32601, "Method not found.")
    const abort = new AbortController()
    running.set(id, abort)
    try {
      await follow(id, S.decodeUnknownSync(subscribeParams)(params), abort)
    } catch (error) {
      if (!abort.signal.aborted) throw error
    } finally {
      running.delete(id)
    }
    await respond({ _meta: { [SUBSCRIPTION_ID_META_KEY]: id } })
  } catch (error) {
    void updateStatus({ error: message(error) })
    // SDK transport errors have string codes; their data describes the HTTP exchange, not a JSON-RPC error.
    if (object(error) && typeof error.code === "number" && Number.isInteger(error.code))
      await reject(error.code, message(error), error.data)
    else await reject(-32603, message(error))
  }
}
downstream.onclose = async () => {
  for (const abort of running.values()) abort.abort()
  await listener?.close()
  await pool.close()
  await statusWrite
}
await downstream.start()

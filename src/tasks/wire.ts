import { randomUUID } from "node:crypto"
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
  type Client,
  type ClientCapabilities,
  type Implementation,
  type RequestParams,
} from "@modelcontextprotocol/client"

// The base SDK rejects resultType:"task" before a custom response schema runs.
// Use its transport (including auth and SSE) and a disjoint string ID space for
// task requests. Discovery, catalogs and unrelated frames keep their SDK path.
export function taskWire(client: Client, info: Implementation, capabilities: ClientCapabilities) {
  const transport = client.transport!
  const pending = new Map<string, PromiseWithResolvers<unknown>>()
  const otherMessage = transport.onmessage
  const otherClose = transport.onclose
  transport.onmessage = (message, extra) => {
    const exchange = !("method" in message) && typeof message.id === "string" ? pending.get(message.id) : undefined
    if (!exchange || "method" in message) return otherMessage?.(message, extra)
    if ("error" in message)
      exchange.reject(Object.assign(new Error(message.error.message), { code: message.error.code }))
    else exchange.resolve(message.result)
  }
  transport.onclose = () => {
    for (const exchange of pending.values()) exchange.reject(new Error("Task connection closed."))
    otherClose?.()
  }
  const envelope = {
    [PROTOCOL_VERSION_META_KEY]: client.getNegotiatedProtocolVersion(),
    [CLIENT_INFO_META_KEY]: info,
    [CLIENT_CAPABILITIES_META_KEY]: capabilities,
  }
  return async <T>(
    method: string,
    params: RequestParams & Record<string, unknown>,
    schema: { parse(input: unknown): T },
    { signal, headers }: { signal?: AbortSignal; headers?: Record<string, string> } = {},
  ) => {
    const id = `task-${randomUUID()}`
    const abort = AbortSignal.any([AbortSignal.timeout(60000), ...(signal ? [signal] : [])])
    abort.throwIfAborted()
    const exchange = Promise.withResolvers<unknown>()
    pending.set(id, exchange)
    const cancel = () => {
      exchange.reject(abort.reason)
      if (!transport.hasPerRequestStream)
        void transport
          .send({
            jsonrpc: "2.0",
            method: "notifications/cancelled",
            params: { requestId: id, _meta: envelope },
          })
          .catch(() => {})
    }
    abort.addEventListener("abort", cancel, { once: true })
    try {
      const request = {
        jsonrpc: "2.0" as const,
        id,
        method,
        params: { ...params, _meta: { ...params._meta, ...envelope } },
      }
      void transport.send(request, { headers, requestSignal: abort }).catch(exchange.reject)
      return schema.parse(await exchange.promise)
    } finally {
      pending.delete(id)
      abort.removeEventListener("abort", cancel)
    }
  }
}

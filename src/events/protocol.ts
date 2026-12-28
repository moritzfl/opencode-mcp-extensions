import { Effect, Schema as S } from "effect"
import type { Client, StandardSchemaV1 } from "@modelcontextprotocol/client"
import { address, remote, text } from "../shared/config.ts"

const webhook = S.Struct({
  publicBase: address.check(
    S.makeFilter((s) => (s.startsWith("https://") && !new URL(s).search) || "Expected public HTTPS callback base."),
  ),
  port: S.Int.check(S.isBetween({ minimum: 1, maximum: 65535 })),
})
export const relayConfig = S.Struct({
  upstream: remote,
  webhook: S.optionalKey(webhook),
  prefer: S.optionalKey(S.Literals(["poll", "webhook"])),
})
// The Events specification treats an absent replay cursor as an explicit null.
export const cursor = S.NullOr(S.String).pipe(S.withDecodingDefault(Effect.succeed(null)))
export const timestamp = text.check(
  S.makeFilter((s) => Number.isFinite(Date.parse(s)) && /(?:Z|[+-]\d{2}:\d{2})$/.test(s)),
)
export const occurrence = S.Struct({ eventId: text, name: text, timestamp, data: S.Json })
export const eventType = S.Struct({
  name: text,
  title: S.optionalKey(S.String),
  description: S.optionalKey(S.String),
  delivery: S.Array(S.String),
  inputSchema: S.JsonObject,
  payloadSchema: S.JsonObject,
})
export const eventList = S.toStandardSchemaV1(
  S.Struct({ events: S.Array(eventType), nextCursor: S.optionalKey(S.String) }),
)

export async function listEventTypes(client: Client, signal: AbortSignal) {
  const types: (typeof eventType.Type)[] = []
  const seen = new Set<string>()
  let next: string | undefined
  for (let page = 0; page < 100; page++) {
    const result = await client.request(
      { method: "events/list", params: next !== undefined ? { cursor: next } : {} },
      eventList,
      {
        signal,
      },
    )
    types.push(...result.events)
    next = result.nextCursor
    if (next === undefined) return types
    if (seen.has(next)) throw new Error("Events catalog returned a repeated cursor.")
    seen.add(next)
  }
  throw new Error("Oversized Events catalog.")
}

export const pollResult = S.toStandardSchemaV1(
  S.Struct({
    events: S.Array(occurrence),
    cursor,
    truncated: S.Boolean,
    hasMore: S.Boolean,
    nextPollMs: S.Int.check(S.isGreaterThanOrEqualTo(0)),
  }),
)
export const nextPollDelayMs = (requested: number) => Math.min(2_147_483_647, Math.max(3_000, requested))
export const subscribeParams = S.Struct({
  name: text,
  arguments: S.optionalKey(S.JsonObject),
  cursor,
  maxAgeMs: S.optionalKey(S.Int),
  heartbeatMs: S.optionalKey(S.Int),
})
export type EventRequest = <T>(
  method: string,
  fields: Record<string, unknown>,
  schema: StandardSchemaV1<unknown, T>,
  signal: AbortSignal,
) => Promise<T>
export interface EventStream {
  readonly cursor: string | null
  readonly signal: AbortSignal
  readonly maxAgeMs?: number
  stop(): void
  notify(method: string, fields: Record<string, unknown>): Promise<void>
  event(data: unknown, cursor: string | null): Promise<void>
  active(cursor: string | null, truncated: boolean): Promise<void>
}

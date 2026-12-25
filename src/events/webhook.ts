import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto"
import { createServer, type IncomingHttpHeaders } from "node:http"
import type { AddressInfo } from "node:net"
import { once } from "node:events"
import { setTimeout as sleep } from "node:timers/promises"
import { Schema as S } from "effect"
import { object } from "../shared/types.ts"
import { text } from "../shared/config.ts"
import { cursor, timestamp, type EventRequest, type EventStream } from "./protocol.ts"

export function validDelivery(headers: IncomingHttpHeaders, body: Buffer, secret: Buffer, now = Date.now()) {
  const id = headers["webhook-id"]
  const stamp = headers["webhook-timestamp"]
  if (
    typeof id !== "string" ||
    !/^[A-Za-z0-9_-]+$/.test(id) ||
    typeof stamp !== "string" ||
    !/^\d+$/.test(stamp) ||
    Math.abs(now / 1000 - Number(stamp)) > 300 ||
    !headers["x-mcp-subscription-id"]
  )
    return false
  const digest = createHmac("sha256", secret).update(`${id}.${stamp}.`).update(body).digest()
  return String(headers["webhook-signature"] ?? "")
    .split(" ")
    .some((item) => {
      if (!/^v1,[A-Za-z0-9+/]{43}=$/.test(item)) return false
      return timingSafeEqual(digest, Buffer.from(item.slice(3), "base64"))
    })
}

type Deliver = (data: Record<string, unknown>) => void | Promise<void>
type ReplayEntry = { expiresAt: number; pending?: Promise<void> }
type ReplayCache = Map<string, ReplayEntry>
type Route = { id?: string; secret: Buffer; deliver: Deliver }

const replayWindowMs = 300_000
const maxReplayEntries = 1000

async function deliverOnce(
  cache: ReplayCache,
  id: string,
  expiresAt: number,
  now: number,
  deliver: () => void | Promise<void>,
): Promise<boolean> {
  for (const [key, entry] of cache) {
    if (!entry.pending && entry.expiresAt < now) cache.delete(key)
  }
  const existing = cache.get(id)
  if (existing) {
    existing.expiresAt = Math.max(existing.expiresAt, expiresAt)
    if (!existing.pending) return true
    try {
      await existing.pending
      return true
    } catch (error) {
      if (cache.get(id) === existing) cache.delete(id)
      throw error
    }
  }
  if (cache.size >= maxReplayEntries) return false
  const entry: ReplayEntry = { expiresAt }
  cache.set(id, entry)
  // Defer invocation until the pending entry is visible to concurrent requests.
  const pending = Promise.resolve().then(deliver)
  entry.pending = pending
  try {
    await pending
    entry.pending = undefined
    return true
  } catch (error) {
    if (cache.get(id) === entry) cache.delete(id)
    throw error
  }
}

export async function receiver(
  config: { publicBase: string; port: number },
  hooks: {
    onVerification?: () => void | Promise<void>
    // Enabled by default; opt out to preserve legacy replay behavior.
    deduplicate?: boolean
  } = {},
) {
  const routes = new Map<string, Route>()
  const replayCaches = new WeakMap<Route, ReplayCache>()
  const server = createServer({ requestTimeout: 15000 }, async (req, res) => {
    const route = routes.get(req.url ?? "")
    if (!route || req.method !== "POST") {
      res.writeHead(404).end()
      return
    }
    try {
      const chunks = []
      let bytes = 0
      for await (const chunk of req) {
        bytes += chunk.length
        if (bytes > 1024 * 1024) {
          res.writeHead(413).end()
          return
        }
        chunks.push(chunk)
      }
      const body = Buffer.concat(chunks)
      const now = Date.now()
      const deliveryId = req.headers["webhook-id"]
      const deliveryStamp = req.headers["webhook-timestamp"]
      if (
        typeof deliveryId !== "string" ||
        typeof deliveryStamp !== "string" ||
        !validDelivery(req.headers, body, route.secret, now)
      ) {
        res.writeHead(401).end()
        return
      }
      const id = req.headers["x-mcp-subscription-id"]
      if (route.id && route.id !== id) {
        res.writeHead(403).end()
        return
      }
      const data: unknown = JSON.parse(body.toString("utf8"))
      if (!object(data)) {
        res.writeHead(400).end()
        return
      }
      if (data.type === "verification") {
        const challenge = S.decodeUnknownSync(text.check(S.isMaxLength(4096)))(data.challenge)
        await hooks.onVerification?.()
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ challenge }))
        return
      }
      // A legitimate delivery can race the subscribe response. Ask for a retry.
      if (!route.id) {
        res.writeHead(503).end()
        return
      }
      const replayCache = replayCaches.get(route)
      if (replayCache) {
        const delivered = await deliverOnce(
          replayCache,
          deliveryId,
          // Cover five minutes from receipt and the full signature window, including future timestamps.
          Math.max(now, Number(deliveryStamp) * 1000) + replayWindowMs,
          now,
          () => route.deliver(data),
        )
        if (!delivered) {
          res.writeHead(503).end()
          return
        }
      } else {
        await route.deliver(data)
      }
      res.writeHead(204).end()
    } catch {
      if (!res.headersSent) res.writeHead(400).end()
    }
  })
  const listening = once(server, "listening")
  server.listen(config.port, "127.0.0.1")
  await listening
  return {
    port: (server.address() as AddressInfo).port,
    register(deliver: Deliver) {
      const url = new URL(config.publicBase.replace(/\/?$/, "/") + randomUUID())
      const route: Route = { secret: randomBytes(32), deliver }
      if (hooks.deduplicate !== false) replayCaches.set(route, new Map())
      routes.set(url.pathname, route)
      return { url: url.href, route, close: () => routes.delete(url.pathname) }
    },
    async close() {
      routes.clear()
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

export async function followWebhook(
  listener: Awaited<ReturnType<typeof receiver>>,
  request: EventRequest,
  stream: EventStream,
) {
  const grantSchema = S.toStandardSchemaV1(
    S.Struct({ id: text, cursor, truncated: S.Boolean, refreshBefore: timestamp }),
  )
  let termination: Promise<void> | undefined
  const registration = listener.register(async (data) => {
    if (termination) {
      await termination
      return
    }
    if (data.type === "terminated") {
      const { data: details, ...summary } = S.decodeUnknownSync(
        S.Struct({ code: S.Int, message: S.String, data: S.optionalKey(S.Unknown) }),
      )(data.error)
      // OpenCode discards the whole notification if the error data is not an object.
      const error = object(details) ? { ...summary, data: details } : summary
      const { promise, resolve, reject } = Promise.withResolvers<void>()
      termination = promise
      void (async () => {
        try {
          await stream.notify("terminated", { error })
          stream.stop()
          resolve()
        } catch (error) {
          reject(error)
        }
      })()
      try {
        await promise
      } catch (error) {
        if (termination === promise) termination = undefined
        throw error
      }
      return
    }
    if (data.type === "gap") return stream.active(S.decodeUnknownSync(cursor)(data.cursor), true)
    await stream.event(data, S.decodeUnknownSync(cursor)(data.cursor))
  })
  // A lost response does not prove that the upstream subscribe failed.
  let subscribeAttempted = false
  try {
    do {
      const before = stream.cursor
      subscribeAttempted = true
      const grant = await request(
        "events/subscribe",
        {
          cursor: before,
          ttlMs: 3600000,
          maxAgeMs: stream.maxAgeMs,
          delivery: {
            mode: "webhook",
            url: registration.url,
            secret: `whsec_${registration.route.secret.toString("base64")}`,
          },
        },
        grantSchema,
        stream.signal,
      )
      registration.route.id = grant.id
      // A callback delivered during renewal owns the newer cursor.
      await stream.active(stream.cursor === before ? grant.cursor : stream.cursor, grant.truncated)
      const remaining = Date.parse(grant.refreshBefore) - Date.now()
      if (remaining < 1000) throw new Error("Invalid webhook renewal deadline.")
      await sleep(Math.min(2147483647, remaining * 0.75), undefined, { signal: stream.signal })
    } while (!stream.signal.aborted)
  } finally {
    registration.close()
    if (subscribeAttempted)
      await request(
        "events/unsubscribe",
        { delivery: { url: registration.url } },
        S.toStandardSchemaV1(S.Struct({})),
        AbortSignal.timeout(3000),
      ).catch(() => {})
  }
}

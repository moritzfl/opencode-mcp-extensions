import assert from "node:assert/strict"
import { test } from "node:test"
import { createHmac, randomBytes, randomUUID } from "node:crypto"
import { readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer, type AddressInfo } from "node:net"
import { once } from "node:events"
import { fromJsonSchema, SUBSCRIPTION_ID_META_KEY, type Client } from "@modelcontextprotocol/client"
import { receiver } from "../src/events/webhook.ts"
import { eventList, pollResult } from "../src/events/protocol.ts"
import { discovery, distFile, http, mcp, prefix, stdio, until, context } from "./helpers.ts"

const capabilities = { extensions: { [prefix + "events"]: {} } }
function subscribe(client: Client, name: string) {
  const active: Record<string, unknown>[] = [],
    events: Record<string, unknown>[] = []
  const schema = fromJsonSchema<Record<string, unknown>>({ type: "object" })
  client.setNotificationHandler("notifications/events/active", { params: schema }, (d) => {
    active.push(d)
  })
  client.setNotificationHandler("notifications/events/event", { params: schema }, (d) => {
    events.push(d)
  })
  const stream = client.request({ method: "events/stream", params: { name, arguments: {} } }, schema)
  return {
    active,
    events,
    stop: async () => {
      // Cancel on the wire so the SDK still receives the relay's final response.
      const requestId = (active[0]._meta as Record<string, unknown>)[SUBSCRIPTION_ID_META_KEY]
      assert.ok(typeof requestId === "number" || typeof requestId === "string")
      await client.notification({ method: "notifications/cancelled", params: { requestId } })
      assert.deepEqual((await stream)._meta, { [SUBSCRIPTION_ID_META_KEY]: requestId })
    },
  }
}
function signed(data: unknown, secret: Buffer, id = "sub-1") {
  const body = JSON.stringify(data),
    stamp = String(Math.floor(Date.now() / 1000)),
    message = `msg_${randomBytes(12).toString("hex")}`
  const digest = createHmac("sha256", secret).update(`${message}.${stamp}.${body}`).digest("base64")
  return {
    method: "POST",
    body,
    headers: {
      "webhook-id": message,
      "webhook-timestamp": stamp,
      "webhook-signature": `v1,${digest}`,
      "x-mcp-subscription-id": id,
    },
  }
}

test("status probe lists upstream event types", async (t) => {
  const url = await http(t, (req, res) =>
    mcp(req, res, (method, params) => {
      if (method === "server/discover") return discovery(capabilities.extensions)
      if (method === "events/list")
        return {
          events: [
            {
              name: params.cursor ? "alert" : "build",
              delivery: [params.cursor ? "webhook" : "poll"],
              inputSchema: { type: "object" },
              payloadSchema: { type: "object" },
            },
          ],
          ...(params.cursor ? {} : { nextCursor: "second" }),
        }
    }),
  )
  const ctx = context({ events: { servers: { events: { upstream: { url } } } } })
  t.after(await ctx.load())
  const status = JSON.parse(await ctx.run("mcp_extensions_status", { probe: true })) as {
    checks: { extension: string; stage: string; status: string; message: string }[]
  }
  const check = status.checks.find((item) => item.extension === "mcp-events" && item.stage === "events")
  assert.equal(check?.status, "ok")
  assert.match(check?.message ?? "", /2 event types \(poll, webhook\)/)
})

test("poll results treat an omitted replay cursor as null", async () => {
  const batch = { events: [], truncated: false, hasMore: false, nextPollMs: 1000 }
  const validate = pollResult["~standard"].validate
  for (const result of [batch, { ...batch, cursor: null }]) {
    assert.deepEqual(await validate(result), { value: { ...batch, cursor: null } })
  }
  assert.ok((await validate({ ...batch, cursor: 0 })).issues)
})

test("poll relay advances the cursor only after the last event of a batch", async (t) => {
  const positions: (string | null)[] = []
  const statusFile = join(tmpdir(), `opencode-mcp-events-status-${randomUUID()}.json`)
  t.after(() => rm(statusFile, { force: true }))
  const previousStatus = process.env.OPENCODE_MCP_EVENTS_STATUS
  process.env.OPENCODE_MCP_EVENTS_STATUS = statusFile
  t.after(() => {
    if (previousStatus === undefined) delete process.env.OPENCODE_MCP_EVENTS_STATUS
    else process.env.OPENCODE_MCP_EVENTS_STATUS = previousStatus
  })
  const url = await http(t, (req, res) =>
    mcp(req, res, (method, params) => {
      if (method === "server/discover") return discovery(capabilities.extensions)
      if (method === "events/list")
        return {
          events: [
            {
              name: "build",
              title: "Build finished",
              delivery: ["poll"],
              inputSchema: { type: "object" },
              payloadSchema: { type: "object" },
            },
          ],
        }
      if (method === "events/poll") {
        positions.push(params.cursor)
        const events =
          positions.length === 2
            ? ["1", "2"].map((id) => ({
                eventId: id,
                name: "build",
                timestamp: new Date().toISOString(),
                data: { id },
              }))
            : []
        return { events, cursor: events.length ? "two" : "start", truncated: false, hasMore: false, nextPollMs: 1000 }
      }
    }),
  )
  const client = await stdio(t, distFile("relay.js"), "OPENCODE_MCP_EVENTS_CONFIG", { upstream: { url } }, capabilities)
  const list = await client.request({ method: "events/list", params: {} }, eventList)
  assert.deepEqual(list.events[0].delivery, ["push"])
  assert.equal(list.events[0].title, "Build finished")
  const stream = subscribe(client, "build")
  await until(() => stream.events.length === 2)
  await stream.stop()
  assert.deepEqual(
    stream.events.map((e) => e.cursor),
    ["start", "two"],
  )
  assert.deepEqual(positions.slice(0, 2), [null, "start"])
  const status = await until(async () => {
    try {
      const value = JSON.parse(await readFile(statusFile, "utf8")) as {
        lastEventAt?: string
        lastEventName?: string
        lastPollAt?: string
      }
      return value.lastEventAt && value.lastPollAt ? value : undefined
    } catch {
      return undefined
    }
  })
  assert.equal(status.lastEventName, "build")
})

test("webhook receiver verifies raw deliveries and pre-registration challenges", async (t) => {
  let verifications = 0
  const listener = await receiver(
    { publicBase: "https://example.org/hooks/", port: 0 },
    {
      onVerification: () => {
        verifications += 1
      },
    },
  )
  t.after(() => listener.close())
  let deliveries = 0
  const route = listener.register(() => {
    deliveries++
  })
  const url = `http://127.0.0.1:${listener.port}${new URL(route.url).pathname}`
  const challenge = { type: "verification", challenge: "ready" }
  assert.equal((await fetch(url, signed(challenge, randomBytes(32)))).status, 401)
  assert.deepEqual(await (await fetch(url, signed(challenge, route.route.secret))).json(), { challenge: "ready" })
  route.route.id = "sub-1"
  assert.equal((await fetch(url, signed({ eventId: "1" }, route.route.secret, "sub-2"))).status, 403)
  assert.equal((await fetch(url, signed({ eventId: "1" }, route.route.secret))).status, 204)
  assert.equal(deliveries, 1)
  assert.equal(verifications, 1)
})

test("webhook-only server: signed handshake, delivery, lease renewal and unsubscribe through push relay", async (t) => {
  const reservation = createServer()
  reservation.listen(0, "127.0.0.1")
  await once(reservation, "listening")
  const port = (reservation.address() as AddressInfo).port
  await new Promise<void>((resolve) => reservation.close(() => resolve()))
  let delivery: { url: string; secret: string; mode: string } | undefined,
    renewals = 0,
    unsubscribed = false
  const forward = async (data: unknown) => {
    assert.ok(delivery)
    // Stand in for the TLS reverse proxy without exposing a public listener.
    return fetch(
      `http://127.0.0.1:${port}${new URL(delivery.url).pathname}`,
      signed(data, Buffer.from(delivery.secret.slice(6), "base64")),
    )
  }
  const url = await http(t, (req, res) =>
    mcp(req, res, async (method, params) => {
      if (method === "server/discover") return discovery(capabilities.extensions)
      if (method === "events/list")
        return {
          events: [
            {
              name: "notice",
              delivery: ["webhook"],
              inputSchema: { type: "object" },
              payloadSchema: { type: "object" },
            },
          ],
        }
      if (method === "events/unsubscribe") {
        unsubscribed = true
        return {}
      }
      if (method === "events/subscribe") {
        delivery = params.delivery
        assert.equal(delivery.mode, "webhook")
        assert.equal(new URL(delivery.url).protocol, "https:")
        assert.deepEqual(await (await forward({ type: "verification", challenge: "ready" })).json(), {
          challenge: "ready",
        })
        renewals++
        return {
          id: "sub-1",
          ...(params.cursor === null ? {} : { cursor: params.cursor }),
          truncated: false,
          refreshBefore: new Date(Date.now() + 2000).toISOString(),
        }
      }
    }),
  )
  const client = await stdio(
    t,
    distFile("relay.js"),
    "OPENCODE_MCP_EVENTS_CONFIG",
    { upstream: { url }, webhook: { publicBase: "https://fixture.example/hooks/", port } },
    capabilities,
  )
  const stream = subscribe(client, "notice")
  await until(() => stream.active.length)
  assert.equal(stream.active[0].cursor, null)
  const event = { eventId: "e", timestamp: new Date().toISOString(), name: "notice", data: { count: 1 } }
  assert.equal((await forward({ ...event, cursor: "checkpoint" })).status, 204)
  await until(() => stream.events.length === 1 && renewals >= 2)
  assert.equal(stream.events[0].cursor, "checkpoint")
  assert.equal((await forward({ type: "gap" })).status, 204)
  await until(() => stream.active.some((update) => update.truncated === true && update.cursor === null))
  assert.equal((await forward({ ...event, eventId: "e2" })).status, 204)
  await until(() => stream.events.length === 2)
  assert.equal(stream.events[1].cursor, null)
  await stream.stop()
  await until(() => unsubscribed)
})

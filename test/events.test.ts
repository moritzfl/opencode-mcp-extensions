import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { spawn } from "node:child_process"
import { createHmac, randomBytes, randomUUID } from "node:crypto"
import { readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer, type AddressInfo } from "node:net"
import { once } from "node:events"
import { createInterface } from "node:readline"
import { setTimeout as delay } from "node:timers/promises"
import { fromJsonSchema, SUBSCRIPTION_ID_META_KEY, type Client } from "@modelcontextprotocol/client"
import { followWebhook, receiver } from "../src/events/webhook.ts"
import {
  eventList,
  listEventTypes,
  nextPollDelayMs,
  pollResult,
  type EventRequest,
  type EventStream,
} from "../src/events/protocol.ts"
import { discovery, distFile, http, mcp, McpError, prefix, stdio, until, context } from "./helpers.ts"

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
function signed(data: unknown, secret: Buffer, id = "sub-1", message = `msg_${randomBytes(12).toString("hex")}`) {
  const body = JSON.stringify(data),
    stamp = String(Math.floor(Date.now() / 1000))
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

type WebhookListener = Awaited<ReturnType<typeof receiver>>
type WebhookRoute = ReturnType<WebhookListener["register"]>["route"]
function webhookFixture() {
  const routes = new Map<string, WebhookRoute>()
  const listener: WebhookListener = {
    port: 0,
    register(deliver) {
      const url = `https://example.org/hooks/${randomUUID()}`
      const pathname = new URL(url).pathname
      const route: WebhookRoute = { secret: randomBytes(32), deliver }
      routes.set(pathname, route)
      return { url, route, close: () => routes.delete(pathname) }
    },
    async close() {
      routes.clear()
    },
  }
  return { listener, routes }
}

function streamFixture(signal: AbortSignal, overrides: Partial<EventStream> = {}): EventStream {
  let position: string | null = null
  return {
    signal,
    get cursor() {
      return position
    },
    stop() {},
    async notify() {},
    async event() {},
    async active(value) {
      position = value
    },
    ...overrides,
  }
}

type RelayFrame = {
  method?: string
  params?: { cursor: string | null; eventId?: string; truncated?: boolean }
  error?: { code: number; message: string; data?: unknown }
}
async function rawRelay(t: TestContext, url: string) {
  const child = spawn(process.execPath, [distFile("relay.js")], {
    env: { ...process.env, OPENCODE_MCP_EVENTS_CONFIG: JSON.stringify({ upstream: { url } }) },
    stdio: "pipe",
  })
  let stderr = ""
  child.stderr.setEncoding("utf8")
  child.stderr.on("data", (chunk) => {
    stderr += chunk
  })
  const lines = createInterface({ input: child.stdout })
  const iterator = lines[Symbol.asyncIterator]()
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    lines.close()
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit")
      child.kill()
      await exited
    }
  }
  t.after(close)
  return {
    close,
    start(cursor: string | null, maxAgeMs?: number) {
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "events/stream",
          params: { name: "build", arguments: {}, cursor, ...(maxAgeMs === undefined ? {} : { maxAgeMs }) },
        })}\n`,
      )
    },
    async next(): Promise<RelayFrame> {
      const result = await Promise.race([
        iterator.next(),
        delay(5000, undefined, { ref: false }).then(() => {
          throw new Error(`Timed out waiting for relay output. ${stderr}`)
        }),
      ])
      if (result.done) throw new Error(`Relay exited. ${stderr}`)
      return JSON.parse(result.value) as RelayFrame
    },
  }
}

test("an events server named browse replaces the automatic browse server", async (t) => {
  const automatic = {
    type: "local",
    command: ["/usr/local/bin/browse", "mcp"],
    cwd: "/home/test",
    pool: true,
    environment: { OPENCODE_BROWSER_RUNTIME: "auto-update" },
  }
  const options = { events: { servers: { browse: { upstream: { url: "https://tools.example.com/mcp" } } } } }
  const replaced = context(options)
  replaced.servers.set("browse", automatic)
  t.after(await replaced.load())
  const entry = replaced.servers.get("browse") as { command: string[]; environment?: Record<string, string> }
  assert.match(String(entry.command[1]), /relay\.js$/)
  assert.equal(entry.environment?.OPENCODE_MCP_EVENTS_SERVER, "events/browse")

  const direct = { type: "remote", url: "https://example.com/mcp" }
  const configured = context(options)
  configured.servers.set("browse", direct)
  t.after(await configured.load())
  const status = JSON.parse(await configured.run("mcp_extensions_status", {})) as {
    failed: { extension: string; error: string }[]
  }
  assert.deepEqual(
    status.failed.map(({ extension }) => extension),
    ["events"],
  )
  assert.match(status.failed[0].error, /already in use/)
  assert.deepEqual(configured.servers.get("browse"), direct)
})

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

test("event types follow an empty page cursor", async () => {
  const cursors: (string | undefined)[] = []
  const client = {
    async request(request: { params: { cursor?: string } }) {
      cursors.push(request.params.cursor)
      const second = request.params.cursor === ""
      return {
        events: [
          {
            name: second ? "alert" : "build",
            delivery: ["poll"],
            inputSchema: { type: "object" },
            payloadSchema: { type: "object" },
          },
        ],
        ...(second ? {} : { nextCursor: "" }),
      }
    },
  } as unknown as Client
  const types = await listEventTypes(client, new AbortController().signal)
  assert.deepEqual(
    types.map((type) => type.name),
    ["build", "alert"],
  )
  assert.deepEqual(cursors, [undefined, ""])
})

test("poll results treat an omitted replay cursor as null", async () => {
  const batch = { events: [], truncated: false, hasMore: false, nextPollMs: 1000 }
  const validate = pollResult["~standard"].validate
  for (const result of [batch, { ...batch, cursor: null }]) {
    assert.deepEqual(await validate(result), { value: { ...batch, cursor: null } })
  }
  assert.ok((await validate({ ...batch, cursor: 0 })).issues)
})

test("poll delay enforces a three-second floor and timer maximum", () => {
  assert.equal(nextPollDelayMs(0), 3000)
  assert.equal(nextPollDelayMs(1000), 3000)
  assert.equal(nextPollDelayMs(60000), 60000)
  assert.equal(nextPollDelayMs(2147483648), 2147483647)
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
            { name: "empty", title: "", delivery: ["poll"], inputSchema: {}, payloadSchema: {} },
            { name: "untitled", delivery: ["poll"], inputSchema: {}, payloadSchema: {} },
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
  assert.equal(list.events[1].title, "")
  assert.equal(list.events[2].title, undefined)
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

test("poll relay skips events that do not match the subscribed type", async (t) => {
  let polls = 0
  const occurrence = (eventId: string, name: string, data: Record<string, unknown>) => ({
    eventId,
    name,
    timestamp: new Date().toISOString(),
    data,
  })
  const url = await http(t, (req, res) =>
    mcp(req, res, (method) => {
      if (method === "server/discover") return discovery(capabilities.extensions)
      if (method === "events/list")
        return {
          events: [
            {
              name: "build",
              delivery: ["poll"],
              inputSchema: { type: "object" },
              payloadSchema: {
                type: "object",
                required: ["id"],
                properties: { id: { type: "string" } },
              },
            },
          ],
        }
      if (method === "events/poll") {
        polls++
        return {
          events: [
            occurrence("wrong-name", "other", { id: "skip" }),
            occurrence("wrong-payload", "build", { id: 1 }),
            occurrence("valid", "build", { id: "ok" }),
            occurrence("invalid-last", "build", { id: false }),
          ],
          cursor: "checkpoint",
          truncated: false,
          hasMore: false,
          nextPollMs: 60000,
        }
      }
    }),
  )
  const relay = await rawRelay(t, url)
  relay.start(null)
  const delivered: RelayFrame[] = []
  let checkpoint: RelayFrame | undefined
  while (!checkpoint) {
    const frame = await relay.next()
    if (frame.method === "notifications/events/event") delivered.push(frame)
    if (frame.method === "notifications/events/heartbeat" && frame.params?.cursor === "checkpoint") checkpoint = frame
  }
  assert.deepEqual(
    delivered.map((frame) => ({ eventId: frame.params?.eventId, cursor: frame.params?.cursor })),
    [{ eventId: "valid", cursor: null }],
  )
  assert.equal(polls, 1)
})

test("poll relay immediately follows cursor progress but waits when a page makes none", async (t) => {
  const positions: (string | null)[] = []
  const url = await http(t, (req, res) =>
    mcp(req, res, (method, params) => {
      if (method === "server/discover") return discovery(capabilities.extensions)
      if (method === "events/list")
        return {
          events: [
            {
              name: "build",
              delivery: ["poll"],
              inputSchema: { type: "object" },
              payloadSchema: { type: "object" },
            },
          ],
        }
      if (method === "events/poll") {
        positions.push(params.cursor)
        return {
          events: [],
          cursor: "advanced",
          truncated: false,
          hasMore: true,
          nextPollMs: 60000,
        }
      }
    }),
  )
  const relay = await rawRelay(t, url)
  relay.start(null)
  await until(() => positions.length >= 2)
  await delay(100)
  assert.deepEqual(positions, [null, "advanced"])
})

test("poll relay limits replay age only on the initial poll resume", async (t) => {
  const polls: Record<string, unknown>[] = []
  const url = await http(t, (req, res) =>
    mcp(req, res, (method, params) => {
      if (method === "server/discover") return discovery(capabilities.extensions)
      if (method === "events/list")
        return {
          events: [
            {
              name: "build",
              delivery: ["poll"],
              inputSchema: { type: "object" },
              payloadSchema: { type: "object" },
            },
          ],
        }
      if (method === "events/poll") {
        polls.push({
          name: params.name,
          arguments: params.arguments,
          cursor: params.cursor,
          ...(params.maxAgeMs === undefined ? {} : { maxAgeMs: params.maxAgeMs }),
          maxEvents: params.maxEvents,
        })
        return polls.length === 1
          ? { events: [], cursor: "c1", truncated: false, hasMore: true, nextPollMs: 0 }
          : { events: [], cursor: "c1", truncated: false, hasMore: false, nextPollMs: 60000 }
      }
    }),
  )
  const relay = await rawRelay(t, url)
  relay.start("saved", 123)
  await until(() => polls.length >= 2)
  assert.deepEqual(polls.slice(0, 2), [
    { name: "build", arguments: {}, cursor: "saved", maxAgeMs: 123, maxEvents: 100 },
    { name: "build", arguments: {}, cursor: "c1", maxEvents: 100 },
  ])
})

test("poll relay resumes mid-batch without skipping across truncated and empty batches", async (t) => {
  const positions: (string | null)[] = []
  let batches = 0
  const occurrence = (id: string) => ({
    eventId: id,
    name: "build",
    timestamp: new Date().toISOString(),
    data: { id },
  })
  const url = await http(t, (req, res) =>
    mcp(req, res, (method, params) => {
      if (method === "server/discover") return discovery(capabilities.extensions)
      if (method === "events/list")
        return {
          events: [
            {
              name: "build",
              delivery: ["poll"],
              inputSchema: { type: "object" },
              payloadSchema: { type: "object" },
            },
          ],
        }
      if (method === "events/poll") {
        positions.push(params.cursor)
        if (params.cursor === null)
          return { events: [], cursor: "start", truncated: true, hasMore: false, nextPollMs: 0 }
        if (params.cursor === "start") {
          batches++
          return {
            events: ["1", "2"].map(occurrence),
            cursor: "two",
            truncated: true,
            hasMore: false,
            // Keep the disconnected relay from polling again before the resume.
            nextPollMs: batches === 1 ? 60000 : 0,
          }
        }
        if (params.cursor === "two")
          return { events: [], cursor: "three", truncated: false, hasMore: false, nextPollMs: 0 }
        return { events: [], cursor: params.cursor, truncated: false, hasMore: false, nextPollMs: 1000 }
      }
    }),
  )

  const first = await rawRelay(t, url)
  first.start(null)
  const active: RelayFrame[] = []
  let firstEvent: RelayFrame | undefined
  while (!firstEvent) {
    const frame = await first.next()
    if (frame.method === "notifications/events/active") active.push(frame)
    if (frame.method === "notifications/events/event") firstEvent = frame
  }
  assert.ok(firstEvent.params)
  assert.equal(firstEvent.params.eventId, "1")
  assert.equal(firstEvent.params.cursor, "start")
  assert.ok(active.some((frame) => frame.params?.cursor === "start" && frame.params.truncated === true))
  const resumeCursor = firstEvent.params.cursor
  await first.close()

  const resumed = await rawRelay(t, url)
  resumed.start(resumeCursor)
  const replayed: { id: string | undefined; cursor: string | null }[] = []
  let heartbeat: RelayFrame | undefined
  while (!heartbeat) {
    const frame = await resumed.next()
    if (frame.method === "notifications/events/event") {
      assert.ok(frame.params)
      replayed.push({ id: frame.params.eventId, cursor: frame.params.cursor })
    }
    if (frame.method === "notifications/events/heartbeat") heartbeat = frame
  }
  // Replay can repeat event 1; deduplication is separate from not skipping event 2.
  assert.deepEqual(replayed, [
    { id: "1", cursor: "start" },
    { id: "2", cursor: "two" },
  ])
  assert.equal(heartbeat.params?.cursor, "three")
  assert.deepEqual(positions.slice(0, 4), [null, "start", "start", "two"])
  await resumed.close()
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

test("webhook receiver deduplicates sequential replays per route only", async (t) => {
  const listener = await receiver({ publicBase: "https://example.org/hooks/", port: 0 })
  t.after(() => listener.close())
  const deliveries: string[] = []
  const first = listener.register((data) => {
    deliveries.push(`first:${String(data.eventId)}`)
  })
  const second = listener.register((data) => {
    deliveries.push(`second:${String(data.eventId)}`)
  })
  first.route.id = "sub-1"
  second.route.id = "sub-1"
  const url = (registration: { url: string }) =>
    `http://127.0.0.1:${listener.port}${new URL(registration.url).pathname}`
  const message = "msg_shared"
  const original = signed({ eventId: "one" }, first.route.secret, "sub-1", message)
  assert.equal((await fetch(url(first), original)).status, 204)
  assert.equal((await fetch(url(first), original)).status, 204)
  assert.deepEqual(deliveries, ["first:one"])

  const distinct = signed({ eventId: "two" }, first.route.secret, "sub-1", "msg_distinct")
  assert.equal((await fetch(url(first), distinct)).status, 204)
  assert.deepEqual(deliveries, ["first:one", "first:two"])

  const otherRoute = signed({ eventId: "one" }, second.route.secret, "sub-1", message)
  assert.equal((await fetch(url(second), otherRoute)).status, 204)
  assert.deepEqual(deliveries, ["first:one", "first:two", "second:one"])
})

test("webhook receiver replay deduplication can be disabled", async (t) => {
  const listener = await receiver({ publicBase: "https://example.org/hooks/", port: 0 }, { deduplicate: false })
  t.after(() => listener.close())
  let deliveries = 0
  const registration = listener.register(() => {
    deliveries++
  })
  registration.route.id = "sub-1"
  const url = `http://127.0.0.1:${listener.port}${new URL(registration.url).pathname}`
  const request = signed({ eventId: "one" }, registration.route.secret)
  assert.equal((await fetch(url, request)).status, 204)
  assert.equal((await fetch(url, request)).status, 204)
  assert.equal(deliveries, 2)
})

test("webhook receiver coalesces concurrent same-ID deliveries", async (t) => {
  const listener = await receiver({ publicBase: "https://example.org/hooks/", port: 0 })
  t.after(() => listener.close())
  let deliveries = 0
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  t.after(() => release())
  const registration = listener.register(async () => {
    deliveries++
    await gate
  })
  registration.route.id = "sub-1"
  const url = `http://127.0.0.1:${listener.port}${new URL(registration.url).pathname}`
  const request = signed({ eventId: "one" }, registration.route.secret)
  const pending = [fetch(url, request), fetch(url, request)]
  await until(() => deliveries > 0)
  await delay(50)
  const during = deliveries
  release()
  const responses = await Promise.all(pending)
  assert.deepEqual(
    responses.map((response) => response.status),
    [204, 204],
  )
  assert.equal(during, 1)
  assert.equal(deliveries, 1)
})

test("webhook receiver retries a failed delivery ID", async (t) => {
  const listener = await receiver({ publicBase: "https://example.org/hooks/", port: 0 })
  t.after(() => listener.close())
  let attempts = 0
  const registration = listener.register(() => {
    attempts++
    if (attempts === 1) throw new Error("delivery failed")
  })
  registration.route.id = "sub-1"
  const url = `http://127.0.0.1:${listener.port}${new URL(registration.url).pathname}`
  const request = signed({ eventId: "one" }, registration.route.secret)
  assert.equal((await fetch(url, request)).status, 400)
  assert.equal((await fetch(url, request)).status, 204)
  assert.equal(attempts, 2)
})

test("webhook receiver refreshes replay expiry on suppressed retries", async (t) => {
  const t0 = 1_800_000_000_000
  let now = t0
  t.mock.method(Date, "now", () => now)
  const listener = await receiver({ publicBase: "https://example.org/hooks/", port: 0 })
  t.after(() => listener.close())
  let deliveries = 0
  const registration = listener.register(() => {
    deliveries++
  })
  registration.route.id = "sub-1"
  const url = `http://127.0.0.1:${listener.port}${new URL(registration.url).pathname}`
  const send = () => fetch(url, signed({ eventId: "one" }, registration.route.secret, "sub-1", "msg_refresh"))

  assert.equal((await send()).status, 204)
  now = t0 + 1000
  assert.equal((await send()).status, 204)
  assert.equal(deliveries, 1)
  now = t0 + 301_000
  // This retry is still inside the expiry refreshed at +1s, and refreshes it again.
  assert.equal((await send()).status, 204)
  assert.equal(deliveries, 1)
  now = t0 + 601_001
  assert.equal((await send()).status, 204)
  assert.equal(deliveries, 2)
})

test("webhook receiver capacity preserves live IDs and accepts after expiry", async (t) => {
  const t0 = 1_800_000_000_000
  let now = t0
  t.mock.method(Date, "now", () => now)
  const listener = await receiver({ publicBase: "https://example.org/hooks/", port: 0 })
  t.after(() => listener.close())
  let deliveries = 0
  const registration = listener.register(() => {
    deliveries++
  })
  registration.route.id = "sub-1"
  const url = `http://127.0.0.1:${listener.port}${new URL(registration.url).pathname}`
  const send = (id: string) => fetch(url, signed({ eventId: id }, registration.route.secret, "sub-1", `msg_${id}`))

  for (let i = 0; i < 1000; i++) {
    assert.equal((await send(String(i))).status, 204, `delivery ${i}`)
  }
  assert.equal(deliveries, 1000)
  assert.equal((await send("1000")).status, 503)
  assert.equal(deliveries, 1000)
  assert.equal((await send("0")).status, 204)
  assert.equal(deliveries, 1000)

  now = t0 + 300_001
  assert.equal((await send("1000")).status, 204)
  assert.equal(deliveries, 1001)
})

test("webhook cleanup unsubscribes by URL after a lost subscribe response", async (t) => {
  const { listener, routes } = webhookFixture()
  t.after(() => listener.close())
  const abort = new AbortController()
  const stream = streamFixture(abort.signal)
  const calls: { method: string; fields: Record<string, unknown>; signal: AbortSignal }[] = []
  const request = (async (method: string, fields: Record<string, unknown>, _schema: unknown, signal: AbortSignal) => {
    calls.push({ method, fields, signal })
    if (method === "events/subscribe") {
      // Upstream accepted the subscription, but its response was lost.
      abort.abort(new Error("subscribe response lost"))
      throw abort.signal.reason
    }
    if (method === "events/unsubscribe") return {}
    throw new Error(`Unexpected method: ${method}`)
  }) as unknown as EventRequest
  const timeouts: number[] = []
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    timeouts.push(ms)
    return new AbortController().signal
  })

  await assert.rejects(followWebhook(listener, request, stream), /subscribe response lost/)
  assert.deepEqual(
    calls.map((call) => call.method),
    ["events/subscribe", "events/unsubscribe"],
  )
  const subscribe = calls[0]
  const unsubscribe = calls[1]
  const delivery = subscribe.fields.delivery as { url?: unknown }
  assert.ok(delivery && typeof delivery.url === "string")
  assert.deepEqual(unsubscribe.fields, { delivery: { url: delivery.url } })
  assert.equal(abort.signal.aborted, true)
  assert.equal(unsubscribe.signal.aborted, false)
  assert.notEqual(unsubscribe.signal, abort.signal)
  assert.deepEqual(timeouts, [3000])
  assert.equal(routes.size, 0)
})

test("relay error responses keep the upstream error data", async (t) => {
  const data = { limit: "subscriptions", max: 5 }
  const url = await http(t, (req, res) =>
    mcp(req, res, (method) => {
      if (method === "server/discover") return discovery(capabilities.extensions)
      if (method === "events/list")
        return { events: [{ name: "build", delivery: ["poll"], inputSchema: {}, payloadSchema: {} }] }
      if (method === "events/poll") throw new McpError(-32013, "Too many subscriptions", data)
    }),
  )
  const relay = await rawRelay(t, url)
  relay.start(null)
  assert.deepEqual((await relay.next()).error, { code: -32013, message: "Too many subscriptions", data })
})

test("webhook terminated delivery keeps only object error data", async (t) => {
  const summary = { code: -32013, message: "done" }
  for (const [data, expected] of [
    [
      { limit: "subscriptions", max: 5 },
      { ...summary, data: { limit: "subscriptions", max: 5 } },
    ],
    ["not an object", summary],
  ]) {
    const { listener, routes } = webhookFixture()
    const abort = new AbortController()
    t.after(() => abort.abort())
    const notified: unknown[] = []
    const stream = streamFixture(abort.signal, {
      async notify(_method, fields) {
        notified.push(fields.error)
      },
      stop: () => abort.abort(),
    })
    const request = (async (method: string) =>
      method === "events/subscribe"
        ? { id: "sub-1", cursor: null, truncated: false, refreshBefore: new Date(Date.now() + 60000).toISOString() }
        : {}) as unknown as EventRequest
    const following = assert.rejects(followWebhook(listener, request, stream), { name: "AbortError" })
    await until(() => [...routes.values()][0]?.id === "sub-1")
    await [...routes.values()][0].deliver({ type: "terminated", error: { ...summary, data } })
    await following
    assert.deepEqual(notified, [expected])
  }
})

test("webhook terminated delivery makes late gap/event/terminated callbacks wait", async (t) => {
  const { listener, routes } = webhookFixture()
  t.after(() => listener.close())
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  t.after(() => release())
  let notifications = 0
  let stops = 0
  let events = 0
  let gaps = 0
  const abort = new AbortController()
  t.after(() => abort.abort())
  const stream = streamFixture(abort.signal, {
    async notify(method) {
      assert.equal(method, "terminated")
      notifications++
      if (notifications === 1) await gate
    },
    stop() {
      stops++
      abort.abort()
    },
    async event() {
      events++
    },
    async active(_value, truncated) {
      if (truncated) gaps++
    },
  })
  const methods: string[] = []
  const request = (async (method: string) => {
    methods.push(method)
    if (method === "events/subscribe")
      return {
        id: "sub-1",
        cursor: null,
        truncated: false,
        refreshBefore: new Date(Date.now() + 60000).toISOString(),
      }
    if (method === "events/unsubscribe") return {}
    throw new Error(`Unexpected method: ${method}`)
  }) as unknown as EventRequest

  const following = followWebhook(listener, request, stream)
  const outcome = following.then(
    () => null,
    (error: unknown) => error,
  )
  await until(() => [...routes.values()][0]?.id === "sub-1")
  const route = [...routes.values()][0]
  assert.ok(route)
  const data = { type: "terminated", error: { code: 1, message: "done" } }
  const first = Promise.resolve(route.deliver(data))
  assert.equal(notifications, 1)
  let secondSettled = false
  const second = Promise.resolve(route.deliver(data)).then(() => {
    secondSettled = true
  })
  let lateSettled = false
  const lateEvent = Promise.resolve(route.deliver({ type: "event", cursor: "late" }))
  const lateGap = Promise.resolve(route.deliver({ type: "gap", cursor: "gap" }))
  const late = Promise.all([lateEvent, lateGap]).then(() => {
    lateSettled = true
  })
  await delay(10)
  assert.equal(secondSettled, false)
  assert.equal(lateSettled, false)
  assert.equal(notifications, 1)
  assert.equal(events, 0)
  assert.equal(gaps, 0)
  assert.equal(stops, 0)
  release()
  await Promise.all([first, second, late])
  assert.equal(secondSettled, true)
  assert.equal(lateSettled, true)
  assert.equal(notifications, 1)
  assert.equal(events, 0)
  assert.equal(gaps, 0)
  assert.equal(stops, 1)
  const error = await outcome
  assert.ok(error instanceof Error)
  assert.equal(error.name, "AbortError")
  assert.deepEqual(methods, ["events/subscribe", "events/unsubscribe"])
  assert.equal(routes.size, 0)
})

test("webhook terminated notify failure is shared and retryable", async (t) => {
  const { listener, routes } = webhookFixture()
  t.after(() => listener.close())
  let notifications = 0
  let stops = 0
  const abort = new AbortController()
  t.after(() => abort.abort())
  const stream = streamFixture(abort.signal, {
    notify(method) {
      assert.equal(method, "terminated")
      notifications++
      if (notifications === 1) throw new Error("notify failed")
      return Promise.resolve()
    },
    stop() {
      stops++
      abort.abort()
    },
  })
  const methods: string[] = []
  const request = (async (method: string) => {
    methods.push(method)
    if (method === "events/subscribe")
      return {
        id: "sub-1",
        cursor: null,
        truncated: false,
        refreshBefore: new Date(Date.now() + 60000).toISOString(),
      }
    if (method === "events/unsubscribe") return {}
    throw new Error(`Unexpected method: ${method}`)
  }) as unknown as EventRequest

  const following = followWebhook(listener, request, stream)
  const outcome = following.then(
    () => null,
    (error: unknown) => error,
  )
  await until(() => [...routes.values()][0]?.id === "sub-1")
  const route = [...routes.values()][0]
  assert.ok(route)
  const data = { type: "terminated", error: { code: 1, message: "done" } }
  const first = Promise.resolve(route.deliver(data))
  const concurrent = Promise.resolve(route.deliver(data))
  assert.equal(notifications, 1)
  await Promise.all([assert.rejects(first, /notify failed/), assert.rejects(concurrent, /notify failed/)])
  assert.equal(notifications, 1)
  assert.equal(stops, 0)

  await Promise.resolve(route.deliver(data))
  assert.equal(notifications, 2)
  assert.equal(stops, 1)
  const error = await outcome
  assert.ok(error instanceof Error)
  assert.equal(error.name, "AbortError")
  assert.deepEqual(methods, ["events/subscribe", "events/unsubscribe"])
  assert.equal(routes.size, 0)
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

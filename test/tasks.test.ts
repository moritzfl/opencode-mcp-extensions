import assert from "node:assert/strict"
import { test } from "node:test"
import type { Json } from "../src/shared/types.ts"
import tasks from "../src/tasks.ts"
import { questionAnswer, questionForm, requestCode } from "../src/tasks/choices.ts"
import type { PendingForms, TaskForm, TaskSummary } from "../src/tasks/rpc.ts"
import { body, context, discovery, http, json, McpError, mcp, prefix, until } from "./helpers.ts"

const labels = { yes: "Yes", no: "No" }

test("live Tasks probe checks protocol support and tools, including local commands", async (t) => {
  const available = { tools: [{ name: "report", inputSchema: { type: "object" } }] }
  const modern = discovery({ [prefix + "tasks"]: {} })
  const local = `
    const input = require("node:readline").createInterface({ input: process.stdin });
    for (const [method, result] of Object.entries(${JSON.stringify({ "server/discover": modern, "tools/list": available })})) {
      input.on("line", (line) => {
        const request = JSON.parse(line);
        if (request.method === method) console.log(JSON.stringify({
          jsonrpc: "2.0", id: request.id,
          result: { resultType: "complete", ttlMs: 10000, cacheScope: "private", ...result },
        }));
      });
    }
  `
  const remote = await http(t, (req, res) =>
    mcp(req, res, (method) => {
      if (method === "initialize" && req.url === "/legacy")
        return {
          protocolVersion: "2025-11-25",
          capabilities: { tools: {}, extensions: { [prefix + "tasks"]: {} } },
          serverInfo: { name: "fixture", version: "1" },
        }
      if (method === "server/discover" && req.url === "/missing") return discovery({})
      if (method === "server/discover" && req.url === "/empty") return modern
      if (method === "server/discover" && req.url === "/legacy") return
      if (method === "tools/list" && req.url === "/empty") return { tools: [] }
      throw new Error(`Unexpected request: ${method}`)
    }),
  )
  const ctx = context({
    tasks: {
      servers: {
        local: { command: [process.execPath, "-e", local] },
        missing: { url: `${remote}/missing` },
        legacy: { url: `${remote}/legacy` },
        empty: { url: `${remote}/empty` },
      },
    },
  })
  t.after(await ctx.load())
  const status = JSON.parse(await ctx.run("mcp_extensions_status", { probe: true }))
  const capability = status.checks.filter(({ stage }: { stage: string }) => stage === "capability")
  assert.deepEqual(
    capability.map(({ server, status }: { server: string; status: string }) => [server, status]),
    [
      ["local", "ok"],
      ["missing", "error"],
      ["legacy", "error"],
      ["empty", "warn"],
    ],
    JSON.stringify(status.checks),
  )
  assert.match(capability[2].message, /requires MCP 2026-07-28/)
})

test("live Tasks probe retries a temporary version-check failure", async (t) => {
  const complete = { resultType: "complete", ttlMs: 10000, cacheScope: "private" }
  const attempts: Record<string, number> = {}
  const url = await http(t, async (req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405).end()
      return
    }
    const { id, method } = JSON.parse(await body(req)) as { id?: unknown; method?: string }
    if (id === undefined) {
      res.writeHead(202).end()
      return
    }
    if (method === "server/discover") {
      const key = req.url ?? ""
      attempts[key] = (attempts[key] ?? 0) + 1
      if (req.url === "/limited" || attempts[key] === 1) return json(res, { error: "slow down" }, 429)
      return json(res, {
        jsonrpc: "2.0",
        id,
        result: { ...complete, ...discovery({ [prefix + "tasks"]: {} }) },
      })
    }
    if (method === "tools/list")
      return json(res, {
        jsonrpc: "2.0",
        id,
        result: { ...complete, tools: [{ name: "report", inputSchema: { type: "object" } }] },
      })
    return json(res, { jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown method" } })
  })
  const ctx = context({
    tasks: {
      servers: {
        flaky: { url: `${url}/flaky` },
        limited: { url: `${url}/limited` },
      },
    },
  })
  t.after(await ctx.load())
  const status = JSON.parse(await ctx.run("mcp_extensions_status", { probe: true }))
  const capability = status.checks.filter(({ stage }: { stage: string }) => stage === "capability" || stage === "mcp")
  assert.deepEqual(
    capability.map(({ server, status }: { server: string; status: string }) => [server, status]),
    [
      ["flaky", "ok"],
      ["limited", "error"],
    ],
    JSON.stringify(status.checks),
  )
  assert.match(capability[1].message, /429/)
  assert.deepEqual(attempts, { "/flaky": 2, "/limited": 3 })
})

test("local Tasks probe salvages a reply after stray output and settles a malformed reply", async (t) => {
  const available = { tools: [{ name: "report", inputSchema: { type: "object" } }] }
  const modern = discovery({ [prefix + "tasks"]: {} })
  const noisy = `
    const input = require("node:readline").createInterface({ input: process.stdin });
    const replies = ${JSON.stringify({ "server/discover": modern, "tools/list": available })};
    input.on("line", (line) => {
      const request = JSON.parse(line);
      if (!(request.method in replies)) return;
      const reply = JSON.stringify({
        jsonrpc: "2.0",
        id: request.id,
        result: { resultType: "complete", ttlMs: 10000, cacheScope: "private", ...replies[request.method] },
      });
      console.log(request.method === "server/discover" ? "noise " + reply : reply);
    });
  `
  const broken = `
    const input = require("node:readline").createInterface({ input: process.stdin });
    input.on("line", (line) => {
      const request = JSON.parse(line);
      console.log('{"jsonrpc":"2.0","id":' + JSON.stringify(request.id) + ',"result":');
    });
  `
  const ctx = context({
    tasks: {
      servers: {
        noisy: { command: [process.execPath, "-e", noisy] },
        broken: { command: [process.execPath, "-e", broken] },
      },
    },
  })
  t.after(await ctx.load())
  const started = Date.now()
  const status = JSON.parse(await ctx.run("mcp_extensions_status", { probe: true }))
  assert.ok(Date.now() - started < 10000, "the malformed reply settled without waiting for a timeout")
  const capability = status.checks.filter(({ stage }: { stage: string }) => stage === "capability" || stage === "mcp")
  assert.deepEqual(
    capability.map(({ server, status }: { server: string; status: string }) => [server, status]),
    [
      ["noisy", "ok"],
      ["broken", "error"],
    ],
    JSON.stringify(status.checks),
  )
  assert.match(capability[1].message, /invalid reply|parse/i)
})

test("durable task: detach, restore, human input, completion and session isolation", async (t) => {
  const methods: string[] = []
  const report = { name: "report", inputSchema: { type: "object" } }
  let answered = false
  const timestamp = new Date().toISOString()
  const base = { taskId: "remote-1", createdAt: timestamp, lastUpdatedAt: timestamp, ttlMs: 60000, pollIntervalMs: 500 }
  const url = await http(t, (req, res) =>
    mcp(req, res, (method, params) => {
      methods.push(method)
      if (method === "server/discover") return discovery({ [prefix + "tasks"]: {} })
      if (method === "tools/list")
        return { tools: [report, { ...report, name: "details", _meta: { ui: { visibility: ["app"] } } }] }
      if (method === "tools/call") return { ...base, resultType: "task", status: "working" }
      if (method === "tasks/get")
        return answered
          ? { ...base, status: "completed", result: { content: [{ type: "text", text: "Report completed" }] } }
          : {
              ...base,
              status: "input_required",
              inputRequests: {
                go: {
                  method: "elicitation/create",
                  params: { message: "Continue?", requestedSchema: { type: "object" } },
                },
              },
            }
      if (method === "tasks/update") {
        assert.equal(params.inputResponses.go.action, "accept")
        answered = true
        return {}
      }
      if (method === "tasks/cancel") return {}
    }),
  )
  const store = new Map<string, Json>(),
    options = { tasks: { servers: { review: { url } } } }
  const first = context(options, store),
    stop = await first.load()
  assert.deepEqual(JSON.parse(await first.run("mcp_task_tools", { server: "review" })), [report])
  await assert.rejects(
    first.run("mcp_task_start", { server: "review", tool: "details", arguments: {} }),
    /Tool not available to the model/,
  )
  const { handle } = JSON.parse(await first.run("mcp_task_start", { server: "review", tool: "report", arguments: {} }))
  const listed = await first.rpc<{ tasks: { handle: string; status: string; server: string; tool: string }[] }>(
    "list",
    {
      sessionID: "ses_fixture",
    },
  )
  assert.deepEqual(
    listed.tasks.map(({ handle: value, status, server, tool }) => ({ value, status, server, tool })),
    [{ value: handle, status: "working", server: "review", tool: "report" }],
  )
  assert.deepEqual(await first.rpc("list", { sessionID: "ses_other" }), { tasks: [] })
  await stop()
  const polls = () => methods.filter((x) => x === "tasks/get").length
  const second = context(options, store)
  const stopSecond = await second.load()
  await assert.rejects(second.run("mcp_task_status", { handle }, "ses_other"), /Unknown task/)
  await until(() => second.messages.some((m) => m.text.includes("Continue?")))
  const before = polls()
  await until(() => polls() >= before + 2)
  await stopSecond()
  assert.equal(second.messages.length, 1)

  // Exercise restoration of records written before notification fingerprints were generalized.
  for (const [key, value] of store) {
    const record = value as Record<string, Json>
    const notified = record.notified
    assert.ok(typeof notified === "string")
    const legacy: Record<string, Json> = { ...record, notifiedInput: notified }
    delete legacy.notified
    store.set(key, legacy)
  }

  const restored = context(options, store)
  t.after(await restored.load())
  const after = polls()
  await until(() => polls() >= after + 2)
  assert.deepEqual(restored.messages, [])
  await assert.rejects(restored.rpc("cancel", { handle, sessionID: "ses_other" }), /Unknown task/)
  await Promise.all([
    restored.run("mcp_task_cancel", { handle }),
    restored.rpc("cancel", { handle, sessionID: "ses_fixture" }),
  ])
  assert.equal(methods.filter((method) => method === "tasks/cancel").length, 1)
  const pending = await restored.rpc<{ tasks: TaskSummary[] }>("list", { sessionID: "ses_fixture" })
  assert.equal(pending.tasks[0]?.cancellationRequested, true)
  await restored.command("mcp-task-answer", `${handle} go {"action":"accept","content":{}}`)
  await until(() => restored.messages.some((m) => m.text.includes("Report completed")))
  assert.equal(store.size, 0)
  assert.equal(methods.filter((x) => x === "tools/call").length, 1)
})

test("Tasks keep the latest polling interval and progress until the phase changes", async (t) => {
  const timestamp = new Date().toISOString()
  const base = { taskId: "progress", createdAt: timestamp, lastUpdatedAt: timestamp, ttlMs: 60000 }
  let polls = 0
  let needsInput = false
  const url = await http(t, (req, res) =>
    mcp(req, res, (method) => {
      if (method === "server/discover") return discovery({ [prefix + "tasks"]: {} })
      if (method === "tools/list") return { tools: [{ name: "report", inputSchema: { type: "object" } }] }
      if (method === "tools/call")
        return { ...base, resultType: "task", status: "working", statusMessage: "Queued", pollIntervalMs: 500 }
      if (method !== "tasks/get") return
      if (needsInput)
        return {
          ...base,
          status: "input_required",
          inputRequests: {
            go: { method: "elicitation/create", params: { message: "Ready?", requestedSchema: { type: "object" } } },
          },
        }
      polls++
      if (polls === 1) return { ...base, status: "working", statusMessage: "Processing", pollIntervalMs: 600 }
      return { ...base, status: "working", statusMessage: polls === 2 ? "  " : undefined }
    }),
  )
  const store = new Map<string, Json>()
  const ctx = context({ tasks: { servers: { review: { url } } } }, store)
  t.after(await ctx.load())
  await ctx.run("mcp_task_start", { server: "review", tool: "report", arguments: {} })
  const current = async () => (await ctx.rpc<{ tasks: TaskSummary[] }>("list", { sessionID: "ses_fixture" })).tasks[0]
  assert.equal((await current()).statusMessage, "Queued")
  await until(() => polls >= 4)
  assert.equal((await current()).statusMessage, "Processing")
  assert.equal(await ctx.run("mcp_task_status", { handle: (await current()).handle }), "working\nProcessing")
  assert.equal((Array.from(store.values())[0] as Record<string, Json>).pollIntervalMs, 600)
  needsInput = true
  await until(async () => (await current()).status === "input_required")
  assert.equal((await current()).statusMessage, undefined)
})

test("completed Tasks settle empty receipts and malformed results once without exposing metadata", async (t) => {
  const timestamp = new Date().toISOString()
  const base = { taskId: "receipt", createdAt: timestamp, lastUpdatedAt: timestamp, ttlMs: 60000, pollIntervalMs: 500 }
  const meta = { "mcp/www_authenticate": "private challenge" }
  const cases = [
    [{}, "MCP tool completed."],
    [{ resultType: "complete" }, "MCP tool completed."],
    [{ _meta: meta }, "MCP tool completed."],
    [{ _meta: meta, content: null }, "MCP tool completed."],
    [{ _meta: meta, isError: true }, "MCP tool failed."],
    [{ other: true }, "Invalid MCP task tool result."],
    [{ _meta: meta, content: false }, "Invalid MCP task tool result."],
    [{ _meta: meta, resultType: "unknown" }, "Invalid MCP task tool result."],
  ] as const
  let polls = 0
  const url = await http(t, (req, res) =>
    mcp(req, res, (method) => {
      if (method === "server/discover") return discovery({ [prefix + "tasks"]: {} })
      if (method === "tools/list") return { tools: [{ name: "report", inputSchema: { type: "object" } }] }
      if (method === "tools/call") return { ...base, resultType: "task", status: "working" }
      if (method === "tasks/get") {
        polls++
        return { ...base, status: "completed", result: cases[Number(req.url?.slice(1))][0] }
      }
    }),
  )
  const servers = Object.fromEntries(cases.map((_, i) => [`review${i}`, { url: `${url}/${i}` }]))
  const store = new Map<string, Json>()
  const ctx = context({ tasks: { servers } }, store)
  t.after(await ctx.load())
  await Promise.all(
    cases.map((_, i) => ctx.run("mcp_task_start", { server: `review${i}`, tool: "report", arguments: {} })),
  )
  await until(() => store.size === 0)
  assert.equal(polls, cases.length)
  assert.equal(ctx.messages.length, cases.length)
  for (const [i, [, expected]] of cases.entries()) {
    const message = ctx.messages.find((m) => m.text.includes(`on review${i} `))
    assert.equal(message?.text.split("\n").slice(1).join("\n"), expected)
  }
})

test("immediate Tasks tool errors reject with empty and nonempty content", async (t) => {
  const url = await http(t, (req, res) =>
    mcp(req, res, (method, params) => {
      if (method === "server/discover") return discovery({ [prefix + "tasks"]: {} })
      if (method === "tools/list") return { tools: [{ name: "report", inputSchema: { type: "object" } }] }
      if (method === "tools/call") {
        const text = params.arguments.text
        return {
          isError: true,
          content: typeof text === "string" ? [{ type: "text", text }] : [],
        }
      }
    }),
  )
  const ctx = context({ tasks: { servers: { review: { url } } } })
  t.after(await ctx.load())
  const start = (text?: string) =>
    ctx.run("mcp_task_start", {
      server: "review",
      tool: "report",
      arguments: text === undefined ? {} : { text },
    })

  await assert.rejects(start(), (error: unknown) => {
    assert.ok(error instanceof Error)
    assert.equal(error.message, "MCP tool failed.")
    return true
  })
  await assert.rejects(start("remote exploded"), (error: unknown) => {
    assert.ok(error instanceof Error)
    assert.equal(error.message, "MCP tool failed.\nremote exploded")
    return true
  })
})

test("completed Tasks tool errors are formatted and still cleaned up", async (t) => {
  const timestamp = new Date().toISOString()
  const base = {
    taskId: "remote-error",
    createdAt: timestamp,
    lastUpdatedAt: timestamp,
    ttlMs: 60000,
    pollIntervalMs: 500,
  }
  const url = await http(t, (req, res) =>
    mcp(req, res, (method) => {
      if (method === "server/discover") return discovery({ [prefix + "tasks"]: {} })
      if (method === "tools/list") return { tools: [{ name: "report", inputSchema: { type: "object" } }] }
      if (method === "tools/call") return { ...base, resultType: "task", status: "working" }
      if (method === "tasks/get")
        return {
          ...base,
          status: "completed",
          result: { isError: true, content: [{ type: "text", text: "remote exploded" }] },
        }
    }),
  )
  const store = new Map<string, Json>()
  const ctx = context({ tasks: { servers: { review: { url } } } }, store)
  t.after(await ctx.load())
  await ctx.run("mcp_task_start", { server: "review", tool: "report", arguments: {} })

  await until(() => ctx.messages.length === 1)
  assert.ok(ctx.messages[0].text.endsWith(": completed\nMCP tool failed.\nremote exploded"))
  await until(() => store.size === 0)
  assert.equal(ctx.messages.length, 1)
})

test("Tasks setup closes its pool on synchronous failure and retry works", async (t) => {
  let requests = 0
  const report = { name: "report", inputSchema: { type: "object" } }
  const url = await http(t, (req, res) => {
    requests++
    return mcp(req, res, (method) => {
      if (method === "server/discover") return discovery({ [prefix + "tasks"]: {} })
      if (method === "tools/list") return { tools: [report] }
    })
  })
  const ctx = context({ servers: { review: { url } } })
  const host = ctx.host as any
  const transform = host.command.transform
  host.command.transform = () => {
    throw new Error("synchronous command registration failure")
  }

  await assert.rejects(tasks.setup(host), /synchronous command registration failure/)
  assert.equal(requests, 0)
  await assert.rejects(ctx.run("mcp_task_tools", { server: "review" }))
  assert.equal(requests, 0, "failed setup left its upstream pool usable")

  host.command.transform = transform
  const stop = await tasks.setup(host)
  t.after(stop)
  assert.deepEqual(JSON.parse(await ctx.run("mcp_task_tools", { server: "review" })), [report])
  assert.ok(requests > 0)
})

test("terminal notification is not repeated after one save/remove failure and restart", async (t) => {
  const methods: string[] = []
  const timestamp = new Date().toISOString()
  const base = {
    taskId: "remote-retry",
    createdAt: timestamp,
    lastUpdatedAt: timestamp,
    ttlMs: 60000,
    pollIntervalMs: 500,
  }
  const url = await http(t, (req, res) =>
    mcp(req, res, (method) => {
      methods.push(method)
      if (method === "server/discover") return discovery({ [prefix + "tasks"]: {} })
      if (method === "tools/list") return { tools: [{ name: "report", inputSchema: { type: "object" } }] }
      if (method === "tools/call") return { ...base, resultType: "task", status: "working" }
      if (method === "tasks/get")
        return { ...base, status: "completed", result: { content: [{ type: "text", text: "done" }] } }
    }),
  )
  const store = new Map<string, Json>()
  const options = { tasks: { servers: { review: { url } } } }
  const first = context(options, store)
  const stop = await first.load()
  let running = true
  t.after(async () => {
    if (running) await stop()
  })
  await first.run("mcp_task_start", { server: "review", tool: "report", arguments: {} })

  const set = first.host.storage.set.bind(first.host.storage)
  const remove = first.host.storage.remove.bind(first.host.storage)
  let failSave = true
  let failRemove = true
  let removals = 0
  Object.assign(first.host.storage, {
    set: async (key: string, value: Json) => {
      if (failSave) {
        failSave = false
        throw new Error("injected save failure")
      }
      return set(key, value)
    },
    remove: async (key: string) => {
      removals++
      if (failRemove) {
        failRemove = false
        throw new Error("injected remove failure")
      }
      return remove(key)
    },
  })

  await until(() => removals === 1)
  assert.equal(first.messages.length, 1)
  assert.equal(failSave, false)
  assert.equal(failRemove, false)
  assert.equal(store.size, 1)
  const persisted = [...store.values()][0] as Record<string, Json>
  assert.equal(typeof persisted.notified, "string")
  await stop()
  running = false

  const restored = context(options, store)
  t.after(await restored.load())
  await until(() => store.size === 0)
  assert.ok(methods.filter((method) => method === "tasks/get").length >= 3)
  assert.deepEqual(restored.messages, [])
  assert.equal([...first.messages, ...restored.messages].length, 1)
})

test("terminal delivery stays at-least-once when restart precedes marker persistence", async (t) => {
  const timestamp = new Date().toISOString()
  const base = {
    taskId: "crash-window",
    createdAt: timestamp,
    lastUpdatedAt: timestamp,
    ttlMs: 60000,
    pollIntervalMs: 500,
  }
  const url = await http(t, (req, res) =>
    mcp(req, res, (method) => {
      if (method === "server/discover") return discovery({ [prefix + "tasks"]: {} })
      if (method === "tools/list") return { tools: [{ name: "report", inputSchema: { type: "object" } }] }
      if (method === "tools/call") return { ...base, resultType: "task", status: "working" }
      if (method === "tasks/get")
        return { ...base, status: "completed", result: { content: [{ type: "text", text: "done" }] } }
    }),
  )
  const store = new Map<string, Json>()
  const options = { tasks: { servers: { review: { url } } } }
  const first = context(options, store)
  const stop = await first.load()
  let running = true
  t.after(async () => {
    if (running) await stop()
  })
  await first.run("mcp_task_start", { server: "review", tool: "report", arguments: {} })
  let saves = 0
  Object.assign(first.host.storage, {
    set: async () => {
      saves++
      throw new Error("injected save failure before marker persistence")
    },
  })

  await until(() => saves === 1 && first.messages.length === 1)
  await stop()
  running = false
  assert.equal(store.size, 1)
  const persisted = [...store.values()][0] as Record<string, Json>
  assert.equal(persisted.notified, undefined)

  const restored = context(options, store)
  t.after(await restored.load())
  await until(() => store.size === 0)
  assert.equal(restored.messages.length, 1)
  assert.equal([...first.messages, ...restored.messages].length, 2)
})

test("completed terminal notification dedupes a later expiry", async (t) => {
  let polls = 0
  const timestamp = new Date().toISOString()
  const base = {
    taskId: "completed-then-expired",
    createdAt: timestamp,
    lastUpdatedAt: timestamp,
    ttlMs: 60000,
    pollIntervalMs: 500,
  }
  const url = await http(t, (req, res) =>
    mcp(req, res, (method) => {
      if (method === "server/discover") return discovery({ [prefix + "tasks"]: {} })
      if (method === "tools/list") return { tools: [{ name: "report", inputSchema: { type: "object" } }] }
      if (method === "tools/call") return { ...base, resultType: "task", status: "working" }
      if (method === "tasks/get") {
        polls++
        if (polls === 1) return { ...base, status: "completed", result: { content: [{ type: "text", text: "done" }] } }
        throw new McpError(-32602, "Task expired")
      }
    }),
  )
  const store = new Map<string, Json>()
  const ctx = context({ tasks: { servers: { review: { url } } } }, store)
  t.after(await ctx.load())
  await ctx.run("mcp_task_start", { server: "review", tool: "report", arguments: {} })
  const remove = ctx.host.storage.remove.bind(ctx.host.storage)
  let removals = 0
  Object.assign(ctx.host.storage, {
    remove: async (key: string) => {
      removals++
      if (removals === 1) throw new Error("injected remove failure")
      return remove(key)
    },
  })

  await until(() => removals >= 2 && store.size === 0)
  assert.ok(polls >= 2)
  assert.equal(ctx.messages.length, 1)
  assert.match(ctx.messages[0].text, /: completed\ndone/)
})

test("expiry notification survives save/remove failure and restart without resending", async (t) => {
  let polls = 0
  const timestamp = new Date().toISOString()
  const base = {
    taskId: "expiry-retry",
    createdAt: timestamp,
    lastUpdatedAt: timestamp,
    ttlMs: 60000,
    pollIntervalMs: 500,
  }
  const url = await http(t, (req, res) =>
    mcp(req, res, (method) => {
      if (method === "server/discover") return discovery({ [prefix + "tasks"]: {} })
      if (method === "tools/list") return { tools: [{ name: "report", inputSchema: { type: "object" } }] }
      if (method === "tools/call") return { ...base, resultType: "task", status: "working" }
      if (method === "tasks/get") {
        polls++
        throw new McpError(-32602, "Task expired")
      }
    }),
  )
  const store = new Map<string, Json>()
  const options = { tasks: { servers: { review: { url } } } }
  const first = context(options, store)
  const stop = await first.load()
  let running = true
  t.after(async () => {
    if (running) await stop()
  })
  await first.run("mcp_task_start", { server: "review", tool: "report", arguments: {} })

  const set = first.host.storage.set.bind(first.host.storage)
  const remove = first.host.storage.remove.bind(first.host.storage)
  let failSave = true
  let failRemove = true
  let removals = 0
  Object.assign(first.host.storage, {
    set: async (key: string, value: Json) => {
      if (failSave) {
        failSave = false
        throw new Error("injected save failure")
      }
      return set(key, value)
    },
    remove: async (key: string) => {
      removals++
      if (failRemove) {
        failRemove = false
        throw new Error("injected remove failure")
      }
      return remove(key)
    },
  })

  await until(() => removals === 1)
  assert.equal(first.messages.length, 1)
  assert.match(first.messages[0].text, /is no longer available/)
  assert.equal(failSave, false)
  assert.equal(failRemove, false)
  assert.equal(store.size, 1)
  const persisted = [...store.values()][0] as Record<string, Json>
  assert.equal(typeof persisted.notified, "string")
  await stop()
  running = false

  const restored = context(options, store)
  t.after(await restored.load())
  await until(() => store.size === 0)
  assert.ok(polls >= 3)
  assert.deepEqual(restored.messages, [])
  assert.equal([...first.messages, ...restored.messages].length, 1)
})

test("native task forms preserve server labels, scope replies to the session, and send each answer once", async (t) => {
  const responses: unknown[] = []
  let nextQuestion = false
  let nextUrl = false
  const base = {
    taskId: "native-1",
    createdAt: new Date().toISOString(),
    lastUpdatedAt: new Date().toISOString(),
    ttlMs: 60000,
    pollIntervalMs: 500,
  }
  const url = await http(t, (req, res) =>
    mcp(req, res, (method, params) => {
      if (method === "server/discover") return discovery({ [prefix + "tasks"]: {} })
      if (method === "tools/list") return { tools: [{ name: "research", inputSchema: { type: "object" } }] }
      if (method === "tools/call") return { ...base, resultType: "task", status: "working" }
      if (method === "tasks/get")
        return {
          ...base,
          status: "input_required",
          inputRequests: {
            meaning: {
              method: "elicitation/create",
              params: {
                message: "Which Python?",
                requestedSchema: {
                  type: "object",
                  properties: {
                    meaning: {
                      type: "string",
                      oneOf: [
                        { const: "programming", title: "Programming language" },
                        { const: "snake", title: "Snake" },
                      ],
                    },
                  },
                  required: ["meaning"],
                },
              },
            },
            ...(nextQuestion
              ? {
                  confirm: {
                    method: "elicitation/create",
                    params: {
                      message: "Proceed with the selected meaning?",
                      requestedSchema: { type: "object", properties: {} },
                    },
                  },
                }
              : {}),
            ...(nextUrl
              ? {
                  visit: {
                    method: "elicitation/create",
                    params: {
                      mode: "url",
                      message: "Open the selected meaning page?",
                      url: "https://example.com/meaning",
                    },
                  },
                }
              : {}),
          },
        }
      if (method === "tasks/update") {
        responses.push(params.inputResponses)
        return {}
      }
    }),
  )
  const store = new Map<string, Json>()
  const options = { tasks: { servers: { research: { url } } } }
  const ctx = context(options, store)
  const stop = await ctx.load()
  t.after(stop)
  const sessionID = "ses_native"
  const { handle } = JSON.parse(
    await ctx.run("mcp_task_start", { server: "research", tool: "research", arguments: {} }, sessionID),
  )
  const pending = () => ctx.rpc<PendingForms>("pending", { sessionID })
  const selected = await until(async () => (await pending()).forms[0])
  assert.deepEqual(selected.form.fields[0], {
    key: "meaning",
    title: "meaning",
    required: true,
    type: "string",
    options: [
      { value: "programming", label: "Programming language" },
      { value: "snake", label: "Snake" },
    ],
    custom: false,
  })
  const native = questionForm(selected.form, labels)
  assert.equal(native.id, selected.form.id)
  assert.equal(native.metadata?.kind, "question")
  assert.deepEqual(JSON.parse(JSON.stringify(native.fields[0])), {
    ...selected.form.fields[0],
    description: "Which Python?",
  })
  const reply = {
    sessionID,
    handle,
    formID: native.id,
    answer: questionAnswer(selected.form, native, { meaning: "programming" }),
  }
  assert.deepEqual((await ctx.rpc<PendingForms>("pending", { sessionID: "ses_other" })).forms, [])
  await ctx.rpc("reply", { ...reply, sessionID: "ses_other" })
  await assert.rejects(ctx.rpc("reply", { ...reply, answer: { meaning: "invalid" } }), /does not match/)
  const code = requestCode(selected.form)
  const status = await ctx.run("mcp_task_status", { handle }, sessionID)
  assert.ok(status.includes("1. Programming language"))
  assert.ok(status.includes(`/mcp-task-answer ${code} <number>`))
  await assert.rejects(ctx.command("mcp-task-answer", `${code} 1`, "ses_other"), /No matching pending/)
  await assert.rejects(ctx.command("mcp-task-answer", `${code} 8`, sessionID), /Choose a number from 1 to 2/)
  assert.deepEqual(responses, [])
  await Promise.all([ctx.command("mcp-task-answer", `${code} 1`, sessionID), ctx.rpc("reply", reply)])
  assert.deepEqual(responses, [{ meaning: { action: "accept", content: { meaning: "programming" } } }])
  assert.deepEqual((await pending()).forms, [])
  await stop()
  const restored = context(options, store)
  t.after(await restored.load())
  const readPending = () => restored.rpc<PendingForms>("pending", { sessionID })
  await until(async () => !(await readPending()).checking.length)
  assert.deepEqual((await readPending()).forms, [])
  assert.match(await restored.run("mcp_task_status", { handle }, sessionID), /Waiting for the MCP server/)
  await restored.rpc("reply", reply)
  await restored.command("mcp-task-answer", `${handle} meaning {"action":"cancel"}`, sessionID)
  assert.equal(responses.length, 1)

  nextQuestion = true
  await until(async () => (await readPending()).forms.length > 0)
  assert.deepEqual(
    (await readPending()).forms.map(({ form }) => form.metadata?.message),
    ["Proceed with the selected meaning?"],
  )
  assert.doesNotMatch(await restored.run("mcp_task_status", { handle }, sessionID), /Which Python/)

  const approval = (await readPending()).forms[0]
  await restored.rpc("reply", {
    sessionID,
    handle,
    formID: approval.form.id,
    answer: { confirm: "confirm" },
  })
  assert.deepEqual(responses.at(-1), { confirm: { action: "accept", content: {} } })

  nextUrl = true
  await until(async () => (await readPending()).forms.length > 0)
  const visit = (await readPending()).forms[0]
  assert.equal(visit.form.metadata?.message, "Open the selected meaning page?")
  await restored.rpc("reply", {
    sessionID,
    handle,
    formID: visit.form.id,
    answer: { opened: true },
  })
  assert.deepEqual(responses.at(-1), { visit: { action: "accept" } })
})

test("short task questions preserve booleans and leave larger or mixed forms to the native form", () => {
  const original: TaskForm = {
    id: "frm_task",
    title: "Task needs input",
    metadata: { kind: "mcp-elicitation", message: "Notify you when this task finishes?" },
    fields: [{ key: "notify", type: "boolean", required: true, default: true }],
  }
  const question = questionForm(original, labels)
  assert.deepEqual(question.fields[0], {
    key: "notify",
    title: undefined,
    type: "string",
    description: "Notify you when this task finishes?",
    required: true,
    custom: false,
    options: [
      { value: "true", label: "Yes" },
      { value: "false", label: "No" },
    ],
  })
  assert.deepEqual(questionAnswer(original, question, { notify: "false" }), { notify: false })
  assert.deepEqual(questionAnswer(original, question, { notify: "true" }), { notify: true })
  assert.deepEqual(questionAnswer(original, question, {}), {})
  assert.deepEqual(questionAnswer(original, original, { notify: false }), { notify: false })

  const contextual: TaskForm = {
    ...original,
    fields: [{ ...original.fields[0], description: "Uses desktop notifications." }],
  }
  assert.equal(
    questionForm(contextual, labels).fields[0].description,
    "Notify you when this task finishes?\n\nUses desktop notifications.",
  )

  const many: TaskForm = {
    ...original,
    fields: [
      {
        key: "choice",
        type: "string",
        options: Array.from({ length: 6 }, (_, index) => ({
          value: String(index),
          label: `Choice ${index + 1}`,
        })),
        custom: false,
      },
    ],
  }
  const mixed: TaskForm = { ...original, fields: [original.fields[0], { key: "notes", type: "string" }] }
  assert.equal(questionForm(many, labels), many)
  assert.equal(questionForm(mixed, labels), mixed)
})

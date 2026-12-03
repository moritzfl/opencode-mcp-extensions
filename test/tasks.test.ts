import assert from "node:assert/strict"
import { test } from "node:test"
import tasks from "../src/tasks.ts"
import type { Json } from "../src/shared/types.ts"
import type { PendingForms } from "../src/tasks/rpc.ts"
import { context, discovery, http, mcp, prefix, until } from "./helpers.ts"

test("durable task: detach, restore, human input, completion and session isolation", async (t) => {
  const methods: string[] = []
  let answered = false
  const timestamp = new Date().toISOString()
  const base = { taskId: "remote-1", createdAt: timestamp, lastUpdatedAt: timestamp, ttlMs: 60000, pollIntervalMs: 500 }
  const url = await http(t, (req, res) =>
    mcp(req, res, (method, params) => {
      methods.push(method)
      if (method === "server/discover") return discovery({ [prefix + "tasks"]: {} })
      if (method === "tools/list") return { tools: [{ name: "report", inputSchema: { type: "object" } }] }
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
    options = { servers: { review: { url } } }
  const first = context(options, store),
    stop = await first.load(tasks)
  const { handle } = JSON.parse(await first.run("mcp_task_start", { server: "review", tool: "report", arguments: {} }))
  await stop()
  const polls = () => methods.filter((x) => x === "tasks/get").length
  const second = context(options, store)
  const stopSecond = await second.load(tasks)
  await assert.rejects(second.run("mcp_task_status", { handle }, "ses_other"), /Unknown task/)
  await until(() => second.messages.some((m) => m.text.includes("Continue?")))
  const before = polls()
  await until(() => polls() >= before + 2)
  await stopSecond()
  assert.equal(second.messages.length, 1)

  const restored = context(options, store)
  t.after(await restored.load(tasks))
  const after = polls()
  await until(() => polls() >= after + 2)
  assert.deepEqual(restored.messages, [])
  await restored.run("mcp_task_cancel", { handle })
  await restored.command("mcp-task-answer", `${handle} go {"action":"accept","content":{}}`)
  await until(() => restored.messages.some((m) => m.text.includes("Report completed")))
  assert.equal(store.size, 0)
  assert.equal(methods.filter((x) => x === "tools/call").length, 1)
})

test("native task forms preserve server labels, scope replies to the session, and send each answer once", async (t) => {
  const responses: unknown[] = []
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
            "choose meaning": {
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
          },
        }
      if (method === "tasks/update") {
        responses.push(params.inputResponses)
        return {}
      }
    }),
  )
  const ctx = context({ servers: { research: { url } } })
  t.after(await ctx.load(tasks))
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
  const reply = { sessionID, handle, formID: selected.form.id, answer: { meaning: "programming" } }
  assert.deepEqual((await ctx.rpc<PendingForms>("pending", { sessionID: "ses_other" })).forms, [])
  await ctx.rpc("reply", { ...reply, sessionID: "ses_other" })
  await assert.rejects(ctx.rpc("reply", { ...reply, answer: { meaning: "invalid" } }), /does not match/)
  assert.deepEqual(responses, [])
  await Promise.all([ctx.rpc("reply", reply), ctx.rpc("reply", reply)])
  assert.deepEqual(responses, [{ "choose meaning": { action: "accept", content: { meaning: "programming" } } }])
  assert.deepEqual((await pending()).forms, [])
})

import assert from "node:assert/strict"
import { test } from "node:test"
import tasks from "../src/tasks.ts"
import type { Json } from "../src/shared/types.ts"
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

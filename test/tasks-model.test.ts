import assert from "node:assert/strict"
import { test } from "node:test"
import { questionForm } from "../src/tasks/choices.ts"
import type { TaskForm } from "../src/tasks/shared.ts"

const labels = { yes: "Yes", no: "No" }

test("generation is rechecked after pending revalidation and before reply", async () => {
  const modelURL = process.env.TEST_TASK_MODEL ?? new URL("../src/tasks/gui/model.ts", import.meta.url).href
  const [{ createModel }, { HostError }] = await Promise.all([
    import(modelURL),
    import(new URL("./client.ts", modelURL).href),
  ])
  const form: TaskForm = {
    id: "frm_fixture",
    title: "Task needs input",
    fields: [{ key: "notify", type: "boolean", required: true }],
    metadata: { source: "mcp-tasks", kind: "mcp-elicitation", task: "task-fixture", message: "Notify?" },
  }
  const wanted = { forms: [{ handle: "task-fixture", form }], checking: [] }
  const detail = {
    ...questionForm(form, labels),
    sessionID: "ses_view",
    state: { status: "answered", answer: { notify: "false" } },
  }
  const session = { id: "ses_view", serverId: "local", directory: "/project" }
  const replies: unknown[] = []
  const tasks = new Set<Promise<unknown>>()
  const errors: unknown[] = []
  const previousTask = (globalThis as any).task
  ;(globalThis as any).task = {
    spawn(callback: () => unknown) {
      const running = (async () => {
        try {
          await callback()
        } catch (error) {
          errors.push(error)
        }
      })()
      tasks.add(running)
      void running.finally(() => tasks.delete(running))
      return { cancel() {} }
    },
  }
  const flush = async () => {
    for (let index = 0; index < 100; index++) {
      await new Promise<void>((resolve) => setImmediate(resolve))
      if (tasks.size === 0) {
        if (errors.length) throw errors[0]
        return
      }
    }
    throw new Error("Model tasks did not settle")
  }

  try {
    let pendingCalls = 0
    let model: any
    const client = {
      async list() {
        return []
      },
      async forms() {
        return []
      },
      async create() {
        throw new HostError("conflict", { ok: false, status: 409, text: "" }, {})
      },
      async form() {
        return detail
      },
      async reply(...args: unknown[]) {
        replies.push(args)
      },
      // Deliberately return the exact native promise. The nested microtask
      // runs after stillWanted's current() check but before sync() resumes.
      pending() {
        pendingCalls++
        if (pendingCalls !== 2) return Promise.resolve(wanted)
        const pending = Promise.resolve(wanted)
        pending.then(() => queueMicrotask(() => model.setActive(false)))
        return pending
      },
    }
    const ctx = {
      CreateSignal: () => ({ Fire() {}, Version: () => 0 }),
      Disposing: { Connect() {} },
    }
    const services = {
      Server: { IsLive: () => true },
      Servers: { List: () => [], Health: () => null },
      Sessions: { Get: () => session },
      Layout: { Focus() {} },
      Toast: { Error() {} },
      I18n: { T: (key: string) => (key === "tasks.yes" ? "Yes" : "No") },
    }
    model = createModel(ctx, services, session, client)
    model.setActive(true)
    await flush()

    assert.equal(model.active, false)
    assert.equal(pendingCalls, 2)
    assert.equal(replies.length, 0, "stale answer crossed the generation boundary")
  } finally {
    if (previousTask === undefined) delete (globalThis as any).task
    else (globalThis as any).task = previousTask
  }
})

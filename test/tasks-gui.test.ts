import assert from "node:assert/strict"
import { test } from "node:test"
import { questionForm } from "../src/tasks/choices.ts"
import type { TaskForm, TaskSummary } from "../src/tasks/shared.ts"
import {
  buttons,
  data,
  desktopHost,
  failure,
  output,
  session,
  textContent,
  type DesktopHost,
  type MockResponse,
} from "./fixtures/psychoscript-host.ts"

const labels = { yes: "Yes", no: "No" }
const plain = (value: unknown) => JSON.parse(JSON.stringify(value))
const noContent = (): MockResponse => ({ ok: true, status: 204, text: "" })
const missingSession = (sessionID: string) => ({
  _tag: "SessionNotFoundError",
  sessionID,
  message: `Session not found: ${sessionID}`,
})
const original = (): TaskForm => ({
  id: "frm_fixture",
  title: "Task needs input",
  fields: [{ key: "notify", type: "boolean", required: true }],
  metadata: {
    source: "mcp-tasks",
    kind: "mcp-elicitation",
    task: "task-fixture",
    message: "Send a notification?",
  },
})
const summary = (): TaskSummary => ({
  handle: "task-fixture",
  server: "review",
  tool: "report",
  status: "input_required",
  forms: 1,
})
const presented = (form = original()) => ({
  ...questionForm(form, labels),
  sessionID: "ses_view",
  state: { status: "pending" },
})

function nativeForms(host: DesktopHost, forms = new Map<string, any>()) {
  let createAttempts = 0
  let deleteAttempts = 0
  host.requestHandler = async (method, path, body) => {
    const match = /^\/api\/session\/([^/]+)\/form(?:\/([^/]+))?$/.exec(path)
    if (!match) throw new Error(`Unexpected native form path: ${method} ${path}`)
    const sessionID = decodeURIComponent(match[1])
    const formID = match[2] ? decodeURIComponent(match[2]) : undefined
    if (method === "GET" && !formID)
      return data([...forms.values()].filter((form) => form.sessionID === sessionID && form.state.status === "pending"))
    if (method === "POST" && !formID) {
      createAttempts++
      const value = { ...(body as any), sessionID, state: { status: "pending" } }
      if (forms.has(value.id)) return failure(409, { _tag: "ConflictError", message: "Form already exists" })
      forms.set(value.id, value)
      return data(value)
    }
    const form = formID ? forms.get(formID) : undefined
    if (!form || form.sessionID !== sessionID)
      return failure(404, { _tag: "FormNotFoundError", id: formID, message: "Form not found" })
    if (method === "GET" && formID) return data(form)
    if (method === "DELETE" && formID) {
      deleteAttempts++
      if (form.state.status !== "pending")
        return failure(409, { _tag: "FormAlreadySettledError", id: formID, message: "Already settled" })
      form.state = { status: "cancelled" }
      return noContent()
    }
    throw new Error(`Unexpected native form request: ${method} ${path}`)
  }
  return {
    forms,
    get createAttempts() {
      return createAttempts
    },
    get deleteAttempts() {
      return deleteAttempts
    },
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

test("built Psychoscript panel routes by server/location, renders tasks, focuses questions and cancels", async () => {
  const host = await desktopHost()
  const current = host.addSession(session("ses_view", "remote", "/work"), true)
  const empty = host.addSession(session("ses_empty", "remote", "/work"))
  const native = nativeForms(host)
  let cancellationRequested = false
  host.rpcHandler = async (method, input, options) => {
    assert.equal(options.server, "remote")
    assert.equal(options.directory, "/work")
    if (method === "pending")
      return output(
        input.sessionID === "ses_view"
          ? { forms: [{ handle: "task-fixture", form: original() }], checking: [] }
          : { forms: [], checking: [] },
      )
    if (method === "list")
      return output({
        tasks:
          input.sessionID === "ses_view"
            ? [{ ...summary(), ...(cancellationRequested ? { cancellationRequested: true } : {}) }]
            : [],
      })
    if (method === "cancel") {
      assert.deepEqual(plain(input), { sessionID: "ses_view", handle: "task-fixture" })
      cancellationRequested = true
      return output({})
    }
    throw new Error(`Unexpected RPC: ${method}`)
  }

  host.setup()
  await host.flush()

  assert.equal(host.contributions.commands[0].id, "tasks.open")
  assert.equal(host.contributions.panels[0].id, "tasks")
  const launchers = [
    ...host.contributions.panels.filter((panel) => panel.launcher !== false),
    ...host.contributions.menus.filter((item) => item.menu === "session.panel"),
  ]
  assert.equal(launchers.length, 1, "Tasks panel must have exactly one launcher")
  assert.equal(launchers[0].title, "MCP Tasks")
  assert.equal(launchers[0].description, "Inspect durable MCP tasks and answer their pending questions")
  assert.equal(native.createAttempts, 1)
  const created = native.forms.get("frm_fixture")
  assert.equal(created.metadata.kind, "question")
  assert.equal(created.metadata.closedChoices, true)
  assert.deepEqual(plain(created.fields[0].options), [
    { value: "true", label: "Yes" },
    { value: "false", label: "No" },
  ])
  assert.equal(created.fields[0].custom, false)
  assert.ok(host.requests.length > 0)
  for (const request of host.requests) {
    assert.equal(request.options.server, "remote")
    assert.equal(request.options.directory, "/work")
    assert.equal(request.options.timeout, 15)
  }
  assert.ok(host.rpcCalls.every((call) => call.id === "mcp-tasks"))

  const panel = host.render()
  assert.match(textContent(panel), /review: report/)
  assert.match(textContent(panel), /input required/)
  assert.match(textContent(panel), /Go to questions \(1\)/)
  await host.press(buttons(panel, "Go to questions (1)")[0])
  assert.deepEqual(host.focus, ["q-options-0"])
  await host.press(buttons(panel, "Request cancellation")[0])
  assert.equal(cancellationRequested, true)
  assert.match(textContent(host.render()), /Cancellation requested/)

  await host.route(empty)
  assert.match(textContent(host.render()), /No MCP tasks in this session\./)
  assert.equal(buttons(host.render(), "Request cancellation").length, 0)
  await host.route(current)
  assert.equal(native.createAttempts, 1, "restoring a window duplicated the native form")
  await host.dispose()
  assert.equal(host.intervals.size, 0)
})

test("a server-delivered Tasks panel starts and follows task and form events on its own server", async () => {
  const host = await desktopHost({}, "remote")
  host.addSession(session("ses_view", "remote", "/work"), true)
  host.setup()
  await host.flush()

  const pending = () => host.rpcCalls.filter((call) => call.method === "pending").length
  assert.equal(pending(), 1)
  await host.emit("rpc.mcp-tasks.changed", { sessionID: "ses_view" }, "remote", "/work")
  assert.equal(pending(), 2)
  await host.emit("form.created", { form: { sessionID: "ses_view" } }, "remote", "/work")
  assert.equal(pending(), 3)
  await host.emit("form.replied", { sessionID: "ses_view" }, "local", "/work")
  await host.emit("rpc.mcp-tasks.changed", { sessionID: "ses_view" }, "remote", "/other")
  assert.equal(pending(), 3)
  assert.equal(host.requests.length, 3)
  for (const { options } of [...host.rpcCalls, ...host.requests]) {
    assert.equal(options.server, "remote")
    assert.equal(options.directory, "/work")
  }
  await host.dispose()
})

test("switching servers with the same session ID and directory changes task and form targets", async () => {
  const host = await desktopHost()
  const local = host.addSession(session("ses_view"), true)
  const remote = host.addSession(session("ses_view", "remote"))
  host.setup()
  await host.flush()

  for (const target of [remote, local]) {
    host.rpcCalls.length = 0
    host.requests.length = 0
    await host.route(target)
    await host.fireIntervals()
    assert.ok(host.rpcCalls.some((call) => call.method === "pending"))
    assert.ok(host.requests.length > 0)
    for (const { options } of [...host.rpcCalls, ...host.requests]) assert.equal(options.server, target.serverId)
  }
  await host.dispose()
})

test("Tasks opt-out withdraws the entire GUI before services or timers start", async () => {
  const host = await desktopHost({ tasks: false })
  host.addSession(session("ses_view"), true)
  host.setup()
  await host.flush()
  assert.deepEqual(host.serviceCalls, [])
  assert.equal(host.contributions.commands.length, 0)
  assert.equal(host.contributions.panels.length, 0)
  assert.equal(host.contributions.menus.length, 0)
  assert.equal(host.intervals.size, 0)
  assert.equal(host.requests.length, 0)
  assert.equal(host.rpcCalls.length, 0)
})

test("offline fixtures do not issue requests or raise sync toasts", async () => {
  const host = await desktopHost()
  host.live = false
  host.addSession(session("ses_view"), true)
  host.setup()
  await host.flush()
  assert.equal(host.requests.length, 0)
  assert.equal(host.rpcCalls.length, 0)
  assert.equal(host.toasts.length, 0)
  assert.match(textContent(host.render()), /Server is not connected\./)
  await host.connected(true)
  assert.ok(host.rpcCalls.length >= 2, "reconnect did not refresh list and pending forms")
  await host.dispose()
})

for (const scenario of ["answered-false", "dismissed"] as const) {
  test(`native form ${scenario}: competing-window settlement is forwarded once with the correct discriminator`, async () => {
    const host = await desktopHost()
    host.addSession(session("ses_view"), true)
    const form = original()
    const detail = {
      ...questionForm(form, labels),
      sessionID: "ses_view",
      state:
        scenario === "answered-false" ? { status: "answered", answer: { notify: "false" } } : { status: "cancelled" },
    }
    let createAttempts = 0
    let forwarded = false
    const replies: any[] = []
    host.requestHandler = async (method, path) => {
      if (method === "GET" && path === "/api/session/ses_view/form") return data([])
      if (method === "POST" && path === "/api/session/ses_view/form") {
        createAttempts++
        return failure(409, { _tag: "ConflictError", message: "Another window created it" })
      }
      if (method === "GET" && path === "/api/session/ses_view/form/frm_fixture") return data(detail)
      throw new Error(`Unexpected request: ${method} ${path}`)
    }
    host.rpcHandler = async (method, input) => {
      if (method === "list") return output({ tasks: [] })
      if (method === "pending")
        return output(
          forwarded ? { forms: [], checking: [] } : { forms: [{ handle: "task-fixture", form }], checking: [] },
        )
      if (method === "reply") {
        replies.push(input)
        forwarded = true
        return output({})
      }
      throw new Error(`Unexpected RPC: ${method}`)
    }

    host.setup()
    await host.flush()
    assert.equal(createAttempts, 1)
    assert.equal(replies.length, 1)
    assert.equal(replies[0].sessionID, "ses_view")
    assert.equal(replies[0].handle, "task-fixture")
    assert.equal(replies[0].formID, "frm_fixture")
    if (scenario === "answered-false") assert.deepEqual(plain(replies[0].answer), { notify: false })
    else assert.equal(Object.hasOwn(replies[0], "answer"), false, "dismissal became an answer")

    await host.emit(
      scenario === "answered-false" ? "form.replied" : "form.cancelled",
      scenario === "answered-false"
        ? { sessionID: "ses_view", id: "frm_fixture", answer: { notify: "false" } }
        : { sessionID: "ses_view", id: "frm_fixture" },
    )
    assert.equal(replies.length, 1)
    assert.equal(createAttempts, 1)
    await host.dispose()
  })
}

test("stale form ownership fails closed, then a bounded retry adopts the corrected form", async () => {
  const host = await desktopHost()
  host.addSession(session("ses_view"), true)
  const row = { ...presented(), metadata: { ...presented().metadata, task: "another-task" } }
  const native = nativeForms(host, new Map([[row.id, row]]))
  const replies: unknown[] = []
  host.rpcHandler = async (method, input) => {
    if (method === "list") return output({ tasks: [] })
    if (method === "pending") return output({ forms: [{ handle: "task-fixture", form: original() }], checking: [] })
    if (method === "reply") {
      replies.push(input)
      return output({})
    }
    throw new Error(`Unexpected RPC: ${method}`)
  }

  host.setup()
  await host.flush()
  assert.equal(host.toasts.length, 1)
  assert.match(host.toasts[0].description ?? "", /not owned by MCP task task-fixture/)
  assert.equal(native.createAttempts, 0)
  assert.equal(native.deleteAttempts, 0)
  assert.equal(replies.length, 0)
  assert.equal([...host.timeouts.values()][0]?.ms, 3000)

  native.forms.set(row.id, { ...row, metadata: { ...row.metadata, task: "task-fixture" } })
  await host.runNextTimeout()
  assert.equal(host.toasts.length, 1, "retry repeated the same toast")
  assert.equal(host.timeouts.size, 0)
  assert.equal(native.createAttempts, 0)
  assert.equal(native.deleteAttempts, 0)
  assert.equal(replies.length, 0)
  await host.dispose()
})

test("stale cleanup re-reads pending state and does not cancel a newly wanted form", async () => {
  const host = await desktopHost()
  host.addSession(session("ses_view"), true)
  const row = presented()
  const native = nativeForms(host, new Map([[row.id, row]]))
  let pendingCalls = 0
  host.rpcHandler = async (method) => {
    if (method === "list") return output({ tasks: [] })
    if (method === "pending") {
      pendingCalls++
      return output(
        pendingCalls === 1
          ? { forms: [], checking: [] }
          : { forms: [{ handle: "task-fixture", form: original() }], checking: [] },
      )
    }
    throw new Error(`Unexpected RPC: ${method}`)
  }

  host.setup()
  await host.flush()
  assert.equal(pendingCalls, 2)
  assert.equal(native.deleteAttempts, 0)
  assert.equal(row.state.status, "pending")
  await host.dispose()
})

test("a new session can reach the Tasks GUI before the server creates it", async () => {
  const host = await desktopHost({}, "remote")
  const current = host.addSession(session("ses_view", "remote"), true)
  host.requestHandler = async () => failure(404, missingSession(current.id))
  host.setup()
  await host.flush()

  assert.deepEqual(
    host.requests.map(({ method, path }) => [method, path]),
    [["GET", "/api/session/ses_view/form"]],
  )
  assert.deepEqual(host.toasts, [])
  assert.equal([...host.timeouts.values()][0]?.ms, 3000)

  const native = nativeForms(host)
  host.rpcHandler = async (method) =>
    method === "list"
      ? output({ tasks: [summary()] })
      : output({ forms: [{ handle: "task-fixture", form: original() }], checking: [] })
  await host.runNextTimeout()
  assert.equal(native.createAttempts, 1)
  assert.equal(native.forms.get("frm_fixture").sessionID, current.id)
  assert.equal(host.timeouts.size, 0)
  assert.deepEqual(host.toasts, [])

  host.requestHandler = async () => failure(404, missingSession(current.id))
  await host.fireIntervals()
  assert.equal(host.toasts.length, 1, "an established session disappeared without warning")
  await host.dispose()
})

test("a session still missing on retry warns once and keeps backing off", async () => {
  const host = await desktopHost()
  const current = host.addSession(session("ses_view"), true)
  host.requestHandler = async () => failure(404, { error: missingSession(current.id) })
  host.setup()
  await host.flush()
  assert.equal(host.toasts.length, 0)
  await host.runNextTimeout()
  assert.equal(host.toasts.length, 1)
  assert.match(host.toasts[0].description ?? "", /Session not found: ses_view/)
  assert.equal([...host.timeouts.values()][0]?.ms, 6000)
  await host.runNextTimeout()
  assert.equal(host.toasts.length, 1)
  await host.dispose()
})

test("unrelated form-list failures still warn on the first attempt", async () => {
  for (const response of [
    failure(404, missingSession("ses_other")),
    failure(404, { _tag: "LocationNotFoundError", message: "Session not found: ses_view" }),
    failure(500, missingSession("ses_view")),
  ]) {
    const host = await desktopHost()
    host.addSession(session("ses_view"), true)
    host.requestHandler = async () => response
    host.setup()
    await host.flush()
    assert.equal(host.toasts.length, 1, response.text)
    await host.dispose()
  }
})

test("form sync retries with capped backoff and one toast per failure streak", async () => {
  const host = await desktopHost()
  host.addSession(session("ses_view"), true)
  let failing = true
  let pendingCalls = 0
  host.rpcHandler = async (method) => {
    if (method === "list") return output({ tasks: [] })
    if (method === "pending") {
      pendingCalls++
      if (failing) return failure(500, { type: "rpc.internal", message: "boom" })
      return output({ forms: [], checking: [] })
    }
    throw new Error(`Unexpected RPC: ${method}`)
  }

  host.setup()
  await host.flush()
  const delays = [[...host.timeouts.values()][0]?.ms]
  const beforeAutomaticRefreshes = pendingCalls
  await host.fireIntervals()
  assert.equal([...host.timeouts.values()][0]?.ms, 3000, "poll erased the pending backoff")
  assert.equal(pendingCalls, beforeAutomaticRefreshes, "poll started an early sync")
  await host.emit("rpc.mcp-tasks.changed", { sessionID: "ses_view" })
  assert.equal([...host.timeouts.values()][0]?.ms, 3000, "event erased the pending backoff")
  assert.equal(pendingCalls, beforeAutomaticRefreshes, "event started an early sync")
  for (let index = 0; index < 5; index++) {
    await host.runNextTimeout()
    delays.push([...host.timeouts.values()][0]?.ms)
  }
  assert.deepEqual(delays, [3000, 6000, 12000, 24000, 30000, 30000])
  assert.equal(host.toasts.length, 1)
  failing = false
  await host.runNextTimeout()
  assert.equal(host.timeouts.size, 0)
  assert.equal(host.toasts.length, 1)
  await host.dispose()
})

test("session switch invalidates in-flight list and form work from the old location", async () => {
  const host = await desktopHost()
  const oldSession = host.addSession(session("ses_old", "remote", "/old"), true)
  const newSession = host.addSession(session("ses_new", "remote", "/new"))
  const oldList = deferred<MockResponse>()
  const oldPending = deferred<MockResponse>()
  host.rpcHandler = async (method, input) => {
    if (input.sessionID === "ses_old") {
      if (method === "list") return oldList.promise
      if (method === "pending") return oldPending.promise
    }
    if (method === "list") return output({ tasks: [] })
    if (method === "pending") return output({ forms: [], checking: [] })
    throw new Error(`Unexpected RPC: ${method}`)
  }
  host.requestHandler = async (method, path) => {
    if (path.includes("ses_old")) throw new Error("stale session reached native forms")
    if (method === "GET" && path === "/api/session/ses_new/form") return data([])
    throw new Error(`Unexpected request: ${method} ${path}`)
  }

  host.setup()
  await host.route(newSession, false)
  oldList.resolve(output({ tasks: [summary()] }))
  oldPending.resolve(output({ forms: [{ handle: "task-fixture", form: original() }], checking: [] }))
  await host.flush()

  assert.match(textContent(host.render()), /No MCP tasks in this session\./)
  assert.equal(
    host.requests.some((request) => request.path.includes("ses_old")),
    false,
  )
  assert.equal(
    host.rpcCalls.some((call) => call.method === "reply" || call.method === "cancel"),
    false,
  )
  assert.ok(oldSession)
  await host.dispose()
})

test("reactivation resets the failure streak and restores a fresh toast and backoff", async () => {
  const host = await desktopHost()
  const current = host.addSession(session("ses_view"), true)
  const other = host.addSession(session("ses_other"))
  host.rpcHandler = async (method, input) => {
    if (method === "list") return output({ tasks: [] })
    if (method === "pending" && input.sessionID === "ses_view")
      return failure(500, { type: "rpc.internal", message: "boom" })
    if (method === "pending") return output({ forms: [], checking: [] })
    throw new Error(`Unexpected RPC: ${method}`)
  }

  host.setup()
  await host.flush()
  assert.equal(host.toasts.length, 1)
  await host.runNextTimeout()
  assert.equal(host.toasts.length, 1)
  assert.equal([...host.timeouts.values()][0]?.ms, 6000)

  await host.route(other)
  assert.equal(host.timeouts.size, 0)
  await host.route(current)
  assert.equal(host.toasts.length, 2, "reactivation retained the old warning state")
  assert.equal([...host.timeouts.values()][0]?.ms, 3000, "reactivation retained the old backoff")
  await host.dispose()
})

test("open command refreshes list, pending forms and native forms exactly once", async () => {
  const host = await desktopHost()
  host.addSession(session("ses_view"), true)
  host.setup()
  await host.flush()
  const count = (method: string) => host.rpcCalls.filter((call) => call.method === method).length
  const before = { list: count("list"), pending: count("pending"), forms: host.requests.length }

  await host.contributions.commands[0].run()
  await host.flush()
  assert.equal(count("list"), before.list + 1)
  assert.equal(count("pending"), before.pending + 1)
  assert.equal(host.requests.length, before.forms + 1)
  assert.equal(host.opened.length, 1)
  await host.dispose()
})

test("polling keeps the routed model through transient session-list omissions", async () => {
  const host = await desktopHost()
  const current = host.addSession(session("ses_view"), true)
  host.setup()
  await host.flush()
  const pending = () => host.rpcCalls.filter((call) => call.method === "pending").length
  const before = pending()

  host.sessions.splice(host.sessions.indexOf(current), 1)
  await host.fireIntervals()
  assert.equal(pending(), before + 1, "routed model was pruned during a transient omission")
  host.sessions.push(current)
  await host.fireIntervals()
  assert.equal(pending(), before + 2, "routed model did not resume after the session reappeared")
  await host.dispose()
})

import * as solid from "solid-js"
import * as web from "solid-js/web"
import type { JSX } from "solid-js"
import type { TaskForm } from "../../src/tasks/rpc.ts"

// Desktop loads one CommonJS bundle, sharing its own Solid runtime. Exercise
// that built artifact, not a second copy of the renderer compiled for this test.
export async function mount() {
  const code = await (await fetch("/plugin.cjs")).text()
  const exports: { default?: { setup(ctx: unknown): void; i18n?: { en: Record<string, string> } } } = {}
  const Style = Symbol("style")
  const Command = Symbol("command")
  const MenuItem = Symbol("menu-item")
  const Panel = Symbol("panel")
  const modules: Record<string, unknown> = {
    "solid-js": solid,
    "solid-js/web": web,
    "@opencode/plugin/gui": { Style, Command, MenuItem, Panel, Plugin: { define: (v: unknown) => v } },
  }
  new Function("exports", "require", code)(exports, (name: string) => {
    if (!(name in modules)) throw new Error(name)
    return modules[name]
  })
  const form: TaskForm = {
    id: "frm_fixture",
    title: "Task needs input",
    fields: [{ key: "notify", type: "boolean", required: true }],
    metadata: { source: "mcp-tasks", kind: "mcp-elicitation", message: "Send a notification?" },
  }
  const [forms, setForms] = solid.createSignal<TaskForm[]>([])
  let presented: TaskForm
  let replied = false
  const native = {
    list: async () => forms(),
    create: async (question: TaskForm) => {
      presented = question
      document.body.dataset.taskForm = JSON.stringify(question)
      setForms([question])
    },
    get: async () => ({ ...presented, state: { status: "answered", answer: { notify: "false" } } }),
  }
  document.addEventListener("fixture-answer", () => setForms([]), { once: true })
  const taskRpc = {
    pending: async () => ({ forms: replied ? [] : [{ form, handle: "task-fixture" }], checking: [] }),
    reply: async (input: unknown) => {
      replied = true
      document.body.dataset.taskReply = JSON.stringify(input)
      return {}
    },
    list: async ({ sessionID }: { sessionID: string }) => ({
      tasks:
        sessionID === "ses_view"
          ? [
              {
                handle: "task-fixture",
                server: "review",
                tool: "report",
                status: "input_required",
                forms: 1,
              },
            ]
          : [],
    }),
    cancel: async (input: unknown) => {
      document.body.dataset.taskCancel = JSON.stringify(input)
      return {}
    },
    events: { on: () => () => {} },
  }
  const session = {
    id: "ses_view",
    key: "fixture\nses_view",
    location: { directory: "/project" },
    server: {
      connected: true,
      data: { session: { form: { list: forms } } },
      client: {
        session: { form: native },
        rpc: ({ id }: { id: string }) => {
          if (id === "mcp-tasks") return taskRpc
          throw new Error(`Unexpected RPC: ${id}`)
        },
      },
    },
  }
  const otherSession = { ...session, id: "ses_empty", key: "fixture\nses_empty" }
  const [activeSession, setActiveSession] = solid.createSignal(session)
  document.addEventListener("fixture-switch-session", () => {
    setActiveSession((current) => (current === session ? otherSession : session))
  })
  const plugin = exports.default!
  solid.createRoot(() =>
    plugin.setup({
      options: new URLSearchParams(location.search).get("disable") === "tasks" ? { tasks: false } : {},
      signal: new AbortController().signal,
      sessions: { current: activeSession },
      t: (key: string) => plugin.i18n?.en[key] ?? key,
      add: (token: symbol, value: { render: (props: unknown) => JSX.Element }) => {
        if (token === Style) document.body.dataset.taskStyle = "true"
        if (token === Panel)
          web.render(
            () =>
              value.render({
                tab: { id: "tasks", title: "MCP Tasks" },
                get session() {
                  return activeSession()
                },
                screen: {},
              }),
            document.body,
          )
      },
    }),
  )
  document.body.dataset.ready = "true"
}
void mount()

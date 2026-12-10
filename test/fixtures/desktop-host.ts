import * as solid from "solid-js"
import * as web from "solid-js/web"
import type { JSX } from "solid-js"
import type { TaskForm } from "../../src/tasks/rpc.ts"

// Desktop loads one CommonJS bundle, sharing its own Solid runtime. Exercise
// that built artifact, not a second copy of the renderer compiled for this test.
export async function mount() {
  const code = await (await fetch("/plugin.cjs")).text()
  const view = await (await fetch("/view.html")).text()
  const exports: { default?: { setup(ctx: unknown): void; i18n?: { en: Record<string, string> } } } = {}
  const CodeBlock = Symbol("code-block")
  const Style = Symbol("style")
  const Command = Symbol("command")
  const MenuItem = Symbol("menu-item")
  const Panel = Symbol("panel")
  const modules: Record<string, unknown> = {
    "solid-js": solid,
    "solid-js/web": web,
    "@opencode/plugin/gui": { CodeBlock, Style, Command, MenuItem, Panel, Plugin: { define: (v: unknown) => v } },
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
  const appRpc = {
    view: async () => ({
      html: view,
      title: "Fixture App",
      args: { year: 2026 },
      result: { content: [{ type: "text", text: "Chart ready" }] },
    }),
    call: async ({ name }: { name: string }) => ({ content: [{ type: "text", text: `${name} OK` }] }),
    tools: async () => ({ tools: [] }),
    views: async ({ sessionID }: { sessionID: string }) => ({
      views:
        sessionID === "ses_view"
          ? [{ handle: "01234567-aaaa-4444-8888-000000000000", title: "Fixture App", createdAt: 1 }]
          : [],
    }),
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
          if (id === "mcp-apps") return appRpc
          throw new Error(`Unexpected RPC: ${id}`)
        },
      },
    },
  }
  const props = { language: "mcp-app", code: "01234567-aaaa-4444-8888-000000000000", session }
  const otherSession = { ...session, id: "ses_empty", key: "fixture\nses_empty" }
  const [activeSession, setActiveSession] = solid.createSignal(session)
  const timeline = document.createElement("section")
  const placeholder = document.createComment("timeline")
  document.body.append(timeline, placeholder)
  document.addEventListener("fixture-switch-session", () => {
    if (activeSession() === session) {
      timeline.remove()
      setActiveSession(otherSession)
    } else {
      placeholder.before(timeline)
      setActiveSession(session)
    }
  })
  const params = new URLSearchParams(location.search)
  const disabled = params.get("disable")
  let panel: ((p: unknown) => JSX.Element) | undefined
  const plugin = exports.default!
  solid.createRoot(() =>
    plugin.setup({
      options: disabled ? { [disabled]: false } : {},
      signal: new AbortController().signal,
      sessions: { current: activeSession },
      t: (key: string) => plugin.i18n?.en[key] ?? key,
      add: (token: symbol, block: unknown) => {
        const value = block as { id?: string; render: (p: never) => JSX.Element }
        if (token === CodeBlock && !params.get("panel")) web.render(() => value.render(props as never), timeline)
        if (token === Style) document.body.dataset.taskStyle = "true"
        if (token === Panel && value.id === (params.get("panel") ?? "apps"))
          panel = value.render as (p: unknown) => JSX.Element
      },
    }),
  )
  const panelID = params.get("panel")
  if (panelID && panel)
    web.render(
      () =>
        panel!({
          tab: { id: panelID, title: panelID === "apps" ? "MCP Apps" : "MCP Tasks" },
          get session() {
            return activeSession()
          },
          screen: {},
        }),
      document.body,
    )
}
void mount()

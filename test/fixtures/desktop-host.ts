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
  const modules: Record<string, unknown> = {
    "solid-js": solid,
    "solid-js/web": web,
    "@opencode/plugin/gui": { CodeBlock, Style, Plugin: { define: (v: unknown) => v } },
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
  }
  const session = {
    id: "ses_view",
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
  const disabled = new URLSearchParams(location.search).get("disable")
  const plugin = exports.default!
  solid.createRoot(() =>
    plugin.setup({
      options: disabled ? { [disabled]: false } : {},
      signal: new AbortController().signal,
      sessions: { current: () => session },
      t: (key: string) => plugin.i18n?.en[key] ?? key,
      add: (token: symbol, block: { render(p: typeof props): JSX.Element }) => {
        if (token === CodeBlock) web.render(() => block.render(props), document.body)
        if (token === Style) document.body.dataset.taskStyle = "true"
      },
    }),
  )
}
void mount()

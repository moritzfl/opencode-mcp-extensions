import * as solid from "solid-js"
import * as web from "solid-js/web"
import type { JSX } from "solid-js"

// Desktop loads one CommonJS bundle, sharing its own Solid runtime. Exercise
// that built artifact, not a second copy of the renderer compiled for this test.
export async function mount() {
  const code = await (await fetch("/plugin.cjs")).text()
  const view = await (await fetch("/view.html")).text()
  const exports: { default?: { setup(ctx: unknown): void } } = {}
  const modules: Record<string, unknown> = {
    "solid-js": solid,
    "solid-js/web": web,
    "@opencode/plugin/gui": { CodeBlock: Symbol("code-block"), Plugin: { define: (v: unknown) => v } },
  }
  new Function("exports", "require", code)(exports, (name: string) => {
    if (!(name in modules)) throw new Error(name)
    return modules[name]
  })
  const session = {
    id: "ses_view",
    location: { directory: "/project" },
    server: {
      client: {
        rpc: () => ({
          view: async () => ({
            html: view,
            title: "Fixture App",
            args: { year: 2026 },
            result: { content: [{ type: "text", text: "Chart ready" }] },
          }),
          call: async ({ name }: { name: string }) => ({ content: [{ type: "text", text: `${name} OK` }] }),
          tools: async () => ({ tools: [] }),
        }),
      },
    },
  }
  const props = { language: "mcp-app", code: "01234567-aaaa-4444-8888-000000000000", session }
  exports.default!.setup({
    add: (_: unknown, block: { render(p: typeof props): JSX.Element }) => {
      web.render(() => block.render(props), document.body)
    },
  })
}
void mount()

/** @jsxImportSource solid-js */
import { CodeBlock, Command, MenuItem, Panel, Plugin, type CodeBlockProps, type PanelProps } from "@opencode/plugin/gui"
import { createEffect, createSignal, For, onCleanup, Show } from "solid-js"
import { Apps, type AppView } from "./rpc.ts"
import { mountFrame } from "./frame.ts"
import type { CallToolResult, ListToolsResult } from "@modelcontextprotocol/client"

type Session = NonNullable<CodeBlockProps["session"]>
type AppSummary = { handle: string; title: string; createdAt: number }

function AppFrame(props: { session: Session; handle: string; panel?: boolean }) {
  const [error, setError] = createSignal("")
  let frame!: HTMLIFrameElement
  createEffect(() => {
    const session = props.session
    const location = session.location
    const handle = props.handle
    if (!handle || !location) return
    const rpc = session.server.client.rpc(Apps)
    const controller = new AbortController()
    const options = { location, signal: controller.signal }
    const key = { sessionID: session.id, handle }
    let cleanup: undefined | (() => void)
    setError("")
    rpc
      .view(key, options)
      .then((view) => {
        if (controller.signal.aborted) return
        cleanup = mountFrame(
          frame,
          view as AppView,
          {
            call: async (name, args) => (await rpc.call({ ...key, name, arguments: args }, options)) as CallToolResult,
            tools: async () => (await rpc.tools(key, options)) as ListToolsResult,
          },
          (e: Error) => setError(e.message),
        )
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message)
      })
    onCleanup(() => {
      controller.abort()
      cleanup?.()
      frame.removeAttribute("src")
    })
  })
  return (
    <div style="display:flex;flex-direction:column;min-height:0;height:100%">
      <Show when={error()}>
        <p role="status">{error()}</p>
      </Show>
      <iframe
        ref={frame}
        title="MCP App"
        sandbox="allow-scripts"
        hidden={!!error()}
        style={{
          display: error() ? "none" : "block",
          width: "100%",
          height: props.panel ? "100%" : "320px",
          border: 0,
        }}
      />
    </div>
  )
}

function AppsPanel(props: PanelProps) {
  const [views, setViews] = createSignal<AppSummary[]>([])
  const [selected, setSelected] = createSignal("")
  const [error, setError] = createSignal("")
  const [loading, setLoading] = createSignal(false)
  createEffect(() => {
    const session = props.session
    const location = session.location
    setViews([])
    setSelected("")
    setError("")
    if (!location) return
    const rpc = session.server.client.rpc(Apps)
    const controller = new AbortController()
    const options = { location, signal: controller.signal }
    let revision = 0
    setLoading(true)
    async function refresh() {
      const current = ++revision
      try {
        const result = (await rpc.views({ sessionID: session.id }, options)) as { views: AppSummary[] }
        if (controller.signal.aborted || current !== revision) return
        setViews(result.views)
        setSelected((current) =>
          result.views.some((view) => view.handle === current) ? current : (result.views[0]?.handle ?? ""),
        )
        setError("")
      } catch (cause) {
        if (!controller.signal.aborted && current === revision)
          setError(cause instanceof Error ? cause.message : String(cause))
      } finally {
        if (!controller.signal.aborted && current === revision) setLoading(false)
      }
    }
    const off = rpc.events.on("changed", ({ data }) => {
      if ((data as { sessionID?: string }).sessionID === session.id) void refresh()
    })
    void refresh()
    onCleanup(() => {
      controller.abort()
      off()
    })
  })
  return (
    <div style="display:flex;flex-direction:column;height:100%;min-height:0;gap:8px">
      <Show when={error()}>
        <p role="status">{error()}</p>
      </Show>
      <Show
        when={views().length}
        fallback={
          <Show when={!error()}>
            <p style="padding:12px;opacity:.7">{loading() ? "Loading MCP Apps…" : "No MCP Apps in this session."}</p>
          </Show>
        }
      >
        <div style="display:flex;gap:6px;overflow-x:auto;padding-bottom:4px">
          <For each={views()}>
            {(view) => (
              <button
                type="button"
                aria-pressed={selected() === view.handle}
                onClick={() => setSelected(view.handle)}
                style={{
                  border: "1px solid color-mix(in srgb, currentColor 20%, transparent)",
                  "border-radius": "6px",
                  background:
                    selected() === view.handle ? "color-mix(in srgb, currentColor 12%, transparent)" : "transparent",
                  color: "inherit",
                  padding: "4px 8px",
                  "white-space": "nowrap",
                  cursor: "pointer",
                }}
              >
                {view.title}
              </button>
            )}
          </For>
        </div>
        <div style="flex:1;min-height:0">
          <AppFrame session={props.session} handle={selected()} panel />
        </div>
      </Show>
    </div>
  )
}

export default Plugin.define({
  setup(ctx) {
    const open = (session = ctx.sessions.current()) => {
      if (session) ctx.layout.open(`${ctx.id}:apps`, session)
    }
    ctx.add(Command, {
      id: "apps.open",
      title: "Open MCP Apps",
      description: "Show interactive views created in this session.",
      keywords: "mcp app ui panel",
      run: () => open(),
    })
    ctx.add(MenuItem, {
      menu: "session.panel",
      id: "apps.open",
      title: "MCP Apps",
      icon: "mcp",
      run: () => open(),
    })
    ctx.add(Panel, {
      id: "apps",
      region: "side",
      width: 460,
      list: ({ open }) => (open.includes("apps") ? [{ id: "apps", title: "MCP Apps", icon: "mcp" }] : []),
      render: (props) => <AppsPanel {...props} />,
    })
    ctx.add(CodeBlock, {
      languages: ["mcp-app"],
      render: (props) => {
        const handle = props.code.trim()
        if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(handle) || !props.session) return
        // Desktop can detach a cached timeline without disposing it. Its old
        // iframe loses its browsing context, so mount a new one on return.
        return (
          <Show when={props.session?.key === ctx.sessions.current()?.key && props.session}>
            {(session) => <AppFrame session={session()} handle={handle} />}
          </Show>
        )
      },
    })
  },
})

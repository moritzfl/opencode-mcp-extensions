/** @jsxImportSource solid-js */
import { CodeBlock, Plugin, type CodeBlockProps } from "@opencode/plugin/gui"
import { createEffect, createSignal, onCleanup, Show } from "solid-js"
import { Apps, type AppView } from "./rpc.ts"
import { mountFrame } from "./frame.ts"
import type { CallToolResult, ListToolsResult } from "@modelcontextprotocol/client"

function View(props: CodeBlockProps) {
  const [error, setError] = createSignal("")
  let frame!: HTMLIFrameElement
  createEffect(() => {
    const session = props.session
    const location = session?.location
    const handle = props.code.trim()
    if (!session || !location) return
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
    <div>
      <Show when={error()}>
        <p role="status">{error()}</p>
      </Show>
      <iframe
        ref={frame}
        title="MCP App"
        sandbox="allow-scripts"
        hidden={!!error()}
        style="width:100%;height:320px;border:0"
      />
    </div>
  )
}

export default Plugin.define({
  setup(ctx) {
    ctx.add(CodeBlock, {
      languages: ["mcp-app"],
      render: (props) =>
        /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(props.code.trim()) && props.session ? (
          <View {...props} />
        ) : undefined,
    })
  },
})

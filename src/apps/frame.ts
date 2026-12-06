import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge"
import type { AppView } from "./rpc.ts"
import type { CallToolResult, ListToolsResult } from "@modelcontextprotocol/client"
import { version } from "../shared/version.ts"
export interface ViewApi {
  call(name: string, args: Record<string, unknown>): Promise<CallToolResult>
  tools(): Promise<ListToolsResult>
}

// A build-time constant containing only the bundled trusted sandbox proxy.
declare const __MCP_SANDBOX_HTML__: string

export function mountFrame(frame: HTMLIFrameElement, view: AppView, api: ViewApi, onError: (error: Error) => void) {
  frame.setAttribute("sandbox", "allow-scripts")
  frame.setAttribute("referrerpolicy", "no-referrer")
  frame.setAttribute(
    "allow",
    "camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'",
  )
  frame.title = view.title
  const bridge = new AppBridge(
    null,
    { name: "OpenCode", version },
    { serverTools: {} },
    {
      hostContext: { platform: "desktop", displayMode: "inline", availableDisplayModes: ["inline"] },
    },
  )
  let closed = false
  const stop = () => {
    closed = true
    void bridge.close()
  }
  // A sandboxed document can still navigate its *own* frame. Never grant a
  // replacement document access to the previous App's tool channel.
  let loaded = false
  const onLoad = () => {
    if (loaded && !closed) {
      stop()
      onError(new Error("This App navigated away. Its tool connection was closed."))
    }
    loaded = true
  }
  bridge.oncalltool = async ({ name, arguments: input = {} }) => {
    if (closed) throw new Error("App connection closed.")
    return api.call(name, input)
  }
  bridge.setRequestHandler("tools/list", () => api.tools())
  bridge.onsandboxready = () => {
    if (!closed) void bridge.sendSandboxResourceReady({ html: view.html, csp: view.csp }).catch(onError)
  }
  bridge.onsizechange = ({ height }) => {
    if (typeof height === "number" && Number.isFinite(height))
      frame.style.height = `${Math.max(120, Math.min(900, height))}px`
  }
  bridge.oninitialized = async () => {
    await bridge.sendToolInput({ arguments: view.args })
    await bridge.sendToolResult(view.result)
  }
  bridge
    .connect(new PostMessageTransport(frame.contentWindow!, frame.contentWindow!))
    .then(() => {
      if (!closed) {
        frame.addEventListener("load", onLoad)
        // Sandboxed data: URLs trigger a Chromium origin check under Desktop's oc: scheme.
        frame.srcdoc = `<!doctype html><html lang="en" data-host-origin="${encodeURIComponent(location.origin)}">${__MCP_SANDBOX_HTML__}</html>`
      }
    })
    .catch((error) => {
      if (!closed) onError(error)
    })
  return () => {
    frame.removeEventListener("load", onLoad)
    stop()
  }
}

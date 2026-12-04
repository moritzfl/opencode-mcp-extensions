// Runs in the trusted outer frame, at a sandboxed origin distinct from
// Desktop. The untrusted resource runs in a second, script-only sandbox.
import { policy } from "./csp.ts"
const hostOrigin = decodeURIComponent(document.documentElement.dataset.hostOrigin!)
const upstreamOrigin = hostOrigin === "null" ? "*" : hostOrigin
const ready = "ui/notifications/sandbox-resource-ready"
let frame: HTMLIFrameElement | undefined

window.addEventListener("message", (event: MessageEvent) => {
  const data = event.data
  if (data?.jsonrpc !== "2.0") return
  const control = typeof data.method === "string" && data.method.startsWith("ui/notifications/sandbox-")
  if (event.source === window.parent && event.origin === hostOrigin) {
    if (data.method === ready && !frame && typeof data.params?.html === "string") {
      frame = document.createElement("iframe")
      frame.sandbox.add("allow-scripts")
      frame.title = "MCP App content"
      frame.referrerPolicy = "no-referrer"
      frame.style.cssText = "display:block;width:100%;height:100%;border:0"
      frame.srcdoc = `<!doctype html><meta http-equiv="Content-Security-Policy" content="${policy(data.params.csp)}">${data.params.html}`
      // A later navigation creates a different document at the same WindowProxy.
      frame.addEventListener(
        "load",
        () => {
          frame?.addEventListener(
            "load",
            () => {
              frame?.remove()
              frame = undefined
            },
            { once: true },
          )
        },
        { once: true },
      )
      document.body.appendChild(frame)
    } else if (!control) frame?.contentWindow?.postMessage(data, "*")
  } else if (frame && event.source === frame.contentWindow && event.origin === "null" && !control) {
    window.parent.postMessage(data, upstreamOrigin)
  }
})
window.parent.postMessage(
  { jsonrpc: "2.0", method: "ui/notifications/sandbox-proxy-ready", params: {} },
  upstreamOrigin,
)

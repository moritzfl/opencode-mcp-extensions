import type { Plugin } from "@opencode/plugin"

export type CheckStatus = "ok" | "warn" | "error"
export type Check = {
  extension: string
  server?: string
  stage: string
  status: CheckStatus
  message: string
}
export type Probe = {
  extension: string
  run(options: { live: boolean; signal: AbortSignal }): Promise<Check[]>
}

const key = Symbol.for("opencode-mcp-extensions.diagnostics")
const activeKey = Symbol.for("opencode-mcp-extensions.diagnostics-active")
const scopedKey = Symbol.for("opencode-mcp-extensions.diagnostics-scoped")
type DiagnosticsContext = Plugin.Context & {
  [key]?: Probe[]
  [activeKey]?: { entries: { probes: Probe[] }[] }
  [scopedKey]?: Probe[]
}

function currentProbes(ctx: Plugin.Context, create: boolean): Probe[] | undefined {
  const context = ctx as DiagnosticsContext
  if (context[scopedKey]) return context[scopedKey]
  const entries = context[activeKey]?.entries
  if (entries?.length) return entries[entries.length - 1].probes
  if (context[key]) return context[key]
  if (create) return (context[key] = [])
}

export function diagnostics(ctx: Plugin.Context): Probe[] {
  return currentProbes(ctx, false) ?? []
}

export function scopeDiagnostics(ctx: Plugin.Context, probes: Probe[]): Plugin.Context {
  const scoped: DiagnosticsContext = { ...ctx, [scopedKey]: probes }
  return scoped
}

export function activateDiagnostics(ctx: Plugin.Context, probes: Probe[]): () => void {
  const context = ctx as DiagnosticsContext
  const active = (context[activeKey] ??= { entries: [] })
  const entry = { probes }
  active.entries.push(entry)
  let activated = true
  return () => {
    if (!activated) return
    activated = false
    const index = active.entries.indexOf(entry)
    if (index >= 0) active.entries.splice(index, 1)
    if (!active.entries.length) delete context[activeKey]
  }
}

export function registerProbe(ctx: Plugin.Context, probe: Probe) {
  currentProbes(ctx, true)!.push(probe)
}

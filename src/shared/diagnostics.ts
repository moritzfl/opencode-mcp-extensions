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

const key = Symbol("opencode-mcp-extensions.diagnostics")

export function diagnostics(ctx: Plugin.Context): Probe[] {
  const existing = (ctx as Plugin.Context & { [key]?: Probe[] })[key]
  if (existing) return existing
  const probes: Probe[] = []
  ;(ctx as Plugin.Context & { [key]?: Probe[] })[key] = probes
  return probes
}

export function registerProbe(ctx: Plugin.Context, probe: Probe) {
  diagnostics(ctx).push(probe)
}

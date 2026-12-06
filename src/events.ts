import { fileURLToPath } from "node:url"
import type { Plugin } from "@opencode/plugin"
import { Client } from "@modelcontextprotocol/client"
import { Schema as S } from "effect"
import { probeAuth } from "./auth/diagnostic.ts"
import { httpTransport } from "./auth/transport.ts"
import { serverName, strict } from "./shared/config.ts"
import { registerProbe, type Check } from "./shared/diagnostics.ts"
import { message } from "./shared/types.ts"
import { version } from "./shared/version.ts"
import { eventList, relayConfig } from "./events/protocol.ts"

const extension = "io.modelcontextprotocol/events"

async function probeEvents(
  name: string,
  options: typeof relayConfig.Type,
  live: boolean,
  signal: AbortSignal,
): Promise<Check[]> {
  const checks = await probeAuth("mcp-events", name, options.upstream, false, signal)
  if (!live || checks.some((check) => check.status === "error")) return checks
  const client = new Client(
    { name: "opencode-mcp-extensions", version },
    { versionNegotiation: { mode: "auto" }, capabilities: { extensions: { [extension]: {} } } },
  )
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(10000)])
  try {
    await client.connect(httpTransport(options.upstream, { allowInteractive: false }), {
      signal: timeout,
      timeout: 10000,
    })
    const result = await client.request({ method: "events/list", params: {} }, eventList, { signal: timeout })
    const modes = [...new Set(result.events.flatMap((event) => event.delivery))]
    checks.push({
      extension: "mcp-events",
      server: name,
      stage: "events",
      status: "ok",
      message: `${result.events.length} event types (${modes.join(", ") || "no delivery modes"}).`,
    })
  } catch (error) {
    checks.push({ extension: "mcp-events", server: name, stage: "events", status: "error", message: message(error) })
  } finally {
    await client.close().catch(() => {})
  }
  return checks
}

export default {
  id: "mcp-events",
  async setup(ctx) {
    const config =
      S.decodeUnknownSync(S.Struct({ servers: S.optionalKey(S.Record(serverName, relayConfig)) }), strict)(ctx.options)
        .servers ?? {}
    registerProbe(ctx, {
      extension: "mcp-events",
      async run({ live, signal }) {
        return (
          await Promise.all(Object.entries(config).map(([name, options]) => probeEvents(name, options, live, signal)))
        ).flat()
      },
    })
    const directory = fileURLToPath(new URL(".", import.meta.url))
    const relay = fileURLToPath(new URL("./relay.js", import.meta.url))
    await ctx.mcp.transform((editor) => {
      for (const [name, options] of Object.entries(config)) {
        if (editor.get(name)) throw new Error(`MCP server name "${name}" is already in use.`)
        editor.set(name, {
          type: "local",
          command: ["node", relay],
          cwd: directory,
          protocol: "2026-07-28",
          pool: true,
          environment: { OPENCODE_MCP_EVENTS_CONFIG: JSON.stringify(options) },
        })
      }
    })
  },
} satisfies Plugin.Plugin

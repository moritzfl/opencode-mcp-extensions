import { fileURLToPath } from "node:url"
import type { Plugin } from "@opencode/plugin"
import { Schema as S } from "effect"
import { probeAuth } from "./auth/diagnostic.ts"
import { serverName, strict } from "./shared/config.ts"
import { registerProbe } from "./shared/diagnostics.ts"
import { relayConfig } from "./events/protocol.ts"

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
          await Promise.all(
            Object.entries(config).map(([name, options]) =>
              probeAuth("mcp-events", name, options.upstream, live, signal),
            ),
          )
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

import { fileURLToPath } from "node:url"
import type { Plugin } from "@opencode/plugin"
import { Schema as S } from "effect"
import { serverName, strict } from "./shared/config.ts"
import { relayConfig } from "./events/protocol.ts"

export default {
  id: "mcp-events",
  async setup(ctx) {
    const config =
      S.decodeUnknownSync(S.Struct({ servers: S.optionalKey(S.Record(serverName, relayConfig)) }), strict)(ctx.options)
        .servers ?? {}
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

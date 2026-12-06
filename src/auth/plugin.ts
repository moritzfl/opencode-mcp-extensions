import { fileURLToPath } from "node:url"
import type { Plugin } from "@opencode/plugin"
import { Schema as S } from "effect"
import { registerProbe } from "../shared/diagnostics.ts"
import { address, auth, serverName, strict, type Auth } from "../shared/config.ts"
import { probeAuth } from "./diagnostic.ts"

export function authPlugin(type: Auth["type"]) {
  const entry = S.Struct({
    url: address,
    auth,
    codemode: S.optionalKey(S.Boolean),
    protocol: S.optionalKey(S.Literals(["auto", "legacy", "2026-07-28"])),
  })
  const schema = S.Struct({ servers: S.optionalKey(S.Record(serverName, entry)) })
  return {
    id: `mcp-${type}`,
    async setup(ctx) {
      const definitions = S.decodeUnknownSync(schema, strict)(ctx.options).servers ?? {}
      for (const definition of Object.values(definitions)) {
        if (definition.auth.type !== type) throw new Error(`Expected ${type} authentication.`)
      }
      const extension = `mcp-${type}`
      registerProbe(ctx, {
        extension,
        async run({ live, signal }) {
          return (
            await Promise.all(
              Object.entries(definitions).map(([name, definition]) =>
                probeAuth(extension, name, definition, live, signal),
              ),
            )
          ).flat()
        },
      })
      const proxy = fileURLToPath(new URL("./proxy.js", import.meta.url))
      await ctx.mcp.transform((editor) => {
        for (const [name, { url, auth, codemode, protocol }] of Object.entries(definitions)) {
          if (editor.get(name)) throw new Error(`MCP server name "${name}" is already in use.`)
          editor.set(name, {
            type: "local",
            command: ["node", proxy],
            ...(codemode !== undefined ? { codemode } : {}),
            ...(protocol !== undefined ? { protocol } : {}),
            // Contains only configuration and names of secret sources. The helper
            // resolves the actual credentials in its own process.
            environment: { OPENCODE_MCP_AUTH_CONFIG: JSON.stringify({ url, auth }) },
          })
        }
      })
    },
  } satisfies Plugin.Plugin
}

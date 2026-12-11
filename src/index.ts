import type { Plugin } from "@opencode/plugin"
import { fromJsonSchema } from "@modelcontextprotocol/client"
import { authPlugin } from "./auth/plugin.ts"
import { registerSsoCommands, ssoTargets } from "./auth/commands.ts"
import events from "./events.ts"
import serverCards from "./server-cards.ts"
import tasks from "./tasks.ts"
import { diagnostics, type Check } from "./shared/diagnostics.ts"
import { message, object } from "./shared/types.ts"
import { version } from "./shared/version.ts"

const extensions = {
  "server-cards": serverCards,
  "client-credentials": authPlugin("client-credentials"),
  "enterprise-auth": authPlugin("enterprise-auth"),
  tasks,
  events,
}

// The server SDK's Plugin.define is an identity function; only its types are needed here.
export default {
  id: "opencode-mcp-extensions",
  async setup(ctx) {
    for (const [name, options] of Object.entries(ctx.options)) {
      if (name === "apps") {
        if (options !== false)
          console.warn("Ignoring options.apps. For native MCP Apps, use experimental.mcp_apps and mcp.servers.")
        continue
      }
      if (!Object.hasOwn(extensions, name)) throw new Error(`Unknown MCP extension "${name}".`)
      if (options !== false && !object(options))
        throw new Error(`MCP extension "${name}" options must be an object or false.`)
    }

    const cleanups: Plugin.Cleanup[] = []
    const loaded: string[] = []
    const disabled: string[] = []
    const failed: { extension: string; error: string }[] = []
    const probes = diagnostics(ctx)
    const targets = ssoTargets(ctx)
    const stop = async () => {
      for (const result of await Promise.allSettled(cleanups.splice(0).map(async (cleanup) => cleanup()))) {
        if (result.status === "rejected") console.error("MCP extension cleanup failed:", result.reason)
      }
    }

    for (const [name, extension] of Object.entries(extensions)) {
      const options = ctx.options[name] ?? {}
      if (options === false) {
        disabled.push(name)
        continue
      }
      const before = probes.length
      try {
        const cleanup = await extension.setup({ ...ctx, options })
        if (cleanup) cleanups.push(cleanup)
        loaded.push(name)
      } catch (error) {
        probes.length = before
        const detail = message(error)
        failed.push({ extension: name, error: detail })
        console.error(`MCP extension "${name}" failed to load: ${detail}`)
      }
    }
    await registerSsoCommands(ctx, targets)

    async function snapshot(live: boolean, signal: AbortSignal) {
      const results = await Promise.all(
        probes.map(async (diagnostic): Promise<Check[]> => {
          try {
            return await diagnostic.run({ live, signal })
          } catch (error) {
            return [
              {
                extension: diagnostic.extension,
                stage: "status",
                status: "error",
                message: message(error),
              },
            ]
          }
        }),
      )
      return { version, loaded, disabled, failed, checks: results.flat() }
    }

    await ctx.tool.transform((editor) =>
      editor.add({
        name: "mcp_extensions_status",
        description:
          "Report configured MCP extension status and failed extensions. Set probe to true to test credentials and live MCP connections.",
        input: fromJsonSchema<{ probe?: boolean }>({
          type: "object",
          properties: { probe: { type: "boolean" } },
          additionalProperties: false,
        }),
        execute: async ({ probe }, call) => {
          await ctx.permission.assert({
            sessionID: call.sessionID,
            agent: call.agent,
            action: "mcp_extensions_status",
            resources: ["*"],
          })
          return { content: JSON.stringify(await snapshot(probe === true, call.signal)) }
        },
      }),
    )

    await ctx.command.transform((editor) =>
      editor.add({
        name: "mcp-status",
        description: "Show MCP extension status. Use /mcp-status probe to test credentials and live connections.",
        execute: async ({ sessionID, prompt }) => {
          const argument = prompt.text.trim()
          if (argument && argument !== "probe") throw new Error("Usage: /mcp-status [probe]")
          await ctx.permission.assert({ sessionID, action: "mcp_extensions_status", resources: ["*"] })
          const result = await snapshot(argument === "probe", AbortSignal.timeout(30000))
          await ctx.session.synthetic({
            sessionID,
            text: JSON.stringify(result, null, 2),
            resume: false,
          })
        },
      }),
    )

    return stop
  },
} satisfies Plugin.Plugin

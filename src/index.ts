import type { Plugin } from "@opencode/plugin"
import apps from "./apps.ts"
import { authPlugin } from "./auth/plugin.ts"
import events from "./events.ts"
import serverCards from "./server-cards.ts"
import tasks from "./tasks.ts"
import { input } from "./shared/schema.ts"
import { message, object } from "./shared/types.ts"
import { version } from "./shared/version.ts"

const extensions = {
  "server-cards": serverCards,
  "client-credentials": authPlugin("client-credentials"),
  "enterprise-auth": authPlugin("enterprise-auth"),
  apps,
  tasks,
  events,
}

// The server SDK's Plugin.define is an identity function; only its types are needed here.
export default {
  id: "opencode-mcp-extensions",
  async setup(ctx) {
    for (const [name, options] of Object.entries(ctx.options)) {
      if (!Object.hasOwn(extensions, name)) throw new Error(`Unknown MCP extension "${name}".`)
      if (options !== false && !object(options))
        throw new Error(`MCP extension "${name}" options must be an object or false.`)
    }

    const cleanups: Plugin.Cleanup[] = []
    const loaded: string[] = []
    const disabled: string[] = []
    const failed: { extension: string; error: string }[] = []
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
      try {
        const cleanup = await extension.setup({ ...ctx, options })
        if (cleanup) cleanups.push(cleanup)
        loaded.push(name)
      } catch (error) {
        const detail = message(error)
        failed.push({ extension: name, error: detail })
        console.error(`MCP extension "${name}" failed to load: ${detail}`)
      }
    }

    await ctx.tool.transform((editor) =>
      editor.add({
        name: "mcp_extensions_status",
        description: "Report configured MCP extension status and any extension that failed to load.",
        input: input<Record<string, never>>({}),
        execute: async (_input, call) => {
          await ctx.permission.assert({
            sessionID: call.sessionID,
            agent: call.agent,
            action: "mcp_extensions_status",
            resources: ["*"],
          })
          return {
            content: JSON.stringify({
              version,
              loaded,
              disabled,
              failed,
            }),
          }
        },
      }),
    )

    return stop
  },
} satisfies Plugin.Plugin

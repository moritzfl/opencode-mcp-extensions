import type { Plugin } from "@opencode/plugin"
import apps from "./apps.ts"
import { authPlugin } from "./auth/plugin.ts"
import events from "./events.ts"
import serverCards from "./server-cards.ts"
import tasks from "./tasks.ts"
import { message, object } from "./shared/types.ts"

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
    const stop = async () => {
      for (const result of await Promise.allSettled(cleanups.splice(0).map(async (cleanup) => cleanup()))) {
        if (result.status === "rejected") console.error("MCP extension cleanup failed:", result.reason)
      }
    }

    for (const [name, extension] of Object.entries(extensions)) {
      const options = ctx.options[name] ?? {}
      if (options === false) continue
      try {
        const cleanup = await extension.setup({ ...ctx, options })
        if (cleanup) cleanups.push(cleanup)
      } catch (error) {
        await stop()
        throw new Error(`MCP extension "${name}" failed to load: ${message(error)}`, { cause: error })
      }
    }

    return stop
  },
} satisfies Plugin.Plugin

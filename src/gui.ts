import { Plugin } from "@opencode/plugin/gui"
import apps from "./apps/gui.tsx"
import tasks from "./tasks/gui.tsx"

export default Plugin.define({
  i18n: tasks.i18n,
  setup(ctx) {
    const stopApps = ctx.options.apps !== false ? apps.setup?.(ctx) : undefined
    const stopTasks = ctx.options.tasks !== false ? tasks.setup?.(ctx) : undefined
    return async () => {
      try {
        await stopTasks?.()
      } finally {
        await stopApps?.()
      }
    }
  },
})

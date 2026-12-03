import { createEffect, onCleanup } from "solid-js"
import { Plugin } from "@opencode/plugin/gui"
import { object } from "../shared/types.ts"
import { FORM_SOURCE, TaskForms, type PendingForms } from "./rpc.ts"

export default Plugin.define({
  setup(ctx) {
    createEffect(() => {
      const session = ctx.sessions.current()
      const location = session?.location
      if (!session || !location || !session.server.connected) return
      const { id: sessionID, server } = session
      const client = server.client
      const native = client.session.form
      const rpc = client.rpc(TaskForms)
      const controller = new AbortController()
      const reads = { location, signal: controller.signal }
      const presented = new Set<string>()
      let running = false
      let queued = false
      let retry: ReturnType<typeof setTimeout> | undefined
      let warned = false

      async function sync() {
        // A connected server may not have this plugin in the session's location.
        const wanted = (await rpc.pending({ sessionID }, reads).catch((error: unknown) => {
          if (object(error) && ["rpc.unavailable", "rpc.method_not_found"].includes(String(error.type))) return
          throw error
        })) as PendingForms | undefined
        if (!wanted || reads.signal.aborted) return
        const existing = await native.list({ sessionID }, reads)
        const wantedIDs = new Set(wanted.forms.map(({ form }) => form.id))
        for (const id of presented) if (!wantedIDs.has(id)) presented.delete(id)
        for (const row of existing) {
          if (wantedIDs.has(row.id)) {
            presented.add(row.id)
            continue
          }
          if (
            row.metadata?.source === FORM_SOURCE &&
            typeof row.metadata.task === "string" &&
            !wanted.checking.includes(row.metadata.task)
          )
            await native.cancel({ sessionID, formID: row.id }, reads).catch(() => {})
        }
        for (const { handle, form } of wanted.forms) {
          if (reads.signal.aborted || existing.some((row) => row.id === form.id)) continue
          const key = { sessionID, formID: form.id }
          let detail = presented.has(form.id)
            ? await native.get(key, reads).catch((error: unknown) => {
                if (object(error) && error._tag === "FormNotFoundError") return
                throw error
              })
            : undefined
          if (!detail) {
            try {
              await native.create({ ...form, sessionID }, reads)
              presented.add(form.id)
              continue
            } catch (error) {
              // Another window may have created or settled this request while this tab was away.
              detail = await native.get(key, reads).catch(() => undefined)
              if (!detail) throw error
            }
          }
          if (reads.signal.aborted || detail.state.status === "pending") continue
          await rpc.reply(
            { ...key, handle, ...(detail.state.status === "answered" ? { answer: detail.state.answer } : {}) },
            { location },
          )
        }
      }

      function refresh() {
        if (reads.signal.aborted) return
        if (running) {
          queued = true
          return
        }
        clearTimeout(retry)
        running = true
        void sync()
          .then(() => (warned = false))
          .catch(() => {
            if (reads.signal.aborted) return
            if (!warned) {
              warned = true
              ctx.toast.show({
                title: "Couldn't sync the MCP task form",
                description: "Retrying shortly.",
                variant: "error",
              })
            }
            retry = setTimeout(refresh, 3000)
          })
          .finally(() => {
            running = false
            if (!queued) return
            queued = false
            refresh()
          })
      }

      const off = rpc.events.on("changed", ({ data }) => {
        if ((data as { sessionID: string }).sessionID === sessionID) refresh()
      })
      createEffect(() => {
        server.data.session.form.list(sessionID, location)
        refresh()
      })
      onCleanup(() => {
        controller.abort()
        clearTimeout(retry)
        off()
      })
    })
  },
})

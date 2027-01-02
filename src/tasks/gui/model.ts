import { questionAnswer, questionForm, type BooleanLabels } from "../choices.ts"
import { FORM_SOURCE, type PendingForms, type TaskForm, type TaskSummary } from "../shared.ts"
import {
  createClient,
  HostError,
  isFormError,
  isSessionNotFound,
  message,
  type Client,
  type NativeForm,
  type Scope,
} from "./client.ts"

export type ModelServices = {
  Server: ServerService
  Servers: ServersService
  Sessions: SessionsService
  Layout: LayoutService
  Toast: ToastService
  I18n: I18nService
}
export type ModelSession = Pick<Session, "id" | "serverId" | "directory">

export const terminal = (status: string) => ["completed", "failed", "cancelled"].includes(status)
export const sessionKey = (session: ModelSession) => `${session.serverId}\0${session.id}`

function record(value: unknown): Record<string, any> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, any>)
    : undefined
}

function owned(form: NativeForm, sessionID: string, handle: string) {
  const metadata = record(form.metadata)
  if (form.sessionID !== sessionID || metadata?.source !== FORM_SOURCE || metadata.task !== handle) {
    throw new Error(`Native form ${form.id} is not owned by MCP task ${handle}; leaving it untouched.`)
  }
}

function labels(I18n: I18nService): BooleanLabels {
  return { yes: I18n.T("tasks.yes"), no: I18n.T("tasks.no") }
}

/** Mirror the native question dock's initial-focus rule without DOM or keyboard hacks. */
export function questionFocus(form: TaskForm): string {
  const field = form.fields.find((field) => field.type !== "external" && !("hidden" in field && field.hidden))
  if (!field || field.type === "external") return "q-opt-0"
  const options = field.type === "boolean" ? 2 : "options" in field ? (field.options?.length ?? 0) : 0
  const custom = field.type !== "boolean" && (("custom" in field && field.custom) || options === 0)
  return !custom && options > 0 ? "q-options-0" : "q-input"
}

export function createModel(ctx: WindowContext, services: ModelServices, session: ModelSession, client?: Client) {
  const rpc = client ?? createClient(services.Server)
  const changed = ctx.CreateSignal()
  const observed = new Map<string, { handle: string; form: TaskForm }>()
  let directory = session.directory
  let active = false
  let disposed = false
  let generation = 0
  let listRunning = false
  let listQueued = false
  let syncRunning = false
  let syncQueued = false
  let initialSync = true
  let retry: number | undefined
  let retryDelay = 3000
  let warned = false

  const model = {
    sessionID: session.id,
    serverID: session.serverId,
    changed,
    tasks: [] as TaskSummary[],
    forms: new Map<string, TaskForm[]>(),
    error: "",
    cancelError: "",
    busy: false,
    refreshing: false,
    active: false,
    online: false,
    get directory() {
      return directory
    },
  }

  function fire() {
    if (!disposed) changed.Fire()
  }

  function scope(): Scope {
    const current = services.Sessions.Get(session.id, session.serverId)
    return { server: session.serverId, directory: current?.directory ?? directory }
  }

  function current(gen: number, at: Scope): boolean {
    if (disposed || !active || gen !== generation) return false
    const now = scope()
    return now.server === at.server && now.directory === at.directory && directory === at.directory
  }

  function available(at: Scope): boolean {
    if (!services.Server.IsLive()) return false
    const listed = services.Servers.List().find((server) => server.key === at.server)
    if (listed && listed.state !== "ready") return false
    const health = services.Servers.Health(at.server)
    return !health || health.healthy || health.checking === true
  }

  function clearRetry() {
    clearTimeout(retry)
    retry = undefined
  }

  function invalidate() {
    generation++
    listRunning = false
    listQueued = false
    syncRunning = false
    syncQueued = false
    clearRetry()
    warned = false
    retryDelay = 3000
  }

  function suspend() {
    invalidate()
    model.online = false
    model.tasks = []
    model.forms = new Map()
    model.error = ""
    model.cancelError = ""
    model.busy = false
    model.refreshing = false
    observed.clear()
    fire()
  }

  function updateForms(wanted: PendingForms) {
    const next = new Map<string, TaskForm[]>()
    for (const { handle, form } of wanted.forms) {
      const forms = next.get(handle) ?? []
      forms.push(form)
      next.set(handle, forms)
    }
    const before = JSON.stringify([...model.forms].map(([handle, forms]) => [handle, forms.map((form) => form.id)]))
    const after = JSON.stringify([...next].map(([handle, forms]) => [handle, forms.map((form) => form.id)]))
    model.forms = next
    const wantedIDs = new Set(wanted.forms.map(({ form }) => form.id))
    const checking = new Set(wanted.checking)
    for (const [id, owner] of observed) if (!wantedIDs.has(id) && !checking.has(owner.handle)) observed.delete(id)
    if (before !== after) fire()
  }

  async function stillWanted(gen: number, at: Scope, handle: string, formID: string): Promise<boolean> {
    const latest = await rpc.pending(session.id, at)
    if (!current(gen, at) || !latest) return false
    return latest.forms.some((row) => row.handle === handle && row.form.id === formID)
  }

  async function sync(gen: number, at: Scope) {
    const wanted = await rpc.pending(session.id, at)
    if (!current(gen, at) || !wanted) return
    updateForms(wanted)
    const existing = await rpc.forms(session.id, at)
    if (!current(gen, at)) return
    initialSync = false

    const wantedRows = new Map(wanted.forms.map((row) => [row.form.id, row]))
    const existingRows = new Map(existing.map((row) => [row.id, row]))
    // Validate every adoption before any create, reply or cancel. A recycled ID
    // must never settle somebody else's native form.
    for (const [id, row] of wantedRows) {
      const present = existingRows.get(id)
      if (!present) continue
      owned(present, session.id, row.handle)
      observed.set(id, { handle: row.handle, form: row.form })
    }

    const stale = existing.filter((row) => {
      if (wantedRows.has(row.id)) return false
      const metadata = record(row.metadata)
      return (
        metadata?.source === FORM_SOURCE &&
        typeof metadata.task === "string" &&
        !wanted.checking.includes(metadata.task)
      )
    })

    for (const { handle, form } of wanted.forms) {
      if (!current(gen, at)) return
      if (existingRows.has(form.id)) continue
      const key = { sessionID: session.id, formID: form.id }
      let detail = observed.has(form.id) ? await rpc.form(session.id, form.id, at) : undefined
      if (!current(gen, at)) return
      if (detail) owned(detail, session.id, handle)

      if (!detail) {
        try {
          const question = questionForm(form, labels(services.I18n))
          await rpc.create(session.id, question, at)
          observed.set(form.id, { handle, form })
          continue
        } catch (error) {
          // Another window may have created or settled the deterministic form.
          if (!(error instanceof HostError) || error.status !== 409) throw error
          detail = await rpc.form(session.id, form.id, at)
          if (!current(gen, at)) return
          if (!detail) throw error
          owned(detail, session.id, handle)
        }
      }

      observed.set(form.id, { handle, form })
      if (detail.state.status === "pending") continue
      // The first pending snapshot may be stale. Never forward an answer or a
      // dismissal after another window has already moved the task on.
      const wantedNow = await stillWanted(gen, at, handle, form.id)
      if (!current(gen, at) || !wantedNow) continue
      const answer = detail.state.status === "answered" ? questionAnswer(form, detail, detail.state.answer) : undefined
      await rpc.reply(session.id, handle, key.formID, answer, at)
    }

    if (!stale.length || !current(gen, at)) return
    // Cleanup is destructive too. Re-read pending state so a stale snapshot
    // cannot cancel a question another window has just added.
    const latest = await rpc.pending(session.id, at)
    if (!current(gen, at) || !latest) return
    const latestIDs = new Set(latest.forms.map(({ form }) => form.id))
    for (const row of stale) {
      if (!current(gen, at)) return
      const task = record(row.metadata)?.task
      if (typeof task !== "string" || latestIDs.has(row.id) || latest.checking.includes(task)) continue
      try {
        await rpc.cancelForm(session.id, row.id, at)
      } catch (error) {
        if (!isFormError(error, "FormNotFoundError") && !isFormError(error, "FormAlreadySettledError")) throw error
      }
    }
  }

  function refreshList() {
    if (!active || disposed) return
    const at = scope()
    if (!available(at)) {
      suspend()
      return
    }
    if (at.directory !== directory) return refresh()
    if (listRunning) {
      listQueued = true
      return
    }
    const gen = generation
    model.online = true
    listRunning = true
    model.refreshing = true
    fire()
    void task.spawn(async () => {
      try {
        const tasks = await rpc.list(session.id, at)
        if (!current(gen, at)) return
        if (JSON.stringify(model.tasks) !== JSON.stringify(tasks)) model.tasks = tasks
        model.error = ""
      } catch (error) {
        if (current(gen, at)) model.error = message(error)
      } finally {
        if (!current(gen, at)) return
        listRunning = false
        model.refreshing = false
        fire()
        if (listQueued) {
          listQueued = false
          refreshList()
        }
      }
    })
  }

  function requestSync(explicit = false) {
    if (!active || disposed) return
    const at = scope()
    if (!available(at)) {
      suspend()
      return
    }
    if (at.directory !== directory) {
      refresh(explicit)
      return
    }
    if (syncRunning) {
      syncQueued = true
      if (explicit) clearRetry()
      return
    }
    // Polls and events must not erase a pending backoff or start an early
    // request. Explicit refreshes and the timer itself may proceed.
    if (retry !== undefined && !explicit) return
    if (explicit) clearRetry()
    const gen = generation
    model.online = true
    syncRunning = true
    void task.spawn(async () => {
      try {
        await sync(gen, at)
        if (!current(gen, at)) return
        clearRetry()
        warned = false
        retryDelay = 3000
      } catch (error) {
        if (!current(gen, at)) return
        // OpenCode can route a new session before the service creates it.
        // Give that first lookup one quiet retry, keeping the usual backoff.
        const starting = initialSync && isSessionNotFound(error, session.id)
        initialSync = false
        if (!warned && !starting) {
          warned = true
          services.Toast.Error("Couldn’t sync the MCP task form", `${message(error)} Retrying shortly.`)
        }
        const delay = retryDelay
        retryDelay = Math.min(30_000, retryDelay * 2)
        retry = setTimeout(() => {
          retry = undefined
          requestSync()
        }, delay)
      } finally {
        if (!current(gen, at)) return
        syncRunning = false
        if (syncQueued) {
          syncQueued = false
          requestSync()
        }
      }
    })
  }

  function refresh(explicit = false) {
    if (!active || disposed) return
    const at = scope()
    if (!available(at)) {
      suspend()
      return
    }
    model.online = true
    if (at.directory !== directory) {
      directory = at.directory
      suspend()
      model.online = true
    }
    refreshList()
    requestSync(explicit)
  }

  const complete = Object.assign(model, {
    refresh,
    setActive(next: boolean) {
      if (disposed || active === next) return
      active = next
      model.active = next
      invalidate()
      if (!next) {
        model.tasks = []
        model.forms = new Map()
        model.error = ""
        model.cancelError = ""
        model.busy = false
        model.refreshing = false
        model.online = false
        observed.clear()
        fire()
        return
      }
      fire()
      refresh(true)
    },
    cancel(handle: string) {
      if (!active || disposed || model.busy) return
      const gen = generation
      const at = scope()
      if (!available(at)) {
        suspend()
        return
      }
      if (at.directory !== directory) {
        refresh(true)
        return
      }
      model.busy = true
      model.cancelError = ""
      fire()
      void task.spawn(async () => {
        let succeeded = false
        try {
          await rpc.cancel(session.id, handle, at)
          succeeded = true
        } catch (error) {
          if (current(gen, at)) model.cancelError = message(error)
        } finally {
          if (!current(gen, at)) return
          model.busy = false
          fire()
        }
        if (succeeded && current(gen, at)) refresh(true)
      })
    },
    hasForms: (handle: string) => (model.forms.get(handle)?.length ?? 0) > 0,
    focusQuestions(handle: string) {
      const form = model.forms.get(handle)?.[0]
      if (!form || !active || disposed) return false
      services.Layout.Focus(questionFocus(questionForm(form, labels(services.I18n))))
      return true
    },
    dispose() {
      if (disposed) return
      disposed = true
      active = false
      invalidate()
      observed.clear()
    },
  })

  ctx.Disposing.Connect(complete.dispose)
  return complete
}

export type TaskModel = ReturnType<typeof createModel>

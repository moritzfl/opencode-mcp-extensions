import plugin = require("@opencode/plugin")
import { createModel, sessionKey, type ModelSession, type TaskModel } from "./model.ts"
import { renderPanel } from "./view.ts"

export = plugin.defineWindow((ctx) => {
  if (ctx.options.tasks === false) return

  const Server = ctx.GetService("Server")
  const Servers = ctx.GetService("Servers")
  const Sessions = ctx.GetService("Sessions")
  const Layout = ctx.GetService("Layout")
  const Toast = ctx.GetService("Toast")
  const I18n = ctx.GetService("I18n")
  const services = { Server, Servers, Sessions, Layout, Toast, I18n }
  const models = new Map<string, TaskModel>()
  const pending = new Set<string>()
  let panel: Contribution | undefined
  let routed: string | undefined
  let disposed = false

  function findSession(sessionID: string, serverID?: string): Session | null {
    if (serverID) return Sessions.Get(sessionID, serverID)
    const current = Sessions.Routed()
    if (current?.id === sessionID) return current
    return Sessions.List({ server: "*" }).find((session) => session.id === sessionID) ?? null
  }

  function modelFor(session: ModelSession): TaskModel {
    const key = sessionKey(session)
    let model = models.get(key)
    if (!model) {
      model = createModel(ctx, services, session)
      models.set(key, model)
    }
    return model
  }

  function activate(session: Session | null | undefined, explicit = false) {
    const key = session ? sessionKey(session) : undefined
    if (key === routed) {
      if (session) {
        const model = modelFor(session)
        if (model.active) model.refresh(explicit)
        else model.setActive(true)
      }
      return
    }
    if (routed) models.get(routed)?.setActive(false)
    routed = key
    if (session) modelFor(session).setActive(true)
    panel?.Refresh()
  }

  function openSession(session: Session) {
    activate(session, true)
    Layout.OpenPanel("tasks", { sessionId: session.id })
  }

  function open() {
    const session = Sessions.Routed()
    if (session) openSession(session)
  }

  ctx.AddCommand({
    id: "tasks.open",
    title: "Open MCP Tasks",
    description: "Show running tasks and their pending questions.",
    keywords: "mcp task panel background",
    group: "MCP",
    requiresSession: true,
    run: open,
  })

  panel = ctx.AddPanel({
    id: "tasks",
    title: "MCP Tasks",
    description: "Inspect durable MCP tasks and answer their pending questions",
    icon: "task",
    width: 380,
    mobile: { title: "MCP Tasks", order: 45, kind: "menu", icon: "task" },
    render: (view, props) => {
      const session = findSession(props.sessionId)
      if (!session) return null
      const key = sessionKey(session)
      const existing = models.get(key)
      if (existing) return renderPanel(view, existing, props)
      // Restored tabs can render before onFocus. Bootstrap outside the
      // synchronous render callback; the model signal schedules the redraw.
      if (!pending.has(key)) {
        pending.add(key)
        task.defer(() => {
          pending.delete(key)
          if (disposed) return
          const current = findSession(props.sessionId)
          if (!current) return
          const model = modelFor(current)
          if (Sessions.Routed()?.id === current.id) activate(current, true)
          panel?.Refresh()
        })
      }
      return renderPanel(view, undefined, props)
    },
    onFocus: (props) => {
      const session = findSession(props.sessionId)
      if (session) activate(session, true)
    },
  })

  ctx.AddMenuItem({
    id: "open",
    menu: "session.panel",
    title: "MCP Tasks",
    icon: "task",
    keybind: `${ctx.id}.tasks.open`,
    opened: (sessionID) => Layout.PanelState("tasks", sessionID) !== "closed",
    run: (sessionID) => {
      const session = sessionID ? findSession(sessionID) : Sessions.Routed()
      if (session) openSession(session)
    },
  })

  function matches(model: TaskModel, event: ServerEvent, sessionID: unknown): boolean {
    return (
      model.sessionID === sessionID &&
      model.serverID === event.serverId &&
      (!event.directory || event.directory === model.directory)
    )
  }

  function refreshEvent(event: ServerEvent, sessionID: unknown) {
    for (const model of models.values()) if (matches(model, event, sessionID)) model.refresh()
  }

  Server.OnEvent("rpc.mcp-tasks.changed", { server: "*" }).Connect((event) => {
    refreshEvent(event, event.data?.sessionID)
  })
  Server.OnEvent("form.", { server: "*" }).Connect((event) => {
    const sessionID = event.type === "form.created" ? event.data?.form?.sessionID : event.data?.sessionID
    refreshEvent(event, sessionID)
  })
  Server.Connected.Connect((connected) => {
    for (const model of models.values()) if (model.active) model.refresh(connected)
  })
  Servers.Changed.Connect(() => {
    for (const model of models.values()) if (model.active) model.refresh()
  })
  Sessions.RoutedChanged.Connect((session) => activate(session))
  Sessions.Changed.Connect((session) => {
    const model = models.get(sessionKey(session))
    if (model?.active) model.refresh()
    panel?.Refresh()
  })

  function poll() {
    const live = new Set(Sessions.List({ server: "*" }).map(sessionKey))
    for (const [key, model] of models) {
      // Session listings can briefly omit a routed session during reconnects.
      // Keep its model and in-flight generation; prune only inactive models.
      if (live.has(key) || model.active) continue
      model.dispose()
      models.delete(key)
      panel?.Refresh()
    }
    const current = Sessions.Routed()
    if (current && !models.has(sessionKey(current))) {
      activate(current, true)
      return
    }
    for (const model of models.values()) if (model.active) model.refresh()
  }

  activate(Sessions.Routed())
  const timer = setInterval(poll, 5000)
  ctx.Disposing.Connect(() => {
    disposed = true
    clearInterval(timer)
    for (const model of models.values()) model.dispose()
    models.clear()
  })
})

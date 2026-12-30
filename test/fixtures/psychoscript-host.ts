import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import vm from "node:vm"
import { distFile } from "../helpers.ts"

export type MockResponse = {
  ok: boolean
  status: number
  json?: any
  text: string
  error?: string
}
export const output = (value: unknown): MockResponse => ({ ok: true, status: 200, json: { output: value }, text: "" })
export const data = (value: unknown): MockResponse => ({ ok: true, status: 200, json: { data: value }, text: "" })
export const failure = (status: number, body: unknown): MockResponse => ({
  ok: false,
  status,
  json: body,
  text: JSON.stringify(body),
  error: `HTTP ${status}`,
})

type Callback = (...args: any[]) => void
export class FakeSignal {
  private callbacks = new Set<Callback>()
  private version = 0
  Connect(callback: Callback) {
    this.callbacks.add(callback)
    return { Disconnect: () => this.callbacks.delete(callback), Connected: true }
  }
  Fire(...args: any[]) {
    this.version++
    for (const callback of [...this.callbacks]) callback(...args)
  }
  Version() {
    return this.version
  }
}

export type UiNode = { kind: string; props: Record<string, any>; content?: unknown; children: UiNode[] }
function node(kind: string, props: Record<string, any> = {}, children: UiNode[] = [], content?: unknown): UiNode {
  return { kind, props, children, content }
}
function merged(args: any[]): Record<string, any> {
  return Object.assign({}, ...args.filter((value) => value && typeof value === "object" && !Array.isArray(value)))
}
function children(value: unknown): UiNode[] {
  return Array.isArray(value) ? value.filter((item): item is UiNode => !!item && typeof item === "object") : []
}

const ui = {
  text(...args: any[]) {
    return node("text", merged(args.slice(1)), [], args[0])
  },
  col(...args: any[]) {
    return node("col", merged(args.slice(0, -1)), children(args.at(-1)))
  },
  row(...args: any[]) {
    return node("row", merged(args.slice(0, -1)), children(args.at(-1)))
  },
  box(...args: any[]) {
    return node("box", merged(args.slice(0, -1)), children(args.at(-1)))
  },
  button(props: Record<string, any>) {
    return node("button", props)
  },
  virtualList(props: Record<string, any>) {
    const rows = Array.from({ length: props.count }, (_, index) => props.renderRow(index) as UiNode)
    return node("virtualList", props, rows)
  },
}

const view = {
  Handler: (callback: Callback) => callback,
  Memo(key: string, version: unknown, build: () => UiNode) {
    return node("memo", { key, version }, [build()])
  },
}

export function flatten(root: UiNode | null | undefined): UiNode[] {
  if (!root) return []
  return [root, ...root.children.flatMap(flatten)]
}
export function textContent(root: UiNode | null | undefined): string {
  return flatten(root)
    .map((item) => [item.content, item.props.text].filter((value) => typeof value === "string").join(" "))
    .filter(Boolean)
    .join(" ")
}
export function buttons(root: UiNode | null | undefined, label?: string): UiNode[] {
  return flatten(root).filter(
    (item) => item.kind === "button" && (!label || item.props.text === label || item.props.label === label),
  )
}

export type SessionFixture = {
  id: string
  serverId: string
  directory: string
  title: string
  busy: boolean
  version: number
}
export const session = (id: string, serverId = "local", directory = "/project"): SessionFixture => ({
  id,
  serverId,
  directory,
  title: id,
  busy: false,
  version: 1,
})

export async function desktopHost(options: Record<string, unknown> = {}, origin?: string) {
  const code = await readFile(distFile("gui/init.js"), "utf8")
  const errors: unknown[] = []
  const pending = new Set<Promise<void>>()
  const intervals = new Map<number, { callback: Callback; ms: number }>()
  const timeouts = new Map<number, { callback: Callback; ms: number }>()
  let nextTimer = 1

  function spawn(callback: Callback) {
    const tracked = (async () => {
      try {
        await callback()
      } catch (error) {
        errors.push(error)
      }
    })()
    pending.add(tracked)
    void tracked.finally(() => pending.delete(tracked))
    return { cancel() {} }
  }
  const task = {
    spawn,
    defer(callback: Callback) {
      queueMicrotask(() => spawn(callback))
      return { cancel() {} }
    },
    delay(seconds: number, callback: Callback) {
      return spawn(async () => {
        await new Promise((resolve) => setTimeout(resolve, seconds * 1000))
        await callback()
      })
    },
    signal: new AbortController().signal,
  }
  const setIntervalFake = (callback: Callback, ms = 0) => {
    const id = nextTimer++
    intervals.set(id, { callback, ms })
    return id
  }
  const setTimeoutFake = (callback: Callback, ms = 0) => {
    const id = nextTimer++
    timeouts.set(id, { callback, ms })
    return id
  }
  const clearTimer = (id?: number | null) => {
    if (id === undefined || id === null) return
    intervals.delete(id)
    timeouts.delete(id)
  }

  let live = true
  const requests: { method: string; path: string; body: unknown; options: any }[] = []
  const rpcCalls: { id: string; method: string; input: any; options: any }[] = []
  const eventSources: { prefix: string; server?: string; signal: FakeSignal }[] = []
  const Connected = new FakeSignal()
  let rpcHandler: (method: string, input: any, options: any) => Promise<MockResponse> = async (method) => {
    if (method === "list") return output({ tasks: [] })
    if (method === "pending") return output({ forms: [], checking: [] })
    return output({})
  }
  let requestHandler: (method: string, path: string, body: unknown, options: any) => Promise<MockResponse> = async (
    method,
    path,
  ) => {
    if (method === "GET" && path.endsWith("/form")) return data([])
    throw new Error(`Unexpected request: ${method} ${path}`)
  }
  const Server = {
    async RequestAsync(method: string, path: string, body: unknown, options: any) {
      requests.push({ method, path, body, options })
      return requestHandler(method, path, body, options)
    },
    async RpcAsync(id: string, method: string, input: any, options: any) {
      rpcCalls.push({ id, method, input, options })
      return rpcHandler(method, input, options)
    },
    OnEvent(prefix: string, options?: { server?: string; allServers?: boolean }) {
      const requested = options?.server ?? (options?.allServers ? "*" : undefined)
      if (origin && requested && requested !== origin)
        throw new Error("Remote plugin cannot subscribe to events from another server")
      const signal = new FakeSignal()
      eventSources.push({ prefix, server: requested ?? origin, signal })
      return signal
    },
    EncodeUri: encodeURIComponent,
    IsLive: () => live,
    Connected,
  }
  const ServersChanged = new FakeSignal()
  const Servers = {
    Current: () => routed?.serverId ?? origin ?? "local",
    List: () => [
      { key: "local", state: "ready" },
      { key: "remote", state: "ready" },
    ],
    Health: () => null,
    Changed: ServersChanged,
  }

  const sessions: SessionFixture[] = []
  let routed: SessionFixture | undefined
  const RoutedChanged = new FakeSignal()
  const Changed = new FakeSignal()
  const Sessions = {
    Get(id: string, server = Servers.Current()) {
      return sessions.find((item) => item.id === id && item.serverId === server) ?? null
    },
    List(options: { server?: string; directory?: string } = {}) {
      const server = options.server ?? Servers.Current()
      if (origin && server !== origin) return []
      return sessions.filter(
        (item) =>
          (server === "*" || item.serverId === server) && (!options.directory || item.directory === options.directory),
      )
    },
    Routed: () => routed ?? null,
    RoutedChanged,
    Changed,
  }
  const focus: string[] = []
  const opened: any[] = []
  const Layout = {
    Focus: (key: string) => focus.push(key),
    OpenPanel: (id: string, options: any) => opened.push({ id, options }),
    PanelState: () => "closed",
  }
  const toasts: { title: string; description?: string }[] = []
  const Toast = {
    Error(title: string, description?: string) {
      toasts.push({ title, description })
    },
  }
  const I18n = {
    T(key: string) {
      const messages: Record<string, string> = { "tasks.yes": "Yes", "tasks.no": "No" }
      return messages[key] ?? key
    },
  }
  const services: Record<string, unknown> = { Server, Servers, Sessions, Layout, Toast, I18n }
  const serviceCalls: string[] = []
  const contributions = { commands: [] as any[], panels: [] as any[], menus: [] as any[] }
  let refreshes = 0
  const contribution = () => ({ Refresh: () => refreshes++, Withdraw() {} })
  const Disposing = new FakeSignal()
  const ctx = {
    id: "opencode-mcp-extensions",
    options,
    contract: "1.21",
    CreateSignal: () => new FakeSignal(),
    GetService(name: string) {
      serviceCalls.push(name)
      if (!(name in services)) throw new Error(`Unexpected service: ${name}`)
      return services[name]
    },
    AddCommand(spec: any) {
      contributions.commands.push(spec)
      return contribution()
    },
    AddPanel(spec: any) {
      contributions.panels.push(spec)
      return contribution()
    },
    AddMenuItem(spec: any) {
      contributions.menus.push(spec)
      return contribution()
    },
    Disposing,
  }

  const module = { exports: {} as any }
  const context = vm.createContext({
    module,
    exports: module.exports,
    require(id: string) {
      if (id === "@opencode/plugin") return { defineWindow: (setup: unknown) => ({ __half: "window", __setup: setup }) }
      if (id === "@opencode/ui") return ui
      throw new Error(`Unexpected CommonJS dependency: ${id}`)
    },
    task,
    setInterval: setIntervalFake,
    clearInterval: clearTimer,
    setTimeout: setTimeoutFake,
    clearTimeout: clearTimer,
    console: {
      log() {},
      info() {},
      warn() {},
      debug() {},
      error(...args: unknown[]) {
        errors.push(args)
      },
    },
  })
  vm.runInContext(code, context, { filename: "dist/gui/init.js" })
  assert.equal(module.exports?.__half, "window", "Psychoscript entry exported the wrong plugin half")
  assert.equal(typeof module.exports?.__setup, "function", "Psychoscript entry did not export defineWindow setup")

  async function flush() {
    for (let index = 0; index < 100; index++) {
      await new Promise<void>((resolve) => setImmediate(resolve))
      if (pending.size === 0) {
        await Promise.resolve()
        if (pending.size === 0) {
          if (errors.length) throw errors[0]
          return
        }
      }
    }
    throw new Error(`Psychoscript tasks did not settle (${pending.size} pending)`)
  }

  return {
    ctx,
    contributions,
    requests,
    rpcCalls,
    serviceCalls,
    sessions,
    focus,
    opened,
    toasts,
    errors,
    intervals,
    timeouts,
    get refreshes() {
      return refreshes
    },
    get routed() {
      return routed
    },
    set live(value: boolean) {
      live = value
    },
    set rpcHandler(handler: (method: string, input: any, options: any) => Promise<MockResponse>) {
      rpcHandler = handler
    },
    set requestHandler(handler: (method: string, path: string, body: unknown, options: any) => Promise<MockResponse>) {
      requestHandler = handler
    },
    setup() {
      module.exports.__setup(ctx)
    },
    addSession(value: SessionFixture, route = false) {
      sessions.push(value)
      if (route) routed = value
      return value
    },
    async route(value: SessionFixture | undefined, wait = true) {
      const previous = routed
      routed = value
      // Desktop 2.7 tracks the routed ID and directory, and omits serverId in the signal payload.
      if (previous?.id !== value?.id || previous?.directory !== value?.directory)
        RoutedChanged.Fire(value && { id: value.id, directory: value.directory })
      if (previous?.serverId !== value?.serverId) ServersChanged.Fire()
      if (wait) await flush()
    },
    async changed(value: SessionFixture) {
      Changed.Fire(value)
      await flush()
    },
    async emit(type: string, eventData: any, serverId = "local", directory?: string) {
      const event = { type, data: eventData, serverId, directory }
      for (const source of eventSources) {
        const server = source.server ?? Servers.Current()
        if (type.startsWith(source.prefix) && (server === "*" || server === serverId)) source.signal.Fire(event)
      }
      await flush()
    },
    async connected(value = true) {
      live = value
      Connected.Fire(value)
      ServersChanged.Fire()
      await flush()
    },
    render() {
      const panel = contributions.panels[0]
      assert.ok(panel, "No panel contribution")
      const current = routed ?? sessions[0]
      assert.ok(current, "No session fixture")
      return panel.render(view, {
        sessionId: current.id,
        directory: current.directory,
        active: true,
        placement: "side",
        width: 380,
        height: 800,
      }) as UiNode
    },
    async press(button: UiNode) {
      assert.equal(typeof button.props.onPress, "function")
      await button.props.onPress({})
      await flush()
    },
    async fireIntervals() {
      for (const { callback } of [...intervals.values()]) callback()
      await flush()
    },
    async runNextTimeout() {
      const next = [...timeouts.entries()].sort((a, b) => a[1].ms - b[1].ms)[0]
      assert.ok(next, "No timeout scheduled")
      timeouts.delete(next[0])
      next[1].callback()
      await flush()
    },
    async dispose() {
      Disposing.Fire("disable")
      await flush()
    },
    flush,
  }
}

export type DesktopHost = Awaited<ReturnType<typeof desktopHost>>

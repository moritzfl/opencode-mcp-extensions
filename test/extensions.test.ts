import assert from "node:assert/strict"
import { test } from "node:test"
import { version } from "../src/shared/version.ts"
import plugin from "../src/index.ts"
import tasks from "../src/tasks.ts"
import events from "../src/events.ts"
import { ssoTargets } from "../src/auth/commands.ts"
import { diagnostics } from "../src/shared/diagnostics.ts"
import { call, context, discovery, http, mcp, prefix } from "./helpers.ts"

test("the suite reports unknown extensions and invalid options", async (t) => {
  await assert.rejects(context({ app: {} }).load(), /Unknown MCP extension "app"/)
  await assert.rejects(context({ tasks: true }).load(), /MCP extension "tasks" options must be an object or false/)
  const ctx = context({ tasks: { servers: [] } })
  t.after(await ctx.load())
  const status = JSON.parse(await ctx.run("mcp_extensions_status", {})) as {
    loaded: string[]
    failed: { extension: string; error: string }[]
  }
  assert.ok(status.loaded.includes("events"))
  assert.deepEqual(
    status.failed.map(({ extension }) => extension),
    ["tasks"],
  )
  assert.match(status.failed[0].error, /Expected (?:an array|object)/)
})

test("upgrading with legacy Apps options leaves only the five supported extensions active", async (t) => {
  let requests = 0
  const url = await http(t, (_req, res) => {
    requests++
    res.writeHead(404).end()
  })
  const ctx = context({ apps: { servers: { charts: { url } } } })
  t.after(await ctx.load())
  const status = JSON.parse(await ctx.run("mcp_extensions_status", { probe: true }))
  assert.deepEqual(status.loaded, ["server-cards", "client-credentials", "enterprise-auth", "tasks", "events"])
  assert.deepEqual(status.disabled, [])
  assert.deepEqual(status.failed, [])
  assert.deepEqual(status.checks, [])
  assert.equal(requests, 0)
  assert.ok(!ctx.tools.has("mcp_apps_list"))
  assert.ok(!ctx.tools.has("mcp_apps_open"))
})

test("the suite reports missing credentials in status checks", async (t) => {
  const previous = process.env.MISSING_STATUS_SECRET
  delete process.env.MISSING_STATUS_SECRET
  t.after(() => {
    if (previous !== undefined) process.env.MISSING_STATUS_SECRET = previous
  })
  const ctx = context({
    "client-credentials": {
      servers: {
        remote: {
          url: "https://tools.example.com/mcp",
          auth: {
            type: "client-credentials",
            issuer: "https://auth.example.com",
            clientId: "test-client",
            secretEnv: "MISSING_STATUS_SECRET",
          },
        },
      },
    },
  })
  t.after(await ctx.load())
  const status = JSON.parse(await ctx.run("mcp_extensions_status", {})) as {
    checks: { extension: string; server?: string; stage: string; status: string; message: string }[]
  }
  assert.deepEqual(status.checks, [
    {
      extension: "mcp-client-credentials",
      server: "remote",
      stage: "credential",
      status: "error",
      message: "Missing environment variable MISSING_STATUS_SECRET.",
    },
  ])
  await ctx.command("mcp-status", "")
  const command = JSON.parse(ctx.messages.at(-1)?.text ?? "")
  assert.equal(command.version, version)
  assert.ok(command.loaded.includes("client-credentials"))
})

test("setup cleanup resets generation state and a fatal failure can be retried", async (t) => {
  const options = (name: string, secret: string) => ({
    "enterprise-auth": {
      servers: {
        [name]: {
          url: `https://${name}.example.com/mcp`,
          auth: {
            type: "enterprise-auth",
            issuer: "https://issuer.example.com",
            clientId: "resource-client",
            secretEnv: secret,
            idpTokenEndpoint: "https://issuer.example.com/token",
            idpClientId: "sso-client",
            idpLogin: { issuer: "https://issuer.example.com", cache: "file" },
          },
        },
      },
    },
  })
  const ctx = context(options("old", "OLD_MISSING_STATUS"))
  const host = ctx.host as any
  const load = () => plugin.setup(host)
  const originalSetup = tasks.setup
  const originalToolTransform = host.tool.transform
  const originalCommandTransform = host.command.transform
  let cleanups = 0
  const assertDisposed = () => {
    assert.equal(ctx.tools.size, 0)
    assert.equal(ctx.commands.size, 0)
    assert.equal(ctx.servers.size, 0)
    assert.deepEqual(Object.keys(ctx.handlers), [])
  }
  tasks.setup = async (options) => {
    const cleanup = await originalSetup(options)
    return async () => {
      cleanups++
      await cleanup?.()
    }
  }
  t.after(() => {
    tasks.setup = originalSetup
    host.tool.transform = originalToolTransform
    host.command.transform = originalCommandTransform
  })

  const first = await load()
  const probeCount = diagnostics(ctx.host).length
  assert.deepEqual([...ssoTargets(ctx.host).keys()], ["old"])
  await first()
  assert.equal(cleanups, 1)
  assert.equal(diagnostics(ctx.host).length, 0)
  assert.equal(ssoTargets(ctx.host).size, 0)
  assertDisposed()

  host.options = options("new", "NEW_MISSING_STATUS")
  const second = await load()
  assert.equal(diagnostics(ctx.host).length, probeCount)
  assert.deepEqual([...ssoTargets(ctx.host).keys()], ["new"])
  await second()
  assert.equal(cleanups, 2)
  assertDisposed()

  host.options = options("fatal", "FATAL_MISSING_STATUS")
  host.command.transform = async (fn: any) =>
    originalCommandTransform((editor: any) =>
      fn({
        add(value: any) {
          if (value.name === "mcp-status") throw new Error("fatal status command transform")
          editor.add(value)
        },
      }),
    )
  await assert.rejects(load(), /fatal status command transform/)
  assert.equal(cleanups, 3, "fatal setup did not invoke the Tasks cleanup")
  assert.equal(diagnostics(ctx.host).length, 0)
  assert.equal(ssoTargets(ctx.host).size, 0)
  assert.equal(ctx.tools.has("mcp_extensions_status"), false)
  assert.equal(ctx.commands.has("mcp-status"), false)
  assertDisposed()

  tasks.setup = originalSetup
  host.tool.transform = originalToolTransform
  host.command.transform = originalCommandTransform
  host.options = options("retry", "RETRY_MISSING_STATUS")
  const retry = await load()
  t.after(retry)
  assert.equal(diagnostics(ctx.host).length, probeCount)
  assert.deepEqual([...ssoTargets(ctx.host).keys()], ["retry"])
})

test("failed extension setup disposes tool, command and RPC registrations and retry works", async (t) => {
  const url = await http(t, (req, res) =>
    mcp(req, res, (method) => {
      if (method === "server/discover") return discovery({ [prefix + "tasks"]: {} })
      if (method === "tools/list") return { tools: [{ name: "report", inputSchema: { type: "object" } }] }
      if (method === "tools/call") return { content: [{ type: "text", text: "done" }] }
    }),
  )
  const ctx = context({ tasks: { servers: { review: { url } } } })
  const host = ctx.host as any
  const scan = host.storage.scan.bind(host.storage)
  let fail = true
  host.storage.scan = async (request: { prefix: string }) => {
    if (fail && request.prefix.startsWith("tasks:")) {
      fail = false
      throw new Error("injected Tasks restore failure")
    }
    return scan(request)
  }

  const stop = await plugin.setup(host)
  let running = true
  t.after(async () => {
    if (running) await stop()
  })
  const status = JSON.parse(await ctx.run("mcp_extensions_status", {})) as {
    failed: { extension: string }[]
  }
  assert.deepEqual(
    status.failed.map(({ extension }) => extension),
    ["tasks"],
  )
  assert.deepEqual(
    [...ctx.tools.keys()].filter((name) => name.startsWith("mcp_task_")),
    [],
  )
  assert.equal(ctx.commands.has("mcp-task-answer"), false)
  assert.deepEqual(Object.keys(ctx.handlers), [])

  await stop()
  running = false
  const retry = await plugin.setup(host)
  t.after(retry)
  assert.equal(ctx.tools.has("mcp_task_start"), true)
  assert.equal(typeof ctx.handlers.list, "function")
  assert.deepEqual(JSON.parse(await ctx.run("mcp_extensions_status", {})).failed, [])
  assert.equal(await ctx.run("mcp_task_start", { server: "review", tool: "report", arguments: {} }), "done")
  assert.deepEqual(await ctx.rpc("list", { sessionID: "ses_fixture" }), { tasks: [] })
})

test("stop retains and retries registrations whose disposal fails", async (t) => {
  const ctx = context({
    "server-cards": false,
    "client-credentials": false,
    "enterprise-auth": false,
    tasks: {},
    events: false,
  })
  const host = ctx.host as any
  const original = host.tool.transform
  let fail = true
  host.tool.transform = async (fn: any) => {
    let status = false
    const registration = await original((editor: any) =>
      fn({
        add(value: any) {
          if (value.name === "mcp_extensions_status") status = true
          editor.add(value)
        },
      }),
    )
    if (!status) return registration
    const dispose = registration.dispose.bind(registration)
    return {
      ...registration,
      dispose: async () => {
        if (fail) {
          fail = false
          throw new Error("injected status disposal failure")
        }
        await dispose()
      },
    }
  }
  t.after(() => {
    host.tool.transform = original
  })

  const stop = await plugin.setup(host)
  t.after(stop)
  assert.equal(ctx.tools.has("mcp_extensions_status"), true)
  await assert.rejects(stop(), (error: unknown) => {
    assert.ok(error instanceof AggregateError)
    assert.deepEqual(
      error.errors.map((cause: Error) => cause.message),
      ["injected status disposal failure"],
    )
    return true
  })
  assert.equal(fail, false)
  assert.equal(ctx.tools.has("mcp_extensions_status"), true)

  await stop()
  assert.equal(ctx.tools.size, 0)
  assert.equal(ctx.commands.size, 0)
  assert.deepEqual(Object.keys(ctx.handlers), [])
  await stop()
})

test("registration disposal failure aborts setup and a fresh retry works", async (t) => {
  const ctx = context({
    "server-cards": false,
    "client-credentials": false,
    "enterprise-auth": false,
    tasks: {},
    events: {},
  })
  const host = ctx.host as any
  const originalTool = host.tool.transform
  const originalScan = host.storage.scan
  let failDispose = true
  let failScan = true
  host.tool.transform = async (fn: any) => {
    let taskTools = false
    const registration = await originalTool((editor: any) =>
      fn({
        add(value: any) {
          if (value.name === "mcp_task_start") taskTools = true
          editor.add(value)
        },
      }),
    )
    if (!taskTools) return registration
    const dispose = registration.dispose.bind(registration)
    return {
      ...registration,
      dispose: async () => {
        if (failDispose) {
          failDispose = false
          throw new Error("injected task disposal failure")
        }
        await dispose()
      },
    }
  }
  host.storage.scan = async (request: { prefix: string }) => {
    if (failScan && request.prefix.startsWith("tasks:")) {
      failScan = false
      throw new Error("injected Tasks restore failure")
    }
    return originalScan(request)
  }
  t.after(() => {
    host.tool.transform = originalTool
    host.storage.scan = originalScan
  })

  await assert.rejects(plugin.setup(host), (error: unknown) => {
    assert.ok(error instanceof AggregateError)
    assert.equal(error.message, 'MCP extension "tasks" setup and cleanup failed')
    const messages = error.errors.flatMap((cause: unknown) =>
      cause instanceof AggregateError
        ? cause.errors.map((nested: Error) => nested.message)
        : [(cause as Error).message],
    )
    assert.deepEqual(messages, ["injected Tasks restore failure", "injected task disposal failure"])
    return true
  })
  assert.equal(failDispose, false)
  assert.equal(ctx.tools.size, 0)
  assert.equal(ctx.commands.size, 0)
  assert.deepEqual(Object.keys(ctx.handlers), [])
  assert.equal(diagnostics(host).length, 0)
  assert.equal(ssoTargets(host).size, 0)

  host.tool.transform = originalTool
  host.storage.scan = originalScan
  const retry = await plugin.setup(host)
  t.after(retry)
  assert.equal(ctx.tools.has("mcp_task_start"), true)
  assert.equal(ctx.tools.has("mcp_extensions_status"), true)
  assert.deepEqual(JSON.parse(await ctx.run("mcp_extensions_status", {})).failed, [])
})

test("late registrations from failed attempts are disposed after stop", async (t) => {
  const ctx = context({
    "server-cards": false,
    "client-credentials": false,
    "enterprise-auth": false,
    tasks: {},
    events: false,
  })
  const host = ctx.host as any
  const originalSetup = tasks.setup
  const original = host.tool.transform
  let captured: any
  let late: Promise<unknown> | undefined
  let resolve: (value: any) => void = () => {}
  const deferred = new Promise<any>((done) => {
    resolve = done
  })
  let first = true
  host.tool.transform = (fn: any) => {
    if (first) {
      first = false
      captured = fn
      return deferred
    }
    return original(fn)
  }
  tasks.setup = (tracked) => {
    late = tracked.tool.transform((editor: any) => editor.add({ name: "orphan" }))
    void late.catch(() => {})
    throw new Error("synchronous setup failure")
  }
  t.after(() => {
    tasks.setup = originalSetup
    host.tool.transform = original
  })

  const stop = await plugin.setup(host)
  t.after(stop)
  await stop()
  const registration = await original(captured)
  resolve(registration)
  assert.ok(late)
  await late
  assert.equal(ctx.tools.has("orphan"), false)
  await stop()
})

test("tracked domains preserve receivers and the RPC call signature", async (t) => {
  const ctx = context({
    "server-cards": false,
    "client-credentials": false,
    "enterprise-auth": false,
    tasks: {},
    events: false,
  })
  const host = ctx.host as any
  const originalSetup = tasks.setup
  const state = new WeakMap<object, string>()
  const instrument = (domain: any, name: string) => {
    state.set(domain, name)
    domain.read = function (this: object) {
      return state.get(this)
    }
    Object.defineProperty(domain, "secret", {
      get: function (this: object) {
        return state.get(this)
      },
    })
  }
  instrument(host.tool, "tool")
  instrument(host.command, "command")
  instrument(host.mcp, "mcp")
  const register = host.rpc.register
  const rpc = function (this: object) {
    return state.get(this)
  }
  Object.assign(rpc, { register })
  host.rpc = rpc
  instrument(rpc, "rpc")

  tasks.setup = async (options) => {
    for (const [name, domain] of Object.entries({
      tool: options.tool,
      command: options.command,
      mcp: options.mcp,
      rpc: options.rpc,
    })) {
      const receiver = domain as any
      assert.equal(receiver.read(), name)
      assert.equal(receiver.secret, name)
    }
    assert.equal((options.rpc as any)(), "rpc")
    return originalSetup(options)
  }
  t.after(() => {
    tasks.setup = originalSetup
  })
  const stop = await plugin.setup(host)
  t.after(stop)
  await stop()
})

test("fatal disposal failure is retried before a fresh setup", async (t) => {
  const ctx = context({
    "server-cards": false,
    "client-credentials": false,
    "enterprise-auth": false,
    tasks: false,
    events: false,
  })
  const host = ctx.host as any
  const originalTool = host.tool.transform
  const originalCommand = host.command.transform
  let failDispose = true
  host.tool.transform = async (fn: any) => {
    let status = false
    const registration = await originalTool((editor: any) =>
      fn({
        add(value: any) {
          if (value.name === "mcp_extensions_status") status = true
          editor.add(value)
        },
      }),
    )
    if (!status) return registration
    const dispose = registration.dispose.bind(registration)
    return {
      ...registration,
      dispose: async () => {
        if (failDispose) {
          failDispose = false
          throw new Error("injected fatal disposal failure")
        }
        await dispose()
      },
    }
  }
  let fatal = true
  host.command.transform = async (fn: any) => {
    if (fatal) {
      fatal = false
      throw new Error("fatal status command")
    }
    return originalCommand(fn)
  }

  await assert.rejects(plugin.setup(host), /MCP extension setup and cleanup failed/)
  assert.equal(failDispose, false)
  assert.equal(ctx.tools.has("mcp_extensions_status"), true)

  const retry = await plugin.setup(host)
  t.after(retry)
  assert.equal(ctx.tools.has("mcp_extensions_status"), true)
  await retry()
  assert.equal(ctx.tools.size, 0)
  assert.equal(ctx.commands.size, 0)
})

test("re-setup drains delayed late disposal failures and retry removes the orphan", async (t) => {
  const ctx = context({
    "server-cards": false,
    "client-credentials": false,
    "enterprise-auth": false,
    tasks: {},
    events: false,
  })
  const host = ctx.host as any
  const originalSetup = tasks.setup
  const original = host.tool.transform
  let captured: any
  let late: Promise<unknown> | undefined
  let resolve: (value: any) => void = () => {}
  const deferred = new Promise<any>((done) => {
    resolve = done
  })
  let first = true
  host.tool.transform = (fn: any) => {
    if (first) {
      first = false
      captured = fn
      return deferred
    }
    return original(fn)
  }
  tasks.setup = (tracked) => {
    late = tracked.tool.transform((editor: any) => editor.add({ name: "orphan" }))
    void late.catch(() => {})
    throw new Error("synchronous setup failure")
  }
  t.after(() => {
    tasks.setup = originalSetup
    host.tool.transform = original
  })

  const stop = await plugin.setup(host)
  t.after(stop)
  await stop()
  const registration = await original(captured)
  const dispose = registration.dispose.bind(registration)
  let release: () => void = () => {}
  const gate = new Promise<void>((done) => {
    release = done
  })
  let markStarted: () => void = () => {}
  const started = new Promise<void>((done) => {
    markStarted = done
  })
  let disposals = 0
  registration.dispose = async () => {
    disposals++
    if (disposals === 1) {
      markStarted()
      await gate
      throw new Error("delayed late disposal failure")
    }
    if (disposals === 2) throw new Error("retained late disposal failure")
    await dispose()
  }
  resolve(registration)
  await started
  assert.ok(late)

  host.options = {
    "server-cards": false,
    "client-credentials": false,
    "enterprise-auth": false,
    tasks: false,
    events: false,
  }
  const retrying = plugin.setup(host)
  const rejection = assert.rejects(retrying, (error: unknown) => {
    assert.ok(error instanceof AggregateError)
    assert.deepEqual(
      error.errors.map((cause: Error) => cause.message),
      ["delayed late disposal failure", "retained late disposal failure"],
    )
    return true
  })
  release()
  await rejection
  assert.equal(disposals, 2)
  assert.equal(ctx.tools.has("orphan"), true)

  const retry = await plugin.setup(host)
  t.after(retry)
  assert.equal(disposals, 3)
  assert.equal(ctx.tools.has("orphan"), false)
  assert.equal(ctx.tools.has("mcp_extensions_status"), true)
  await retry()
  assert.equal(ctx.tools.has("orphan"), false)
  assert.equal(ctx.tools.size, 0)
  assert.equal(ctx.commands.size, 0)
})

test("re-setup repeats draining when late work arrives during disposal", async (t) => {
  const ctx = context({
    "server-cards": false,
    "client-credentials": false,
    "enterprise-auth": false,
    tasks: {},
    events: false,
  })
  const host = ctx.host as any
  const originalSetup = tasks.setup
  const original = host.tool.transform
  let trackedContext: any
  let firstDisposals = 0
  let orphanDisposals = 0
  let markSecondStarted: () => void = () => {}
  const secondStarted = new Promise<void>((done) => {
    markSecondStarted = done
  })
  let releaseSecond: () => void = () => {}
  const secondGate = new Promise<void>((done) => {
    releaseSecond = done
  })
  let markReStarted: () => void = () => {}
  const reStarted = new Promise<void>((done) => {
    markReStarted = done
  })
  let releaseRe: () => void = () => {}
  const reGate = new Promise<void>((done) => {
    releaseRe = done
  })
  host.tool.transform = async (fn: any) => {
    let name = ""
    const registration = await original((editor: any) =>
      fn({
        add(value: any) {
          name = value.name
          editor.add(value)
        },
      }),
    )
    if (name === "first") {
      const dispose = registration.dispose.bind(registration)
      return {
        ...registration,
        dispose: async () => {
          firstDisposals++
          if (firstDisposals === 1) throw new Error("retain first registration")
          if (firstDisposals === 2) {
            markSecondStarted()
            await secondGate
          }
          await dispose()
        },
      }
    }
    if (name === "orphan") {
      const dispose = registration.dispose.bind(registration)
      return {
        ...registration,
        dispose: async () => {
          orphanDisposals++
          if (orphanDisposals === 1) throw new Error("arrival disposal failure")
          await dispose()
        },
      }
    }
    if (name === "re retired") {
      const dispose = registration.dispose.bind(registration)
      return {
        ...registration,
        dispose: async () => {
          markReStarted()
          await reGate
          await dispose()
        },
      }
    }
    return registration
  }
  tasks.setup = async (tracked) => {
    trackedContext = tracked
    await tracked.tool.transform((editor: any) => editor.add({ name: "first" }))
    return async () => {}
  }
  t.after(() => {
    tasks.setup = originalSetup
    host.tool.transform = original
    releaseSecond()
    releaseRe()
  })

  const stop = await plugin.setup(host)
  await assert.rejects(stop(), /MCP registration cleanup failed/)
  assert.equal(firstDisposals, 1)
  assert.equal(ctx.tools.has("first"), true)
  host.options = {
    "server-cards": false,
    "client-credentials": false,
    "enterprise-auth": false,
    tasks: false,
    events: false,
  }

  const retrying = plugin.setup(host)
  const rejection = assert.rejects(retrying, (error: unknown) => {
    assert.ok(error instanceof AggregateError)
    assert.deepEqual(
      error.errors.map((cause: Error) => cause.message),
      ["arrival disposal failure"],
    )
    return true
  })
  await secondStarted
  const late = trackedContext.tool.transform((editor: any) => editor.add({ name: "orphan" }))
  await late.catch(() => {})
  assert.equal(orphanDisposals, 1)
  assert.equal(ctx.tools.has("orphan"), true)
  releaseSecond()
  await rejection
  assert.equal(firstDisposals, 2)
  assert.equal(orphanDisposals, 2)
  assert.equal(ctx.tools.has("first"), false)
  assert.equal(ctx.tools.has("orphan"), false)

  const retry = await plugin.setup(host)
  t.after(retry)
  assert.equal(ctx.tools.has("mcp_extensions_status"), true)
  await retry()
  assert.equal(ctx.tools.has("orphan"), false)
  assert.equal(ctx.tools.size, 0)

  const another = await plugin.setup(host)
  t.after(another)
  assert.equal(ctx.tools.has("first"), false)
  assert.equal(ctx.tools.has("orphan"), false)
  await another()
  assert.equal(ctx.tools.size, 0)
  assert.equal(ctx.commands.size, 0)

  const reRetired = trackedContext.tool.transform((editor: any) => editor.add({ name: "re retired" }))
  void reRetired.catch(() => {})
  await reStarted
  assert.equal(ctx.tools.has("re retired"), true)
  const reSetup = plugin.setup(host)
  releaseRe()
  const reStop = await reSetup
  t.after(reStop)
  await reRetired
  assert.equal(ctx.tools.has("re retired"), false)
  assert.equal(ctx.tools.has("mcp_extensions_status"), true)
  await reStop()
  assert.equal(ctx.tools.has("re retired"), false)
  assert.equal(ctx.tools.size, 0)
  assert.equal(ctx.commands.size, 0)
})

test("older closed work is drained before new status registration", async (t) => {
  const ctx = context({
    "server-cards": false,
    "client-credentials": false,
    "enterprise-auth": false,
    tasks: {},
    events: false,
  })
  const host = ctx.host as any
  const originalSetup = tasks.setup
  const original = host.tool.transform
  let oldContext: any
  let blockerDisposals = 0
  let orphanDisposals = 0
  let statusTransforms = 0
  let markBlockerStarted: () => void = () => {}
  const blockerStarted = new Promise<void>((done) => {
    markBlockerStarted = done
  })
  let releaseBlocker: () => void = () => {}
  const blockerGate = new Promise<void>((done) => {
    releaseBlocker = done
  })
  host.tool.transform = async (fn: any) => {
    let name = ""
    const registration = await original((editor: any) =>
      fn({
        add(value: any) {
          name = value.name
          editor.add(value)
        },
      }),
    )
    if (name === "mcp_extensions_status") statusTransforms++
    if (name === "blocker") {
      const dispose = registration.dispose.bind(registration)
      return {
        ...registration,
        dispose: async () => {
          blockerDisposals++
          if (blockerDisposals === 1) throw new Error("retained blocker")
          if (blockerDisposals === 2) {
            markBlockerStarted()
            await blockerGate
          }
          await dispose()
        },
      }
    }
    if (name === "orphan") {
      const dispose = registration.dispose.bind(registration)
      return {
        ...registration,
        dispose: async () => {
          orphanDisposals++
          if (orphanDisposals === 1) throw new Error("handoff orphan failure")
          await dispose()
        },
      }
    }
    return registration
  }
  tasks.setup = async (tracked) => {
    oldContext = tracked
    await tracked.tool.transform((editor: any) => editor.add({ name: "blocker" }))
    return async () => {}
  }
  t.after(() => {
    tasks.setup = originalSetup
    host.tool.transform = original
    releaseBlocker()
  })

  const oldStop = await plugin.setup(host)
  await assert.rejects(oldStop(), /MCP registration cleanup failed/)
  assert.equal(blockerDisposals, 1)
  assert.equal(ctx.tools.has("blocker"), true)
  statusTransforms = 0
  host.options = {
    "server-cards": false,
    "client-credentials": false,
    "enterprise-auth": false,
    tasks: false,
    events: false,
  }

  const retrying = plugin.setup(host)
  const rejection = assert.rejects(retrying, (error: unknown) => {
    assert.ok(error instanceof AggregateError)
    assert.deepEqual(
      error.errors.map((cause: Error) => cause.message),
      ["handoff orphan failure"],
    )
    return true
  })
  await blockerStarted
  const orphan = oldContext.tool.transform((editor: any) => editor.add({ name: "orphan" }))
  await orphan.catch(() => {})
  assert.equal(orphanDisposals, 1)
  releaseBlocker()
  await rejection
  assert.equal(statusTransforms, 0)
  assert.equal(blockerDisposals, 2)
  assert.equal(orphanDisposals, 2)
  assert.equal(ctx.tools.has("blocker"), false)
  assert.equal(ctx.tools.has("orphan"), false)

  const retry = await plugin.setup(host)
  t.after(retry)
  assert.equal(statusTransforms, 1)
  assert.equal(ctx.tools.has("mcp_extensions_status"), true)
  await retry()
  assert.equal(ctx.tools.size, 0)
  assert.equal(ctx.commands.size, 0)
})

test("current failed attempt late work preserves successful siblings", async (t) => {
  const ctx = context({
    "server-cards": false,
    "client-credentials": false,
    "enterprise-auth": false,
    tasks: {},
    events: {},
  })
  const host = ctx.host as any
  const originalTasks = tasks.setup
  const originalEvents = events.setup
  const original = host.tool.transform
  let failedContext: any
  let orphanDisposals = 0
  host.tool.transform = async (fn: any) => {
    let name = ""
    const registration = await original((editor: any) =>
      fn({
        add(value: any) {
          name = value.name
          editor.add(value)
        },
      }),
    )
    if (name === "orphan") {
      const dispose = registration.dispose.bind(registration)
      return {
        ...registration,
        dispose: async () => {
          orphanDisposals++
          if (orphanDisposals === 1) throw new Error("current orphan failure")
          await dispose()
        },
      }
    }
    return registration
  }
  tasks.setup = async (tracked) => {
    failedContext = tracked
    await tracked.tool.transform((editor: any) => editor.add({ name: "failed" }))
    throw new Error("intentional current failure")
  }
  events.setup = async (options) => {
    await options.tool.transform((editor: any) => editor.add({ name: "sibling" }))
    const late = failedContext.tool.transform((editor: any) => editor.add({ name: "orphan" }))
    await late.catch(() => {})
  }
  t.after(() => {
    tasks.setup = originalTasks
    events.setup = originalEvents
    host.tool.transform = original
  })

  const stop = await plugin.setup(host)
  t.after(stop)
  const status = JSON.parse(await ctx.run("mcp_extensions_status", {})) as {
    failed: { extension: string }[]
  }
  assert.deepEqual(
    status.failed.map(({ extension }) => extension),
    ["tasks"],
  )
  assert.equal(ctx.tools.has("failed"), false)
  assert.equal(ctx.tools.has("sibling"), true)
  assert.equal(ctx.tools.has("orphan"), true)
  assert.equal(ctx.tools.has("mcp_extensions_status"), true)
  assert.equal(orphanDisposals, 1)

  await assert.rejects(stop(), /MCP registration cleanup failed/)
  assert.equal(orphanDisposals, 2)
  assert.equal(ctx.tools.has("orphan"), false)
  assert.equal(ctx.tools.has("sibling"), false)
  await stop()
  assert.equal(ctx.tools.size, 0)
  assert.equal(ctx.commands.size, 0)
})

test("newer generation stop does not drain an older owner", async (t) => {
  const ctx = context({
    "server-cards": false,
    "client-credentials": false,
    "enterprise-auth": false,
    tasks: {},
    events: false,
  })
  const host = ctx.host as any
  const originalSetup = tasks.setup
  const original = host.tool.transform
  let oldDisposals = 0
  host.tool.transform = async (fn: any) => {
    let name = ""
    const registration = await original((editor: any) =>
      fn({
        add(value: any) {
          name = value.name
          editor.add(value)
        },
      }),
    )
    if (name === "old") {
      const dispose = registration.dispose.bind(registration)
      return {
        ...registration,
        dispose: async () => {
          oldDisposals++
          if (oldDisposals === 1) throw new Error("old owner retained")
          await dispose()
        },
      }
    }
    return registration
  }
  tasks.setup = async (tracked) => {
    await tracked.tool.transform((editor: any) => editor.add({ name: "old" }))
    return async () => {}
  }
  t.after(() => {
    tasks.setup = originalSetup
    host.tool.transform = original
  })

  const oldStop = await plugin.setup(host)
  host.options = {
    "server-cards": false,
    "client-credentials": false,
    "enterprise-auth": false,
    tasks: false,
    events: false,
  }
  const newStop = await plugin.setup(host)
  await assert.rejects(oldStop(), /MCP registration cleanup failed/)
  assert.equal(oldDisposals, 1)
  assert.equal(ctx.tools.has("old"), true)

  await newStop()
  assert.equal(oldDisposals, 1)
  assert.equal(ctx.tools.has("old"), true)
  await oldStop()
  assert.equal(oldDisposals, 2)
  assert.equal(ctx.tools.has("old"), false)
})

test("cleanup rejection is retried by the next older setup barrier", async (t) => {
  const ctx = context({
    "server-cards": false,
    "client-credentials": false,
    "enterprise-auth": false,
    tasks: {},
    events: {},
  })
  const host = ctx.host as any
  const originalTasks = tasks.setup
  const originalEvents = events.setup
  const original = host.tool.transform
  const originalCommand = host.command.transform
  let oldContext: any
  let failedContext: any
  let currentStatus: any
  let currentCommand: any
  let orphanDisposals = 0
  let siblingDisposals = 0
  let cleanups = 0
  let current = false
  host.tool.transform = async (fn: any) => {
    let name = ""
    const registration = await original((editor: any) =>
      fn({
        add(value: any) {
          name = value.name
          if (current && name === "mcp_extensions_status") currentStatus = value
          editor.add(value)
        },
      }),
    )
    if (name === "old orphan") {
      const dispose = registration.dispose.bind(registration)
      return {
        ...registration,
        dispose: async () => {
          orphanDisposals++
          if (orphanDisposals === 1) throw new Error("final older barrier failure")
          await dispose()
        },
      }
    }
    if (name === "sibling") {
      const dispose = registration.dispose.bind(registration)
      return {
        ...registration,
        dispose: async () => {
          siblingDisposals++
          await dispose()
        },
      }
    }
    return registration
  }
  host.command.transform = async (fn: any) => {
    let name = ""
    const registration = await originalCommand((editor: any) =>
      fn({
        add(value: any) {
          name = value.name
          if (current && name === "mcp-status") currentCommand = value
          editor.add(value)
        },
      }),
    )
    return registration
  }
  tasks.setup = async (tracked) => {
    oldContext = tracked
    throw new Error("intentional older failure")
  }
  events.setup = async (options) => {
    diagnostics(options).push({
      extension: "older",
      run: async () => [{ extension: "older", stage: "test", status: "ok", message: "older active" }],
    })
    ssoTargets(options).set("older", {} as any)
  }
  t.after(() => {
    tasks.setup = originalTasks
    events.setup = originalEvents
    host.tool.transform = original
    host.command.transform = originalCommand
  })

  const oldStop = await plugin.setup(host)
  t.after(oldStop)
  const oldStatus = ctx.tools.get("mcp_extensions_status")!
  const oldCommand = ctx.commands.get("mcp-status")!
  const readOldStatus = async () => {
    const result = await oldStatus.execute({}, call)
    return JSON.parse(result.content) as { checks: { message: string }[] }
  }
  assert.equal(diagnostics(host).length, 1)
  assert.deepEqual([...ssoTargets(host).keys()], ["older"])
  assert.equal((await readOldStatus()).checks[0].message, "older active")

  current = true
  host.options = {
    "server-cards": false,
    "client-credentials": false,
    "enterprise-auth": false,
    tasks: {},
    events: {},
  }
  tasks.setup = async (tracked) => {
    failedContext = tracked
    await tracked.tool.transform((editor: any) => editor.add({ name: "failed" }))
    throw new Error("intentional current failure")
  }
  ;(events as any).setup = async (options: any) => {
    await options.tool.transform((editor: any) => editor.add({ name: "sibling" }))
    const late = oldContext.tool.transform((editor: any) => editor.add({ name: "old orphan" }))
    await late.catch(() => {})
    return async () => {
      cleanups++
      if (cleanups === 1) throw new Error("cleanup rejects once")
    }
  }

  await assert.rejects(plugin.setup(host), (error: unknown) => {
    assert.ok(error instanceof AggregateError)
    const causes = error.errors.flatMap((cause) => (cause instanceof AggregateError ? cause.errors : [cause]))
    assert.deepEqual(
      causes.map((cause: Error) => cause.message),
      ["final older barrier failure", "cleanup rejects once"],
    )
    return true
  })
  assert.equal(orphanDisposals, 2)
  assert.equal(ctx.tools.has("old orphan"), false)
  assert.equal(ctx.tools.has("failed"), false)
  assert.ok(currentStatus)
  assert.ok(currentCommand)
  assert.equal(ctx.tools.get("mcp_extensions_status"), oldStatus)
  assert.equal(ctx.commands.get("mcp-status"), oldCommand)
  assert.notEqual(ctx.tools.get("mcp_extensions_status"), currentStatus)
  assert.notEqual(ctx.commands.get("mcp-status"), currentCommand)
  assert.equal(ctx.tools.has("sibling"), false)
  assert.equal(siblingDisposals, 1)
  assert.equal(cleanups, 1)
  assert.equal(diagnostics(host).length, 1)
  assert.deepEqual([...ssoTargets(host).keys()], ["older"])
  assert.equal((await readOldStatus()).checks[0].message, "older active")
  assert.ok(failedContext)

  host.options = {
    "server-cards": false,
    "client-credentials": false,
    "enterprise-auth": false,
    tasks: false,
    events: false,
  }
  const retry = await plugin.setup(host)
  t.after(retry)
  assert.equal(cleanups, 2)
  assert.equal(siblingDisposals, 1)
  assert.equal(ctx.tools.has("sibling"), false)
  assert.equal((await readOldStatus()).checks[0].message, "older active")
  assert.equal(ctx.tools.has("mcp_extensions_status"), true)
  await retry()
  await oldStop()
  assert.equal(ctx.tools.size, 0)
  assert.equal(ctx.commands.size, 0)
})

test("active generation probes and SSO targets follow stop order", async (t) => {
  const previousOlder = process.env.ACTIVE_OLDER_SECRET
  const previousNewer = process.env.ACTIVE_NEWER_SECRET
  delete process.env.ACTIVE_OLDER_SECRET
  delete process.env.ACTIVE_NEWER_SECRET
  t.after(() => {
    if (previousOlder === undefined) delete process.env.ACTIVE_OLDER_SECRET
    else Reflect.set(process.env, "ACTIVE_OLDER_SECRET", previousOlder)
    if (previousNewer === undefined) delete process.env.ACTIVE_NEWER_SECRET
    else Reflect.set(process.env, "ACTIVE_NEWER_SECRET", previousNewer)
  })
  const options = (name: string, secret: string) => ({
    "server-cards": false,
    "client-credentials": false,
    "enterprise-auth": {
      servers: {
        [name]: {
          url: `https://${name}.example.com/mcp`,
          auth: {
            type: "enterprise-auth",
            issuer: "https://issuer.example.com",
            clientId: "resource-client",
            secretEnv: secret,
            idpTokenEndpoint: "https://issuer.example.com/token",
            idpClientId: "sso-client",
            idpLogin: { issuer: "https://issuer.example.com", cache: "file" },
          },
        },
      },
    },
    tasks: false,
    events: false,
  })
  const status = async (tool: any) => {
    const result = await tool.execute({}, call)
    return JSON.parse(result.content) as { checks: { message: string }[] }
  }
  const run = async (olderFirst: boolean) => {
    const ctx = context(options("older", "ACTIVE_OLDER_SECRET"))
    const host = ctx.host as any
    const oldStop = await plugin.setup(host)
    t.after(oldStop)
    const oldStatus = ctx.tools.get("mcp_extensions_status")!
    assert.equal(diagnostics(host).length, 1)
    assert.deepEqual([...ssoTargets(host).keys()], ["older"])
    assert.match((await status(oldStatus)).checks[0].message, /ACTIVE_OLDER_SECRET/)

    host.options = options("newer", "ACTIVE_NEWER_SECRET")
    const newStop = await plugin.setup(host)
    t.after(newStop)
    const newStatus = ctx.tools.get("mcp_extensions_status")!
    assert.notEqual(newStatus, oldStatus)
    assert.equal(diagnostics(host).length, 1)
    assert.deepEqual([...ssoTargets(host).keys()], ["newer"])
    assert.match((await status(newStatus)).checks[0].message, /ACTIVE_NEWER_SECRET/)
    assert.match((await status(oldStatus)).checks[0].message, /ACTIVE_OLDER_SECRET/)

    if (olderFirst) {
      await oldStop()
      assert.equal(diagnostics(host).length, 1)
      assert.deepEqual([...ssoTargets(host).keys()], ["newer"])
      assert.match((await status(newStatus)).checks[0].message, /ACTIVE_NEWER_SECRET/)
      await newStop()
      assert.equal(diagnostics(host).length, 0)
      assert.equal(ssoTargets(host).size, 0)
    } else {
      await newStop()
      assert.equal(diagnostics(host).length, 1)
      assert.deepEqual([...ssoTargets(host).keys()], ["older"])
      assert.equal(ctx.tools.get("mcp_extensions_status"), oldStatus)
      assert.match((await status(oldStatus)).checks[0].message, /ACTIVE_OLDER_SECRET/)
      await oldStop()
      assert.equal(diagnostics(host).length, 0)
      assert.equal(ssoTargets(host).size, 0)
    }
  }

  await run(true)
  await run(false)

  const ctx = context(options("older", "ACTIVE_OLDER_SECRET"))
  const host = ctx.host as any
  const oldStop = await plugin.setup(host)
  t.after(oldStop)
  const oldStatus = ctx.tools.get("mcp_extensions_status")!
  host.options = { app: {} }
  await assert.rejects(plugin.setup(host), /Unknown MCP extension "app"/)
  assert.equal(diagnostics(host).length, 1)
  assert.deepEqual([...ssoTargets(host).keys()], ["older"])
  assert.match((await status(oldStatus)).checks[0].message, /ACTIVE_OLDER_SECRET/)
  const originalTool = host.tool.transform
  const originalCommand = host.command.transform
  let currentStatus: any
  host.tool.transform = async (fn: any) =>
    originalTool((editor: any) =>
      fn({
        add(value: any) {
          if (value.name === "mcp_extensions_status") currentStatus = value
          editor.add(value)
        },
      }),
    )
  host.command.transform = async () => {
    throw new Error("rejected current setup")
  }
  t.after(() => {
    host.tool.transform = originalTool
    host.command.transform = originalCommand
  })
  host.options = {
    "server-cards": false,
    "client-credentials": false,
    "enterprise-auth": false,
    tasks: false,
    events: false,
  }

  await assert.rejects(plugin.setup(host), /rejected current setup/)
  assert.ok(currentStatus)
  assert.equal(ctx.tools.get("mcp_extensions_status"), oldStatus)
  assert.equal(diagnostics(host).length, 1)
  assert.deepEqual([...ssoTargets(host).keys()], ["older"])
  assert.match((await status(oldStatus)).checks[0].message, /ACTIVE_OLDER_SECRET/)
  await oldStop()
  assert.equal(diagnostics(host).length, 0)
  assert.equal(ssoTargets(host).size, 0)
})

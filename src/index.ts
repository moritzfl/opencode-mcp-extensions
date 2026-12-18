import type { Plugin, Rpc } from "@opencode/plugin"
import type { Registration } from "@opencode/plugin/promise/registration"
import type { RpcHandlers } from "@opencode/plugin/promise/rpc"
import { fromJsonSchema } from "@modelcontextprotocol/client"
import { authPlugin } from "./auth/plugin.ts"
import { activateSsoTargets, registerSsoCommands, scopeSsoTargets } from "./auth/commands.ts"
import events from "./events.ts"
import serverCards from "./server-cards.ts"
import tasks from "./tasks.ts"
import type { Enterprise } from "./shared/config.ts"
import { activateDiagnostics, scopeDiagnostics, type Check, type Probe } from "./shared/diagnostics.ts"
import { message, object } from "./shared/types.ts"
import { version } from "./shared/version.ts"

type CleanupOperation = {
  run: Plugin.Cleanup
}
type Generation = {
  ctx: Plugin.Context
  epoch: number
  attempts: Set<RegistrationAttempt>
  probes: Probe[]
  targets: Map<string, Enterprise>
  cleanups: CleanupOperation[]
  cleanup: Promise<void>
}
type RegistrationAttempt = {
  generation: Generation
  registrations: Registration[]
  pending: Set<Promise<Registration>>
  late: Set<Promise<Registration>>
  errors: Map<Promise<Registration>, unknown>
  closed: boolean
  cleanup: Promise<void>
}
type ContextState = {
  epoch: number
  retirementEpoch: number
  retired: Set<RegistrationAttempt>
  retiredCleanups: Set<Generation>
}
const contexts = new WeakMap<Plugin.Context, ContextState>()

function contextState(ctx: Plugin.Context): ContextState {
  let state = contexts.get(ctx)
  if (!state) {
    state = { epoch: 0, retirementEpoch: 0, retired: new Set(), retiredCleanups: new Set() }
    contexts.set(ctx, state)
  }
  return state
}

function createGeneration(ctx: Plugin.Context): Generation {
  const state = contextState(ctx)
  return {
    ctx,
    epoch: ++state.epoch,
    attempts: new Set(),
    probes: [],
    targets: new Map(),
    cleanups: [],
    cleanup: Promise.resolve(),
  }
}

function createAttempt(generation: Generation): RegistrationAttempt {
  const attempt: RegistrationAttempt = {
    generation,
    registrations: [],
    pending: new Set(),
    late: new Set(),
    errors: new Map(),
    closed: false,
    cleanup: Promise.resolve(),
  }
  generation.attempts.add(attempt)
  return attempt
}

function closeAttempt(attempt: RegistrationAttempt) {
  attempt.closed = true
  for (const pending of attempt.pending) void pending.catch(() => {})
}

function retireAttempt(attempt: RegistrationAttempt) {
  closeAttempt(attempt)
  const state = contextState(attempt.generation.ctx)
  state.retirementEpoch++
  state.retired.add(attempt)
}

function removeRetiredAttempt(attempt: RegistrationAttempt) {
  const state = contextState(attempt.generation.ctx)
  if (state.retired.delete(attempt)) state.retirementEpoch++
}

function retireCleanups(generation: Generation) {
  if (!generation.cleanups.length) return
  const state = contextState(generation.ctx)
  state.retirementEpoch++
  state.retiredCleanups.add(generation)
}

function removeRetiredCleanups(generation: Generation) {
  const state = contextState(generation.ctx)
  if (state.retiredCleanups.delete(generation)) state.retirementEpoch++
}

function attemptIdle(attempt: RegistrationAttempt) {
  return attempt.registrations.length === 0 && attempt.pending.size === 0
}

function hasOlderRetired(ctx: Plugin.Context, epoch: number) {
  const state = contextState(ctx)
  return (
    [...state.retired].some((attempt) => attempt.generation.epoch < epoch) ||
    [...state.retiredCleanups].some((generation) => generation.epoch < epoch)
  )
}

async function exclusive<T>(owner: { cleanup: Promise<void> }, operation: () => Promise<T>): Promise<T> {
  const previous = owner.cleanup
  let release: () => void = () => {}
  const current = new Promise<void>((done) => {
    release = done
  })
  owner.cleanup = previous.then(() => current)
  await previous
  try {
    return await operation()
  } finally {
    release()
  }
}

function trackRegistration<T extends Registration>(
  initiate: () => Promise<T>,
  attempt: RegistrationAttempt,
): Promise<T> {
  const { promise: tracked, resolve, reject } = Promise.withResolvers<T>()
  attempt.pending.add(tracked)
  void tracked.catch(() => {})
  // Closed initiation is retired and pending before the host is invoked.
  if (attempt.closed) retireAttempt(attempt)
  let pending: Promise<T>
  try {
    pending = initiate()
  } catch (error) {
    attempt.pending.delete(tracked)
    reject(error)
    throw error
  }
  void pending.then(
    async (registration) => {
      if (!attempt.closed) {
        attempt.pending.delete(tracked)
        attempt.registrations.push(registration)
        resolve(registration)
        return
      }
      attempt.late.add(tracked)
      retireAttempt(attempt)
      try {
        await registration.dispose()
        attempt.pending.delete(tracked)
        attempt.late.delete(tracked)
        resolve(registration)
      } catch (error) {
        attempt.errors.set(tracked, error)
        attempt.registrations.push(registration)
        reject(error)
      }
    },
    (error) => {
      attempt.pending.delete(tracked)
      reject(error)
    },
  )
  return tracked
}

function proxyDomain<T extends object>(domain: T, trackedProperty: string, replacement: unknown): T {
  return new Proxy(domain, {
    get(target, property) {
      if (property === trackedProperty) return replacement
      const value = Reflect.get(target, property, target)
      return typeof value === "function" ? value.bind(target) : value
    },
    apply(target, _thisArg, args) {
      if (typeof target !== "function") throw new TypeError("MCP domain is not callable")
      return Reflect.apply(target, target, args)
    },
  })
}

function trackedTransforms<Input, T extends { transform: (callback: (input: Input) => void) => Promise<Registration> }>(
  domain: T,
  attempt: RegistrationAttempt,
): T {
  return proxyDomain(domain, "transform", (callback: (input: Input) => void) =>
    trackRegistration(() => domain.transform(callback), attempt),
  )
}

function trackedContext(ctx: Plugin.Context, attempt: RegistrationAttempt): Plugin.Context {
  const scoped = scopeSsoTargets(scopeDiagnostics(ctx, attempt.generation.probes), attempt.generation.targets)
  const register = <const D extends Rpc.PortableDefinition>(definition: D, handlers: RpcHandlers<NoInfer<D>>) =>
    trackRegistration(() => scoped.rpc.register(definition, handlers), attempt)
  return {
    ...scoped,
    tool: trackedTransforms(scoped.tool, attempt),
    command: trackedTransforms(scoped.command, attempt),
    mcp: trackedTransforms(scoped.mcp, attempt),
    rpc: proxyDomain(scoped.rpc, "register", register),
  }
}

async function disposeRegistrations(registrations: Registration[], start = 0, errors: unknown[] = []) {
  for (let index = registrations.length - 1; index >= start; index--) {
    try {
      await registrations[index].dispose()
      registrations.splice(index, 1)
    } catch (error) {
      errors.push(error)
    }
  }
  if (errors.length) throw new AggregateError(errors, "MCP registration cleanup failed")
}

async function drainPending(attempt: RegistrationAttempt, waitInitial: boolean) {
  const errors: unknown[] = []
  while (true) {
    const pending = [...attempt.pending].filter((promise) => waitInitial || attempt.late.has(promise))
    if (!pending.length) break
    await Promise.allSettled(pending)
    for (const [promise, error] of attempt.errors) {
      errors.push(error)
      attempt.pending.delete(promise)
      attempt.late.delete(promise)
      attempt.errors.delete(promise)
    }
  }
  return errors
}

async function drainAttempt(attempt: RegistrationAttempt, waitInitial: boolean) {
  return exclusive(attempt, async () => {
    while (true) {
      closeAttempt(attempt)
      const errors = await drainPending(attempt, waitInitial)
      await disposeRegistrations(attempt.registrations, 0, errors)
      if (attemptIdle(attempt)) {
        removeRetiredAttempt(attempt)
        return
      }
      if (!waitInitial) return
    }
  })
}

async function drainGenerationCleanups(generation: Generation) {
  return exclusive(generation, async () => {
    const errors: unknown[] = []
    while (generation.cleanups.length) {
      const operations = [...generation.cleanups]
      const results = await Promise.allSettled(operations.map(async (operation) => operation.run()))
      for (const [index, operation] of operations.entries()) {
        const result = results[index]
        if (result.status === "fulfilled") {
          const current = generation.cleanups.indexOf(operation)
          if (current >= 0) generation.cleanups.splice(current, 1)
        } else {
          console.error("MCP extension cleanup failed:", result.reason)
          errors.push(result.reason)
        }
      }
      if (errors.length) break
    }
    if (!generation.cleanups.length) removeRetiredCleanups(generation)
    return errors
  })
}

async function drainOlder(ctx: Plugin.Context, epoch: number) {
  const state = contextState(ctx)
  const errors: unknown[] = []
  while (true) {
    try {
      const generation = [...state.retiredCleanups].find((candidate) => candidate.epoch < epoch)
      if (generation) {
        const cleanupErrors = await drainGenerationCleanups(generation)
        if (cleanupErrors.length) {
          errors.push(...cleanupErrors)
          break
        }
        continue
      }
      const attempt = [...state.retired].find((candidate) => candidate.generation.epoch < epoch)
      if (!attempt) break
      await drainAttempt(attempt, true)
    } catch (error) {
      errors.push(error)
      break
    }
  }
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1) throw new AggregateError(errors, "MCP registration cleanup failed")
}

async function drainOlderStable(ctx: Plugin.Context, epoch: number) {
  const state = contextState(ctx)
  while (true) {
    const retirementEpoch = state.retirementEpoch
    await drainOlder(ctx, epoch)
    if (retirementEpoch === state.retirementEpoch && !hasOlderRetired(ctx, epoch)) return
  }
}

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
    const generation = createGeneration(ctx)
    const loaded: string[] = []
    const disabled: string[] = []
    const failed: { extension: string; error: string }[] = []
    const probes = generation.probes
    const targets = generation.targets
    const root = createAttempt(generation)
    const tracked = trackedContext(ctx, root)
    let deactivateDiagnostics = () => {}
    let deactivateTargets = () => {}
    let stopped = false
    let stopping: Promise<void> | undefined
    const stop = async () => {
      retireCleanups(generation)
      for (const attempt of generation.attempts) retireAttempt(attempt)
      const idle =
        generation.cleanups.length === 0 &&
        [...generation.attempts].every((attempt) => attempt.registrations.length === 0 && attempt.pending.size === 0)
      if (stopped && idle) return
      if (stopping) return stopping
      stopped = false
      const promise = (async () => {
        const errors: unknown[] = []
        try {
          errors.push(...(await drainGenerationCleanups(generation)))
          for (const attempt of generation.attempts) {
            try {
              await drainAttempt(attempt, false)
            } catch (error) {
              errors.push(error)
            }
          }
          if (errors.length === 1) throw errors[0]
          if (errors.length > 1) throw new AggregateError(errors, "MCP registration cleanup failed")
        } finally {
          deactivateDiagnostics()
          deactivateTargets()
          deactivateDiagnostics = () => {}
          deactivateTargets = () => {}
        }
      })()
      stopping = promise
      try {
        await promise
        stopped = true
      } finally {
        if (stopping === promise) stopping = undefined
      }
    }

    try {
      await drainOlderStable(ctx, generation.epoch)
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

      deactivateDiagnostics = activateDiagnostics(ctx, probes)
      deactivateTargets = activateSsoTargets(ctx, targets)
      for (const [name, extension] of Object.entries(extensions)) {
        const options = ctx.options[name] ?? {}
        if (options === false) {
          disabled.push(name)
          continue
        }
        const before = probes.length
        const beforeTargets = new Map(targets)
        const attempt = createAttempt(generation)
        const attemptContext = trackedContext(ctx, attempt)
        try {
          const cleanup = await extension.setup({ ...attemptContext, options })
          if (cleanup) generation.cleanups.push({ run: cleanup })
          loaded.push(name)
        } catch (error) {
          retireAttempt(attempt)
          try {
            await drainAttempt(attempt, false)
          } catch (cleanupError) {
            throw new AggregateError([error, cleanupError], `MCP extension "${name}" setup and cleanup failed`)
          } finally {
            probes.length = before
            targets.clear()
            for (const [target, auth] of beforeTargets) targets.set(target, auth)
          }
          const detail = message(error)
          failed.push({ extension: name, error: detail })
          console.error(`MCP extension "${name}" failed to load: ${detail}`)
        }
      }
      await registerSsoCommands(tracked, targets)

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

      await tracked.tool.transform((editor) =>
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

      await tracked.command.transform((editor) =>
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

      // Final stability is checked in setup's turn, immediately before returning stop.
      const state = contextState(ctx)
      while (true) {
        const retirementEpoch = state.retirementEpoch
        await drainOlder(ctx, generation.epoch)
        if (retirementEpoch === state.retirementEpoch && !hasOlderRetired(ctx, generation.epoch)) break
      }
      return stop
    } catch (error) {
      try {
        await stop()
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], "MCP extension setup and cleanup failed")
      }
      throw error
    }
  },
} satisfies Plugin.Plugin

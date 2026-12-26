import { randomUUID } from "node:crypto"
import { setTimeout as sleep } from "node:timers/promises"
import type { Plugin } from "@opencode/plugin"
import { fromJsonSchema } from "@modelcontextprotocol/client"
import {
  TASKS_EXTENSION_ID_V2,
  CallToolResultV2Schema,
  CreateTaskResultV2Schema,
  GetTaskResultV2Schema,
  InputResponsesV2Schema,
  UpdateTaskResultV2Schema,
  CancelTaskResultV2Schema,
  ElicitResultV2Schema,
  type DetailedTaskV2,
  type ElicitResultV2,
} from "@modelcontextprotocol/ext-tasks/core/v2"
import { Schema as S } from "effect"
import { probeServers } from "./auth/diagnostic.ts"
import { registerSso } from "./auth/commands.ts"
import { servers, strict } from "./shared/config.ts"
import { registerProbe } from "./shared/diagnostics.ts"
import {
  catalog,
  fingerprint,
  permit,
  upstreams,
  visibleError,
  visibleResult,
  visibleToModel,
} from "./shared/client.ts"
import { object, asJson, message, type Args, type PermissionCall, type ToolCall } from "./shared/types.ts"
import { input } from "./shared/schema.ts"
import { argumentHeaders } from "./shared/headers.ts"
import { taskWire } from "./tasks/wire.ts"
import { taskForm } from "./tasks/forms.ts"
import { numberedQuestion, requestCode } from "./tasks/choices.ts"
import { TaskForms, type PendingForms } from "./tasks/rpc.ts"

const initial = {
  parse(value: unknown) {
    return object(value) && value.resultType === "task"
      ? CreateTaskResultV2Schema.parse(value)
      : CallToolResultV2Schema.parse(value)
  },
}
const recordSchema = S.Struct({
  handle: S.String,
  taskId: S.String,
  server: S.String,
  tool: S.String,
  binding: S.String,
  sessionID: S.String,
  pollIntervalMs: S.Number,
  notified: S.optionalKey(S.String),
  notifiedInput: S.optionalKey(S.String),
  answered: S.optionalKey(S.Array(S.String)),
})
type TaskRecord = typeof recordSchema.Type
type TaskProgress = Pick<DetailedTaskV2, "status" | "statusMessage">
type TaskWatch = {
  record: TaskRecord
  forms?: NonNullable<ReturnType<typeof taskForm>>[]
  answered: Set<string>
  notified?: string
  saving: Promise<void>
  dirty: boolean
  submitting: Map<string, Promise<void>>
  status: string
  statusMessage?: string
  cancellationRequested?: boolean
  cancelling?: Promise<void>
}
type Synthetic = Parameters<Plugin.Context["session"]["synthetic"]>[0]
type UpstreamPool = ReturnType<typeof upstreams>
const terminal = (status: string) => ["completed", "failed", "cancelled"].includes(status)
const terminalFingerprint = (handle: string) => fingerprint([handle, "terminal"])
const handleInput = input<{ handle: string }>({ handle: { type: "string", format: "uuid" } })
const requestMeta = (sessionID: string) => ({ "ai.opencode/sessionID": sessionID })
const waitTime = (ms?: number) => Math.max(500, Math.min(2_147_483_647, ms ?? 3000))

const implementation = {
  id: "mcp-tasks",
  async setup(ctx: Plugin.Context, capture: (pool: UpstreamPool) => void) {
    const config = S.decodeUnknownSync(S.Struct({ servers: S.optionalKey(servers) }), strict)(ctx.options).servers ?? {}
    const pool = upstreams(ctx, config, TASKS_EXTENSION_ID_V2, {
      capabilities: { elicitation: { form: {}, url: {} } },
      serverPrefix: "tasks/",
    })
    capture(pool)
    registerProbe(ctx, {
      extension: "mcp-tasks",
      run: ({ live, signal }) =>
        probeServers("mcp-tasks", config, pool, live, signal, (tools) => {
          const count = tools.filter(visibleToModel).length
          if (!count)
            return { status: "warn", message: "MCP Tasks negotiated, but no model-visible tools are available." }
          return { status: "ok", message: `MCP Tasks negotiated on MCP 2026-07-28; ${count} model-visible tool(s).` }
        }),
    })
    const prefix = `tasks:${fingerprint([ctx.location.directory, ctx.location.workspaceID])}:`
    const running = new Map<string, { task: TaskWatch; done: Promise<void> }>()
    const channels = new WeakMap<Awaited<ReturnType<typeof pool.get>>, ReturnType<typeof taskWire>>()
    const forms = await ctx.rpc.register(TaskForms, {
      async pending(input) {
        const { sessionID } = input as { sessionID: string }
        const result: PendingForms = { forms: [], checking: [] }
        for (const { task } of running.values()) {
          if (task.record.sessionID !== sessionID) continue
          const { handle } = task.record
          if (task.forms) result.forms.push(...task.forms.map(({ form }) => ({ handle, form })))
          else result.checking.push(handle)
        }
        return asJson(result)
      },
      async reply(input) {
        const { sessionID, handle, formID, answer } = input as {
          sessionID: string
          handle: string
          formID: string
          answer?: Record<string, unknown>
        }
        const task = running.get(handle)?.task
        const prompt = task?.forms?.find(({ form }) => form.id === formID)
        if (task?.record.sessionID !== sessionID || !prompt) return {}
        const reply = ElicitResultV2Schema.parse(
          answer === undefined
            ? { action: "cancel" }
            : {
                action: "accept",
                ...(prompt.urlMode ? {} : { content: prompt.approvalOnly ? {} : answer }),
              },
        )
        await respond(await check(handle, { sessionID }), prompt.key, reply, formID)
        return {}
      },
      async list(input) {
        const { sessionID } = input as { sessionID: string }
        return asJson({
          tasks: [...running.values()]
            .filter(({ task }) => task.record.sessionID === sessionID)
            .map(({ task }) => ({
              handle: task.record.handle,
              server: task.record.server,
              tool: task.record.tool,
              status: task.status,
              ...(task.statusMessage ? { statusMessage: task.statusMessage } : {}),
              forms: task.forms?.length ?? 0,
              ...(task.cancellationRequested && !terminal(task.status) ? { cancellationRequested: true } : {}),
            })),
        })
      },
      async cancel(input, { signal }) {
        const { sessionID, handle } = input as { sessionID: string; handle: string }
        await cancelTask(await check(handle, { sessionID }), signal)
        return {}
      },
    })
    function setForms(task: TaskWatch, next: NonNullable<TaskWatch["forms"]>) {
      const prev = task.forms
      if (prev?.length === next.length && next.every(({ form }, i) => form.id === prev[i].form.id)) return
      task.forms = next
      void forms.events.emit("changed", { sessionID: task.record.sessionID }).catch(() => {})
    }
    async function wire(server: string) {
      const client = await pool.get(server)
      if (!channels.has(client)) channels.set(client, taskWire(client, pool.info, pool.capabilities(server)))
      return channels.get(client)!
    }
    const storeKey = (handle: string) => `${prefix}task:${handle}`
    function save(task: TaskWatch) {
      task.dirty = true
      const saved = task.saving.then(async () => {
        if (!task.dirty) return
        task.dirty = false
        try {
          await ctx.storage.set(
            storeKey(task.record.handle),
            asJson({
              ...task.record,
              answered: [...task.answered],
              notified: task.notified,
              notifiedInput: undefined,
            }),
          )
        } catch (error) {
          task.dirty = true
          throw error
        }
      })
      task.saving = saved.catch(() => {})
      return saved
    }
    async function notify(task: TaskWatch, change: string, notification: Omit<Synthetic, "sessionID" | "id">) {
      if (change === task.notified) return
      await ctx.session.synthetic({
        ...notification,
        sessionID: task.record.sessionID,
        id: `msg_${change}`,
      })
      // Saving after delivery favors at-least-once notification if the process crashes between them.
      task.notified = change
      await save(task)
    }
    const binding = (server: string) => fingerprint(pool.config(server))
    async function check(handle: string, call: PermissionCall) {
      const record = await ctx.storage.get(storeKey(handle))
      if (
        !S.is(recordSchema)(record) ||
        record.sessionID !== call.sessionID ||
        binding(record.server) !== record.binding
      )
        throw new Error("Unknown task in this session and server configuration.")
      await permit(ctx, call, record.server, record.tool, { task: handle })
      return record
    }
    async function rpc<T>(
      record: TaskRecord,
      method: string,
      schema: { parse(value: unknown): T },
      params: Record<string, unknown>,
      signal: AbortSignal,
    ) {
      if (binding(record.server) !== record.binding) throw new Error("Server configuration changed.")
      const dispatch = await wire(record.server)
      return dispatch(method, { taskId: record.taskId, _meta: requestMeta(record.sessionID), ...params }, schema, {
        signal,
      })
    }
    async function snapshot(record: TaskRecord, signal: AbortSignal) {
      const state = await rpc(record, "tasks/get", GetTaskResultV2Schema, {}, signal)
      if (state.taskId !== record.taskId) throw new Error("MCP server returned a different task ID.")
      return state
    }
    async function cancelTask(record: TaskRecord, signal: AbortSignal) {
      const task = running.get(record.handle)?.task
      if (task?.cancellationRequested || (task && terminal(task.status))) return
      if (task?.cancelling) return task.cancelling
      const send = async () => {
        await rpc(record, "tasks/cancel", CancelTaskResultV2Schema, {}, AbortSignal.any([signal, pool.signal]))
        if (task && !terminal(task.status)) {
          task.cancellationRequested = true
          void forms.events.emit("changed", { sessionID: record.sessionID }).catch(() => {})
        }
      }
      const pending = send()
      if (task) task.cancelling = pending
      try {
        await pending
      } finally {
        if (task) task.cancelling = undefined
      }
    }
    function pendingRequests(state: Extract<DetailedTaskV2, { status: "input_required" }>, record: TaskRecord) {
      const answered = running.get(record.handle)?.task.answered ?? new Set(record.answered)
      return Object.entries(state.inputRequests).filter(([key]) => !answered.has(key))
    }
    function report(state: DetailedTaskV2, record: TaskRecord) {
      if (state.status === "completed") {
        // A task can finish with just a receipt. The SDK only checks that the
        // nested result is an object. A bad payload must not restart polling.
        const { result } = state
        const receipt =
          result.content == null && (object(result._meta) || Object.keys(result).every((key) => key === "resultType"))
        const parsed = CallToolResultV2Schema.safeParse({
          resultType: "complete",
          ...result,
          ...(receipt ? { content: [] } : {}),
        })
        if (!parsed.success || parsed.data.resultType !== "complete") return "Invalid MCP task tool result."
        return parsed.data.isError ? visibleError(parsed.data) : visibleResult(parsed.data)
      }
      if (state.status === "failed") return state.error.message
      if (state.status === "input_required") {
        const requests = pendingRequests(state, record)
        if (!requests.length) return "Response sent. Waiting for the MCP server to continue."
        return requests
          .map(([key, request]) => {
            const prompt = request.method === "elicitation/create" && taskForm(record, key, request.params)
            const question = prompt && numberedQuestion(prompt.form)
            if (!prompt || !question) return JSON.stringify({ [key]: request })
            const command = `/mcp-task-answer ${requestCode(prompt.form)}`
            return [
              question.prompt,
              ...question.options.map(
                ({ label, description }, index) => `${index + 1}. ${label}${description ? ` — ${description}` : ""}`,
              ),
              `Answer with \`${command} <number>\` or \`${command} dismiss\`.`,
            ].join("\n")
          })
          .join("\n\n")
      }
      return progressMessage(state, running.get(record.handle)?.task) ?? state.status
    }
    function progressMessage(state: TaskProgress, previous?: TaskWatch) {
      return state.statusMessage?.trim() || (previous?.status === state.status ? previous.statusMessage : undefined)
    }
    async function respond(record: TaskRecord, key: string, reply: ElicitResultV2, formID?: string) {
      const task = running.get(record.handle)?.task
      if (!task || terminal(task.status)) throw new Error("This MCP task is no longer waiting for input.")
      const current = task.submitting.get(key)
      if (current) return current
      if (task.answered.has(key)) {
        if (task.dirty) await save(task)
        return
      }
      const submit = (async () => {
        const state = await snapshot(record, pool.signal)
        const pending =
          state.status === "input_required" && Object.hasOwn(state.inputRequests, key)
            ? state.inputRequests[key]
            : undefined
        if (pending?.method !== "elicitation/create") {
          if (formID) return
          throw new Error("No pending elicitation with that key.")
        }
        if (formID && taskForm(record, key, pending.params)?.form.id !== formID) return
        const schema = pending.params.requestedSchema
        if (
          reply.action === "accept" &&
          object(schema) &&
          (await fromJsonSchema(schema)["~standard"].validate(reply.content ?? {})).issues
        )
          throw new Error("The response does not match the requested form.")
        const inputResponses = InputResponsesV2Schema.parse({ [key]: reply })
        await rpc(record, "tasks/update", UpdateTaskResultV2Schema, { inputResponses }, pool.signal)
        task.answered.add(key)
        await save(task)
        setForms(task, task.forms?.filter((prompt) => prompt.key !== key) ?? [])
        await ctx.session.synthetic({
          sessionID: record.sessionID,
          text: `Sent response to MCP task ${record.handle}.`,
          resume: false,
        })
      })()
      task.submitting.set(key, submit)
      try {
        await submit
      } finally {
        task.submitting.delete(key)
      }
    }
    async function follow(task: TaskWatch) {
      let delay = waitTime(task.record.pollIntervalMs)
      while (!pool.signal.aborted) {
        await sleep(delay, undefined, { signal: pool.signal, ref: false })
        const { record } = task
        if (record.binding !== binding(record.server)) return
        try {
          if (task.dirty) await save(task)
          const state = await snapshot(record, pool.signal)
          delay = waitTime(state.pollIntervalMs ?? record.pollIntervalMs)
          if (
            !terminal(state.status) &&
            state.pollIntervalMs !== undefined &&
            state.pollIntervalMs !== record.pollIntervalMs
          ) {
            task.record = { ...record, pollIntervalMs: state.pollIntervalMs }
            await save(task)
          }
          const statusMessage = progressMessage(state, task)
          if (task.status !== state.status || task.statusMessage !== statusMessage) {
            task.status = state.status
            task.statusMessage = statusMessage
            void forms.events.emit("changed", { sessionID: record.sessionID }).catch(() => {})
          }
          const requests = state.status === "input_required" ? pendingRequests(state, record) : []
          setForms(
            task,
            requests.flatMap(([key, request]) => {
              const prompt = request.method === "elicitation/create" && taskForm(record, key, request.params)
              return prompt ? [prompt] : []
            }),
          )
          if (state.status === "working") continue
          const input = state.status === "input_required"
          if (input && !requests.length) continue
          const change = input
            ? fingerprint([record.handle, state.status, Object.fromEntries(requests)])
            : terminalFingerprint(record.handle)
          // OpenCode can resume the session even when it deduplicates the message ID.
          await notify(task, change, {
            delivery: "queue",
            resume: true,
            description: `MCP task ${state.status}`,
            text: `MCP task ${record.handle} on ${record.server} (${record.tool}): ${state.status}\n${report(state, record)}`,
          })
          if (!input) {
            await Promise.allSettled(task.submitting.values())
            await ctx.storage.remove(storeKey(record.handle))
            return
          }
        } catch (error) {
          if (pool.signal.aborted) return
          // The upstream task no longer exists, typically because its TTL elapsed.
          if (object(error) && error.code === -32602) {
            task.status = "failed"
            await Promise.allSettled(task.submitting.values())
            try {
              await notify(task, terminalFingerprint(record.handle), {
                text: `MCP task ${record.handle} is no longer available.`,
              })
              await ctx.storage.remove(storeKey(record.handle))
              return
            } catch {
              if (pool.signal.aborted) return
            }
          }
          delay = Math.max(delay, Math.min(60000, delay * 2))
        }
      }
    }
    function watch(record: TaskRecord, initial?: TaskProgress) {
      if (!running.has(record.handle)) {
        const task: TaskWatch = {
          record,
          answered: new Set(record.answered),
          notified: record.notified ?? record.notifiedInput,
          saving: Promise.resolve(),
          dirty: false,
          submitting: new Map(),
          status: initial?.status ?? "working",
          statusMessage: initial && progressMessage(initial),
        }
        const done = follow(task)
          .catch((error) => {
            if (!pool.signal.aborted) console.error(`MCP task ${record.handle}: ${message(error)}`)
          })
          .finally(() => {
            running.delete(record.handle)
            setForms(task, [])
            void forms.events.emit("changed", { sessionID: record.sessionID }).catch(() => {})
          })
        running.set(record.handle, { task, done })
      }
    }
    const names = Object.keys(config)
    await ctx.tool.transform((editor) => {
      const add = <T>(
        name: string,
        description: string,
        schema: ReturnType<typeof input<T>>,
        execute: (value: T, call: ToolCall) => Promise<{ content: string }>,
      ) => editor.add({ name: `mcp_task_${name}`, description, input: schema, execute })
      add(
        "tools",
        `List task-capable server tools and input schemas. Servers: ${names.join(", ")}.`,
        input<{ server: string }>({ server: { type: "string" } }),
        async ({ server }, call) => {
          await permit(ctx, call, server, "list_tools", {})
          const tools = await catalog(await pool.get(server), call.signal)
          return {
            content: JSON.stringify(
              tools
                .filter(visibleToModel)
                .map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
            ),
          }
        },
      )
      add(
        "start",
        "Call an MCP tool. Returns its result or a durable task handle. The originating session receives completion.",
        input<{ server: string; tool: string; arguments: Args }>({
          server: { type: "string" },
          tool: { type: "string" },
          arguments: { type: "object" },
        }),
        async ({ server, tool, arguments: input }, call) => {
          await permit(ctx, call, server, tool, input)
          const client = await pool.get(server)
          const offered = (await catalog(client, call.signal)).find((t) => t.name === tool)
          if (!offered || !visibleToModel(offered)) throw new Error("Tool not available to the model.")
          const dispatch = await wire(server)
          const result = await dispatch(
            "tools/call",
            {
              name: tool,
              arguments: input,
              _meta: requestMeta(call.sessionID),
            },
            initial,
            { signal: call.signal, headers: argumentHeaders(offered.inputSchema, input) },
          )
          if (result.resultType === "input_required")
            throw new Error("This tool requires input before a task was created.")
          if (result.resultType !== "task") {
            if (result.isError) throw new Error(visibleError(result))
            return { content: visibleResult(result) }
          }
          const record = {
            handle: randomUUID(),
            taskId: result.taskId,
            server,
            tool,
            binding: binding(server),
            sessionID: call.sessionID,
            pollIntervalMs: result.pollIntervalMs ?? 3000,
          }
          await ctx.storage.set(storeKey(record.handle), asJson(record))
          watch(record, result)
          void forms.events.emit("changed", { sessionID: record.sessionID }).catch(() => {})
          return { content: JSON.stringify({ handle: record.handle, status: result.status }) }
        },
      )
      add(
        "status",
        "Read the current status or pending input of a task in this session.",
        handleInput,
        async ({ handle }, call) => {
          const record = await check(handle, call)
          const state = await snapshot(record, call.signal)
          return { content: `${state.status}\n${report(state, record)}` }
        },
      )
      add("cancel", "Request cooperative cancellation of a task.", handleInput, async ({ handle }, call) => {
        await cancelTask(await check(handle, call), call.signal)
        return { content: "Cancellation requested." }
      })
    })
    // The command is the fallback for clients without the Desktop form bridge.
    // Do not register an agent tool that can answer its own elicitation.
    await ctx.command.transform((editor) =>
      editor.add({
        name: "mcp-task-answer",
        description: "Answer a numbered MCP task question or submit a JSON response.",
        execute: async ({ sessionID, prompt }) => {
          const numbered = /^([\da-f]{12})\s+(\d+|dismiss)$/.exec(prompt.text.trim())
          if (numbered) {
            const [, code, answer] = numbered
            const matches = [...running.values()].flatMap(({ task }) =>
              task.record.sessionID === sessionID
                ? (task.forms ?? [])
                    .filter(({ form }) => requestCode(form) === code)
                    .map((prompt) => ({ handle: task.record.handle, prompt }))
                : [],
            )
            if (matches.length !== 1) throw new Error("No matching pending task question in this session.")
            const [{ handle, prompt: pending }] = matches
            const question = numberedQuestion(pending.form)
            if (!question) throw new Error("This request does not have numbered choices.")
            const reply = ElicitResultV2Schema.parse(
              answer === "dismiss"
                ? { action: "cancel" }
                : { action: "accept", content: question.answer(Number(answer)) },
            )
            await respond(await check(handle, { sessionID }), pending.key, reply, pending.form.id)
            return
          }
          const match = /^(\S+)\s+(\S+)\s+([\s\S]+)$/.exec(prompt.text.trim())
          if (!match)
            throw new Error(
              'Usage: /mcp-task-answer <code> <number|dismiss> or /mcp-task-answer <handle> <key> {"action":"accept","content":{...}}',
            )
          const [, handle, key, json] = match
          const reply = ElicitResultV2Schema.parse(JSON.parse(json))
          await respond(await check(handle, { sessionID }), key, reply)
        },
      }),
    )
    const restored: TaskRecord[] = []
    let after: string | undefined
    do {
      const page = await ctx.storage.scan({ prefix, after, limit: 100 })
      for (const { value } of page.entries) {
        if (S.is(recordSchema)(value) && Object.hasOwn(config, value.server) && binding(value.server) === value.binding)
          restored.push(value)
      }
      after = page.next
    } while (after)
    for (const record of restored) watch(record)
    for (const [name, definition] of Object.entries(config))
      if ("url" in definition) registerSso(ctx, `tasks/${name}`, definition)
    return async () => {
      const settled = Promise.allSettled(
        [...running.values()].flatMap(({ task, done }) => [done, ...task.submitting.values()]),
      )
      await pool.close()
      await settled
    }
  },
}

export default {
  id: implementation.id,
  async setup(ctx) {
    let pool: UpstreamPool | undefined
    try {
      return await implementation.setup(ctx, (value) => {
        pool = value
      })
    } catch (error) {
      await pool?.close()
      throw error
    }
  },
} satisfies Plugin.Plugin

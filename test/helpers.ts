import assert from "node:assert/strict"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { once } from "node:events"
import type { AddressInfo } from "node:net"
import type { TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { Client, SERVER_INFO_META_KEY, type ClientCapabilities } from "@modelcontextprotocol/client"
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio"
import type { Plugin } from "@opencode/plugin"
import type { Json } from "../src/shared/types.ts"

export const version = "2026-07-28"
export const prefix = `${SERVER_INFO_META_KEY.split("/")[0]}/`
export const info = { name: "fixture", version: "1" }

export function distFile(file: string) {
  return resolve(process.env.TEST_PLUGIN_DIST ?? "dist", file)
}

const complete = { resultType: "complete", ttlMs: 10000, cacheScope: "private" }
export function discovery(extensions: ClientCapabilities["extensions"]) {
  return {
    supportedVersions: [version],
    capabilities: { tools: {}, resources: {}, extensions },
    _meta: { [SERVER_INFO_META_KEY]: info },
  }
}
export function json(res: ServerResponse, value: unknown, status = 200, headers: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(value))
}
export async function http(
  t: TestContext,
  handler: (req: IncomingMessage, res: ServerResponse) => unknown,
): Promise<string> {
  const errors: unknown[] = []
  const server = createServer(async (req, res) => {
    try {
      await handler(req, res)
    } catch (error) {
      errors.push(error)
      if (!res.headersSent) json(res, {}, 500)
    }
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    if (errors.length) throw errors[0]
  })
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}
export async function body(req: IncomingMessage) {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk)
  return Buffer.concat(chunks).toString("utf8")
}
interface FixtureParams {
  name: string
  uri: string
  cursor: string | null
  maxAgeMs?: number
  maxEvents?: number
  arguments: Record<string, unknown>
  delivery: { mode: string; url: string; secret: string }
  inputResponses: Record<string, { action: string }>
  _meta: Record<string, { extensions: Record<string, unknown> }>
}
export class McpError extends Error {
  readonly code: number
  readonly data?: unknown
  constructor(code: number, message: string, data?: unknown) {
    super(message)
    this.code = code
    this.data = data
  }
}
export async function mcp(
  req: IncomingMessage,
  res: ServerResponse,
  handler: (method: string, params: FixtureParams) => unknown,
) {
  if (req.method !== "POST") {
    res.writeHead(405).end()
    return
  }
  const { id, method, params } = JSON.parse(await body(req))
  if (id === undefined) {
    res.writeHead(202).end()
    return
  }
  let result: unknown
  try {
    result = await handler(method, params)
  } catch (error) {
    if (error instanceof McpError)
      return json(res, { jsonrpc: "2.0", id, error: { code: error.code, message: error.message, data: error.data } })
    throw error
  }
  if (result === undefined) return json(res, { jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown method" } })
  json(res, { jsonrpc: "2.0", id, result: { ...complete, ...Object(result) } })
}
export async function stdio(
  t: TestContext,
  file: string,
  key: string,
  config: unknown,
  capabilities: ClientCapabilities = {},
) {
  const client = new Client(info, { versionNegotiation: { mode: { pin: version } }, capabilities })
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve(file)],
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter((pair): pair is [string, string] => pair[1] !== undefined),
      ),
      [key]: JSON.stringify(config),
    },
    stderr: "pipe",
  })
  t.after(() => client.close())
  await client.connect(transport, { timeout: 6000 })
  return client
}
export const call = {
  sessionID: "ses_fixture",
  agent: "build",
  messageID: "msg_fixture",
  id: "tool-fixture",
  signal: new AbortController().signal,
}
type Call = typeof call
type Tool = { name: string; execute(input: unknown, call: Call): Promise<{ content: string }> }
type Command = { name: string; execute(input: { sessionID: string; prompt: { text: string } }): Promise<void> }
type Handler = (input: unknown, context: { signal: AbortSignal }) => Promise<unknown>
function registry<T extends { name: string }>(map: Map<string, T>) {
  return {
    transform: async (fn: (editor: { add(value: T): void }) => void) => {
      const added = new Map<string, T>()
      fn({ add: (value) => added.set(value.name, value) })
      const previous = new Map<string, T | undefined>()
      for (const [name, value] of added) {
        previous.set(name, map.get(name))
        map.set(name, value)
      }
      let disposed = false
      return {
        dispose: async () => {
          if (disposed) return
          disposed = true
          for (const [name, value] of [...previous].reverse()) {
            if (value === undefined) map.delete(name)
            else map.set(name, value)
          }
        },
      }
    },
  }
}
export function context(options: unknown, store = new Map<string, Json>()) {
  const tools = new Map<string, Tool>(),
    commands = new Map<string, Command>()
  const servers = new Map<string, unknown>()
  const messages: { text: string }[] = [],
    permissions: { action: string }[] = []
  const handlers: Record<string, Handler> = {}
  // Test host implements exactly the plugin domains exercised by these fixtures.
  const host = {
    options,
    app: info,
    location: { directory: process.cwd() },
    tool: registry(tools),
    command: registry(commands),
    mcp: {
      transform: async (
        fn: (editor: { get(name: string): unknown; set(name: string, config: unknown): void }) => void,
      ) => {
        const changed = new Map<string, unknown>()
        fn({
          get: (name) => (changed.has(name) ? changed.get(name) : servers.get(name)),
          set: (name, config) => changed.set(name, config),
        })
        const previous = new Map<string, unknown>()
        for (const [name, config] of changed) {
          previous.set(name, servers.get(name))
          servers.set(name, config)
        }
        let disposed = false
        return {
          dispose: async () => {
            if (disposed) return
            disposed = true
            for (const [name, config] of [...previous].reverse()) {
              if (config === undefined) servers.delete(name)
              else servers.set(name, config)
            }
          },
        }
      },
      list: async () => ({ data: [...servers.keys()].map((name) => ({ name })) }),
      reload: async () => {},
    },
    permission: {
      assert: async (req: { action: string }) => {
        permissions.push(req)
      },
    },
    rpc: {
      register: async (_: unknown, impl: Record<string, Handler>) => {
        const previous = new Map<string, Handler | undefined>()
        for (const [name, handler] of Object.entries(impl)) {
          previous.set(name, handlers[name])
          handlers[name] = handler
        }
        let disposed = false
        return {
          events: { emit: async () => {} },
          dispose: async () => {
            if (disposed) return
            disposed = true
            for (const [name, handler] of [...previous].reverse()) {
              if (handler === undefined) delete handlers[name]
              else handlers[name] = handler
            }
          },
        }
      },
    },
    storage: {
      get: async (key: string) => store.get(key),
      set: async (key: string, v: Json) => store.set(key, structuredClone(v)),
      remove: async (key: string) => store.delete(key),
      scan: async ({ prefix }: { prefix: string }) => ({
        entries: [...store].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
      }),
    },
    session: {
      synthetic: async (req: { text: string }) => {
        messages.push(req)
      },
    },
  } as unknown as Plugin.Context
  return {
    host,
    tools,
    commands,
    servers,
    handlers,
    messages,
    permissions,
    async load() {
      const { default: plugin }: { default: Plugin.Plugin } = await import(pathToFileURL(distFile("server.js")).href)
      const stop = await plugin.setup(host)
      assert.equal(typeof stop, "function")
      return stop!
    },
    async run(name: string, input: unknown, sessionID = call.sessionID) {
      const tool = tools.get(name)
      assert.ok(tool, name)
      return (await tool.execute(input, { ...call, sessionID })).content
    },
    async command(name: string, text: string, sessionID = call.sessionID) {
      const cmd = commands.get(name)
      assert.ok(cmd, name)
      await cmd.execute({ sessionID, prompt: { text } })
    },
    async rpc<T>(name: string, input: unknown) {
      return (await handlers[name](input, call)) as T
    },
  }
}
export async function until<T>(check: () => T | Promise<T>, ms = 5000): Promise<NonNullable<T>> {
  const end = Date.now() + ms
  do {
    const result = await check()
    if (result) return result
    await delay(30)
  } while (Date.now() < end)
  throw new Error("Expected condition did not occur.")
}

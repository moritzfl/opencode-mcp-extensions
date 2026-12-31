import assert from "node:assert/strict"
import { test } from "node:test"
import { SdkError, SdkErrorCode, SdkHttpError, type Client } from "@modelcontextprotocol/client"
import { catalog, retryTransient, transientError } from "../src/shared/client.ts"
import { salvageReply, SalvagingStdioTransport } from "../src/shared/stdio.ts"
import { taskWire } from "../src/tasks/wire.ts"

test("tool catalog follows an empty page cursor", async () => {
  const cursors: (string | undefined)[] = []
  const client = {
    async listTools(params?: { cursor?: string }) {
      cursors.push(params?.cursor)
      return params?.cursor === ""
        ? { tools: [{ name: "second", inputSchema: { type: "object" } }] }
        : { tools: [{ name: "first", inputSchema: { type: "object" } }], nextCursor: "" }
    },
  } as unknown as Client
  const tools = await catalog(client, new AbortController().signal)
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["first", "second"],
  )
  assert.deepEqual(cursors, [undefined, ""])
})

test("temporary connection failures are transient and others are not", () => {
  const http = (status: number) =>
    new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, "HTTP " + status, { status, statusText: "" })
  for (const status of [408, 429, 500, 503]) assert.equal(transientError(http(status)), true, String(status))
  for (const status of [401, 404, 501]) assert.equal(transientError(http(status)), false, String(status))
  assert.equal(transientError(new SdkError(SdkErrorCode.RequestTimeout, "timed out")), true)
  const network = Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } })
  assert.equal(
    transientError(new SdkError(SdkErrorCode.EraNegotiationFailed, "probe failed", undefined, { cause: network })),
    true,
  )
  const limited = Object.assign(new TypeError("answered the probe with HTTP 429"), { status: 429 })
  assert.equal(
    transientError(new SdkError(SdkErrorCode.EraNegotiationFailed, "probe failed", undefined, { cause: limited })),
    true,
  )
  assert.equal(transientError(new Error("nope")), false)
})

test("transient connection attempts are retried and permanent ones are not", async () => {
  let attempts = 0
  const result = await retryTransient(async () => {
    attempts++
    if (attempts < 3)
      throw new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, "HTTP 429", { status: 429, statusText: "" })
    return "ok"
  })
  assert.equal(result, "ok")
  assert.equal(attempts, 3)

  attempts = 0
  await assert.rejects(
    retryTransient(async () => {
      attempts++
      throw new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, "HTTP 404", { status: 404, statusText: "" })
    }),
    /404/,
  )
  assert.equal(attempts, 1)
})

test("a salvaged reply keeps a complete reply after stray output and answers a malformed one", () => {
  assert.deepEqual(salvageReply('noise {"jsonrpc":"2.0","id":7,"result":{"ok":true}}'), {
    jsonrpc: "2.0",
    id: 7,
    result: { ok: true },
  })
  const malformed = salvageReply('{"jsonrpc":"2.0","id":"abc","result":', new SyntaxError("unexpected end"))
  assert.deepEqual(malformed, {
    jsonrpc: "2.0",
    id: "abc",
    error: { code: -32700, message: "MCP server sent an invalid reply: unexpected end" },
  })
  assert.equal(salvageReply('{"jsonrpc":"2.0","id":1,"method":"ping","params":'), undefined)
  assert.equal(salvageReply('{"jsonrpc":"2.0","id":"","result":'), undefined)
  assert.equal(salvageReply('{"jsonrpc":"2.0","id":9007199254740993,"result":'), undefined)
})

test("task wire settles a malformed local reply with its id instead of timing out", async (t) => {
  const script = [
    'const input = require("node:readline").createInterface({ input: process.stdin });',
    'input.on("line", (line) => {',
    "  const request = JSON.parse(line);",
    '  console.log(\'{"jsonrpc":"2.0","id":\' + JSON.stringify(request.id) + \',"result":\');',
    "});",
  ].join("\n")
  const transport = new SalvagingStdioTransport("fixture", {
    command: process.execPath,
    args: ["-e", script],
  })
  t.after(async () => {
    await transport.close().catch(() => {})
  })
  await transport.start()
  const client = {
    transport,
    getNegotiatedProtocolVersion: () => "2026-07-28",
  } as unknown as Client
  const dispatch = taskWire(client, { name: "fixture", version: "1" }, {})
  const started = Date.now()
  await assert.rejects(
    dispatch("tasks/get", { taskId: "task-1" }, { parse: (value: unknown) => value }),
    (error: unknown) => {
      assert.equal((error as { code?: unknown }).code, -32700)
      assert.match((error as Error).message, /invalid reply/)
      return true
    },
  )
  assert.ok(Date.now() - started < 5000)
})

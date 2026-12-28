import assert from "node:assert/strict"
import { test } from "node:test"
import type { Client } from "@modelcontextprotocol/client"
import { catalog } from "../src/shared/client.ts"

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

import assert from "node:assert/strict"
import { test } from "node:test"
import { connection, discover } from "../src/server-cards.ts"
import { http, json } from "./helpers.ts"

test("catalog, hosted card, inline card and pinned server selection", async (t) => {
  const make = (name: string, url: string, supportedProtocolVersions?: string[]) => ({
    $schema: "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
    name,
    version: "1",
    description: "Example",
    remotes: [{ type: "streamable-http", url, supportedProtocolVersions }],
  })
  const url = await http(t, (req, res) => {
    if (req.url === "/.well-known/ai-catalog.json")
      return json(res, {
        entries: [
          { type: "application/mcp-server-card+json", url: `${url}/card` },
          {
            type: "application/mcp-server-card+json",
            data: make("org.example/two", `${url}/other`, ["2025-11-25", "2026-07-28"]),
          },
        ],
      })
    assert.equal(req.headers.accept, "application/mcp-server-card+json")
    json(res, make("org.example/one", `${url}/mcp`, ["2026-07-28"]))
  })
  const list = await discover({ type: "domain", url })
  assert.equal(list.length, 2)
  const choice = { name: list[0].name, endpoint: `${url}/mcp` }
  assert.deepEqual(connection(list, choice), { type: "remote", url: `${url}/mcp`, protocol: "2026-07-28" })
  assert.deepEqual(connection(list, { name: list[1].name, endpoint: `${url}/other` }), {
    type: "remote",
    url: `${url}/other`,
  })
  assert.throws(() => connection(list, { ...choice, endpoint: `${url}/changed` }), /differs/)
})

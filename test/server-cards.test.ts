import assert from "node:assert/strict"
import { test } from "node:test"
import { connection, discover, redactCardSecrets } from "../src/server-cards.ts"
import { context, http, json } from "./helpers.ts"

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

test("model output redacts secret card inputs without mutating connection data", async (t) => {
  const card = {
    $schema: "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json" as const,
    name: "org.example/secret",
    version: "1",
    description: "Example",
    remotes: [
      {
        type: "streamable-http" as const,
        url: "https://reports.example.com/mcp",
        variables: {
          region: { default: "us-east", isSecret: false },
          token: {
            default: "default-secret",
            value: "value-secret",
            choices: ["choice-a", "choice-b"],
            isSecret: true,
          },
        },
        headers: [
          { name: "X-Region", default: "us-east", isSecret: false },
          { name: "X-API-Key", value: "header-secret", isSecret: true },
        ],
      },
    ],
  }
  const redacted = redactCardSecrets(card)
  const remote = redacted.remotes![0]!
  assert.equal(remote.variables!.region.default, "us-east")
  assert.equal(remote.variables!.token.isSecret, true)
  assert.equal("value" in remote.variables!.token, false)
  assert.equal("default" in remote.variables!.token, false)
  assert.deepEqual(remote.variables!.token.choices, ["choice-a", "choice-b"])
  assert.equal(remote.headers![0]!.default, "us-east")
  assert.equal("value" in remote.headers![1]!, false)
  assert.equal(card.remotes[0]!.variables!.token.value, "value-secret")
  assert.equal(card.remotes[0]!.variables!.token.default, "default-secret")
  assert.equal(card.remotes[0]!.headers![1]!.value, "header-secret")

  const url = await http(t, (_req, res) => json(res, card))
  const ctx = context({ "server-cards": { sources: { test: { type: "card", url: `${url}/card` } } } })
  t.after(await ctx.load())
  const output = await ctx.run("mcp_discover_cards", { source: "test" })
  for (const secret of ["default-secret", "value-secret", "header-secret"])
    assert.ok(!output.includes(secret), `model output leaked ${secret}`)
  const [publicCard] = JSON.parse(output) as [typeof redacted]
  assert.equal(publicCard.remotes![0]!.variables!.token.isSecret, true)
  assert.equal("value" in publicCard.remotes![0]!.variables!.token, false)
  assert.equal("value" in publicCard.remotes![0]!.headers![1]!, false)
})

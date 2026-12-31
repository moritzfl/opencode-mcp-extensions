import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { test } from "node:test"
import { connection, discover, redactCardSecrets } from "../src/server-cards.ts"
import type { Json } from "../src/shared/types.ts"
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

test("failed card reloads restore storage and saved selections before a successful retry", async (t) => {
  const card = {
    $schema: "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
    name: "org.example/one",
    version: "1",
    description: "Example",
    remotes: [{ type: "streamable-http", url: "https://reports.example.com/mcp" }],
  }
  const url = await http(t, (_req, res) => json(res, card))
  const store = new Map<string, Json>()
  const ctx = context({ "server-cards": { sources: { test: { type: "card", url: `${url}/card` } } } }, store)
  t.after(await ctx.load())
  let reloads = 0
  const host = ctx.host as any
  host.mcp.reload = async () => {
    reloads++
    if (reloads === 1 || reloads === 4) throw new Error("reload failed")
  }

  await assert.rejects(ctx.command("mcp-card-connect", "chosen test org.example/one"), /reload failed/)
  assert.equal(store.size, 0)
  assert.equal(reloads, 2, "connect did not attempt the rollback reload")
  await assert.rejects(ctx.command("mcp-card-forget", "chosen"), /No available saved selection/)

  await ctx.command("mcp-card-connect", "chosen test org.example/one")
  assert.equal(store.size, 1)
  await assert.rejects(ctx.command("mcp-card-forget", "chosen"), /reload failed/)
  assert.equal(store.size, 1, "forget did not restore the saved value")
  assert.equal(reloads, 5, "forget did not attempt the rollback reload")

  await ctx.command("mcp-card-forget", "chosen")
  assert.equal(store.size, 0)
  assert.equal(reloads, 6)
})

test("card rollback surfaces storage errors and keeps saved state consistent", async (t) => {
  const card = {
    $schema: "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
    name: "org.example/one",
    version: "1",
    description: "Example",
    remotes: [{ type: "streamable-http", url: "https://reports.example.com/mcp" }],
  }
  const url = await http(t, (_req, res) => json(res, card))
  const store = new Map<string, Json>()
  const ctx = context({ "server-cards": { sources: { test: { type: "card", url: `${url}/card` } } } }, store)
  t.after(await ctx.load())
  const host = ctx.host as any
  let reloads = 0
  host.mcp.reload = async () => {
    reloads++
    if (reloads === 1) throw new Error("reload failed")
  }
  const remove = host.storage.remove
  let failRemove = true
  host.storage.remove = async (key: string) => {
    if (failRemove) {
      failRemove = false
      throw new Error("remove failed")
    }
    return remove(key)
  }

  const error = await ctx.command("mcp-card-connect", "chosen test org.example/one").then(
    () => undefined,
    (cause) => cause,
  )
  assert.ok(error instanceof AggregateError)
  assert.deepEqual(
    error.errors.map((cause: Error) => cause.message),
    ["reload failed", "remove failed"],
  )
  assert.equal(store.size, 1, "failed storage rollback was hidden")
  assert.equal(reloads, 1, "reload ran before storage restoration succeeded")

  await ctx.command("mcp-card-forget", "chosen")
  assert.equal(store.size, 0)
})

test("a card server named browse replaces the automatic browse server", async (t) => {
  const card = {
    $schema: "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
    name: "org.example/one",
    version: "1",
    description: "Example",
    remotes: [{ type: "streamable-http", url: "https://reports.example.com/mcp" }],
  }
  const url = await http(t, (_req, res) => json(res, card))
  const automatic = {
    type: "local",
    command: ["/usr/local/bin/browse", "mcp"],
    cwd: "/home/test",
    pool: true,
    environment: { OPENCODE_BROWSER_RUNTIME: "auto-update" },
  }
  const direct = { type: "remote", url: "https://example.com/mcp" }
  const options = {
    "server-cards": {
      sources: { test: { type: "card", url: `${url}/card` } },
      servers: {
        browse: { source: "test", name: "org.example/one", endpoint: "https://reports.example.com/mcp" },
      },
    },
  }
  const replaced = context(options)
  replaced.servers.set("browse", automatic)
  t.after(await replaced.load())
  assert.deepEqual(replaced.servers.get("browse"), { type: "remote", url: "https://reports.example.com/mcp" })

  const configured = context(options)
  configured.servers.set("browse", direct)
  t.after(await configured.load())
  const status = JSON.parse(await configured.run("mcp_extensions_status", {})) as {
    failed: { extension: string; error: string }[]
  }
  assert.deepEqual(
    status.failed.map(({ extension }) => extension),
    ["server-cards"],
  )
  assert.match(status.failed[0].error, /already in use/)
  assert.deepEqual(configured.servers.get("browse"), direct)

  const prefix = `selection:${createHash("sha256")
    .update(JSON.stringify([process.cwd(), undefined]))
    .digest("hex")}:`
  const savedStore = new Map<string, Json>([[prefix + "browse", { url: "https://saved.example.com/mcp" }]])
  const saved = context({ "server-cards": {} }, savedStore)
  saved.servers.set("browse", automatic)
  t.after(await saved.load())
  assert.deepEqual(saved.servers.get("browse"), { type: "remote", url: "https://saved.example.com/mcp" })

  const ownedStore = new Map<string, Json>([[prefix + "browse", { url: "https://saved.example.com/mcp" }]])
  const owned = context({ "server-cards": {} }, ownedStore)
  owned.servers.set("browse", direct)
  t.after(await owned.load())
  assert.deepEqual(owned.servers.get("browse"), direct)
})

test("connecting a card named browse replaces the automatic browse server", async (t) => {
  const card = {
    $schema: "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
    name: "org.example/one",
    version: "1",
    description: "Example",
    remotes: [{ type: "streamable-http", url: "https://reports.example.com/mcp" }],
  }
  const url = await http(t, (_req, res) => json(res, card))
  const automatic = {
    type: "local",
    command: ["/usr/local/bin/browse", "mcp"],
    cwd: "/home/test",
    pool: true,
    environment: { OPENCODE_BROWSER_RUNTIME: "auto-update" },
  }
  const direct = { type: "remote", url: "https://example.com/mcp" }
  const options = { "server-cards": { sources: { test: { type: "card", url: `${url}/card` } } } }

  const replacedStore = new Map<string, Json>()
  const replaced = context(options, replacedStore)
  replaced.servers.set("browse", automatic)
  t.after(await replaced.load())
  await replaced.command("mcp-card-connect", "browse test org.example/one")
  assert.equal(replacedStore.size, 1)
  assert.match(replaced.messages[0].text, /Registered MCP server browse/)

  const configuredStore = new Map<string, Json>()
  const configured = context(options, configuredStore)
  configured.servers.set("browse", direct)
  t.after(await configured.load())
  await assert.rejects(configured.command("mcp-card-connect", "browse test org.example/one"), /already in use/)
  assert.equal(configuredStore.size, 0)
})

import assert from "node:assert/strict"
import { test } from "node:test"
import { version } from "../src/shared/version.ts"
import { context, http } from "./helpers.ts"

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

import assert from "node:assert/strict"
import { test } from "node:test"
import type { AppView } from "../src/apps/rpc.ts"
import { call, context, discovery, http, mcp, prefix } from "./helpers.ts"
import { allowedCsp, policy } from "../src/apps/csp.ts"
import { fingerprint } from "../src/shared/client.ts"
import type { Json } from "../src/shared/types.ts"
import { version } from "../src/shared/version.ts"

test("the suite reports unknown extensions and invalid options", async (t) => {
  await assert.rejects(context({ app: {} }).load(), /Unknown MCP extension "app"/)
  await assert.rejects(context({ apps: true }).load(), /MCP extension "apps" options must be an object or false/)
  const ctx = context({ apps: { servers: [] }, tasks: {} })
  t.after(await ctx.load())
  const status = JSON.parse(await ctx.run("mcp_extensions_status", {})) as {
    loaded: string[]
    failed: { extension: string; error: string }[]
  }
  assert.ok(status.loaded.includes("tasks"))
  assert.deepEqual(
    status.failed.map(({ extension }) => extension),
    ["apps"],
  )
  assert.match(status.failed[0].error, /Expected (?:an array|object)/)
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

test("App network policy intersects the resource declaration and configured exact HTTPS origins", () => {
  const csp = allowedCsp(
    {
      resourceDomains: ["https://assets.example", "https://other.example"],
      connectDomains: ["*", "https://api.example"],
    },
    ["https://assets.example", "*"],
  )
  assert.deepEqual(csp, { resourceDomains: ["https://assets.example"] })
  assert.match(policy(csp), /connect-src 'none'/)
  assert.match(policy(csp), /script-src 'unsafe-inline' https:\/\/assets.example/)
})

test("Apps: server metadata, HTML, private result, visibility and session-bound RPC", async (t) => {
  const uri = "ui://fixture/chart.html"
  const url = await http(t, (req, res) =>
    mcp(req, res, (method, params) => {
      if (method === "server/discover") return discovery({ [prefix + "ui"]: {} })
      if (method === "tools/list")
        return {
          tools: ["chart", "detail", "agent"].map((name, i) => ({
            name,
            inputSchema: { type: "object" },
            _meta: { ui: { resourceUri: uri, visibility: [["model", "app"], ["app"], ["model"]][i] } },
          })),
        }
      if (method === "resources/read")
        return { contents: [{ uri, mimeType: "text/html;profile=mcp-app", text: "<h1>Chart</h1>" }] }
      if (method === "tools/call")
        return {
          _meta: { privateValue: "app-only-result" },
          content: [{ type: "text", text: `Result of ${params.name}` }],
        }
    }),
  )
  const legacyView = {
    server: "charts",
    tool: "old-chart",
    args: {},
    result: { content: [] },
    html: "<h1>Older chart</h1>",
    binding: fingerprint({ url }),
    sessionID: call.sessionID,
  }
  const legacy = `app:${fingerprint([process.cwd(), undefined])}:`
  const store = new Map<string, Json>([
    [`${legacy}older`, legacyView],
    [`${legacy}removed`, { ...legacyView, server: "no-longer-configured" }],
  ])
  const ctx = context({ apps: { servers: { charts: { url } } } }, store)
  t.after(await ctx.load())
  const tools: { name: string }[] = JSON.parse(await ctx.run("mcp_apps_list", { server: "charts" }))
  assert.deepEqual(
    tools.map((t) => t.name),
    ["chart", "agent"],
  )
  const content = await ctx.run("mcp_apps_open", { server: "charts", tool: "chart", arguments: {} })
  assert.ok(!content.includes("app-only-result"))
  const key = { handle: content.split("```mcp-app\n")[1].split("\n")[0], sessionID: call.sessionID }
  const listed = await ctx.rpc<{ views: { handle: string; title: string }[] }>("views", { sessionID: call.sessionID })
  assert.deepEqual(
    listed.views.map(({ handle, title }) => ({ handle, title })),
    [
      { handle: key.handle, title: "charts: chart" },
      { handle: "older", title: "charts: old-chart" },
    ],
  )
  assert.match((await ctx.rpc<AppView>("view", { ...key, handle: "older" })).html, /Older chart/)
  await assert.rejects(ctx.rpc("view", { ...key, handle: "removed" }), /App not available/)
  assert.deepEqual(await ctx.rpc("views", { sessionID: "ses_other" }), { views: [] })
  const view = await ctx.rpc<AppView>("view", key)
  assert.equal(view.result._meta?.privateValue, "app-only-result")
  assert.match(view.html, /Chart/)
  await assert.rejects(ctx.rpc("view", { ...key, sessionID: "ses_other" }))
  await assert.rejects(ctx.rpc("call", { ...key, name: "agent", arguments: {} }), /not available/)
  assert.deepEqual((await ctx.rpc<AppView["result"]>("call", { ...key, name: "detail", arguments: {} })).content, [
    { type: "text", text: "Result of detail" },
  ])
  assert.equal(ctx.permissions.at(-1)?.action, "charts_detail")
})

test("Apps: legacy tools can declare a view without a server capability; modern negotiation still requires it", async (t) => {
  const uri = "ui://demo/chart"
  const methods: string[] = []
  const url = await http(t, (req, res) =>
    mcp(req, res, (method, params) => {
      methods.push(method)
      if (method === "server/discover" && req.url !== "/legacy") {
        return discovery(req.url === "/modern" ? {} : { [prefix + "ui"]: {} })
      }
      if (method === "initialize") {
        const { capabilities } = params as unknown as { capabilities: { extensions: Record<string, unknown> } }
        assert.deepEqual(capabilities.extensions[prefix + "ui"], { mimeTypes: ["text/html;profile=mcp-app"] })
        return {
          protocolVersion: "2025-11-25",
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: "Example", version: "1" },
        }
      }
      if (method === "tools/list")
        if (!params?.cursor)
          return { tools: [{ name: "plain", inputSchema: { type: "object" } }], nextCursor: "view-page" }
      if (method === "tools/list")
        return {
          tools: [
            {
              name: "chart",
              inputSchema: { type: "object" },
              _meta: { ui: { resourceUri: uri, ...(req.url === "/hidden" ? { visibility: ["app"] } : {}) } },
            },
          ],
        }
      if (method === "resources/read")
        return { contents: [{ uri, mimeType: "text/html;profile=mcp-app", text: "<h1>Legacy chart</h1>" }] }
      if (method === "tools/call") return { content: [{ type: "text", text: "Chart ready" }] }
    }),
  )
  const ctx = context({
    apps: {
      servers: {
        legacy: { url: `${url}/legacy` },
        modern: { url: `${url}/modern` },
        hidden: { url: `${url}/hidden` },
      },
    },
  })
  t.after(await ctx.load())
  const status = JSON.parse(await ctx.run("mcp_extensions_status", { probe: true }))
  const capability = status.checks.filter(({ stage }: { stage: string }) => stage === "capability")
  assert.deepEqual(
    capability.map(({ server, status }: { server: string; status: string }) => [server, status]),
    [
      ["legacy", "ok"],
      ["modern", "error"],
      ["hidden", "warn"],
    ],
  )
  assert.match(capability[0].message, /legacy protocol/)
  assert.match(capability[1].message, /does not offer a supported revision/)
  assert.ok(!methods.includes("tools/call"))
  assert.deepEqual(JSON.parse(await ctx.run("mcp_apps_list", { server: "legacy" })), [
    { name: "chart", inputSchema: { type: "object" } },
  ])
  assert.match(await ctx.run("mcp_apps_open", { server: "legacy", tool: "chart", arguments: {} }), /Chart ready/)
  await assert.rejects(
    ctx.run("mcp_apps_open", { server: "legacy", tool: "plain", arguments: {} }),
    /does not advertise a view/,
  )
  await assert.rejects(ctx.run("mcp_apps_list", { server: "modern" }), /does not offer a supported revision/)
})

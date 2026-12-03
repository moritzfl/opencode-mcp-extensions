import assert from "node:assert/strict"
import { test } from "node:test"
import apps from "../src/apps.ts"
import type { AppView } from "../src/apps/rpc.ts"
import { call, context, discovery, http, mcp, prefix } from "./helpers.ts"
import { allowedCsp, policy } from "../src/apps/csp.ts"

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
  const ctx = context({ servers: { charts: { url } } })
  t.after(await ctx.load(apps))
  const tools: { name: string }[] = JSON.parse(await ctx.run("mcp_apps_list", { server: "charts" }))
  assert.deepEqual(
    tools.map((t) => t.name),
    ["chart", "agent"],
  )
  const content = await ctx.run("mcp_apps_open", { server: "charts", tool: "chart", arguments: {} })
  assert.ok(!content.includes("app-only-result"))
  const key = { handle: content.split("```mcp-app\n")[1].split("\n")[0], sessionID: call.sessionID }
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

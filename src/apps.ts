import { randomUUID } from "node:crypto"
import type { Plugin } from "@opencode/plugin"
import { getToolUiResourceUri, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/app-bridge"
import { Schema as S } from "effect"
import type { Client, Tool } from "@modelcontextprotocol/client"
import { probeServers } from "./auth/diagnostic.ts"
import { registerSso } from "./auth/commands.ts"
import { address, servers, strict } from "./shared/config.ts"
import { registerProbe } from "./shared/diagnostics.ts"
import { catalog, fingerprint, permit, upstreams, visibleResult, visibleTool } from "./shared/client.ts"
import { input } from "./shared/schema.ts"
import { asJson, object, type Args } from "./shared/types.ts"
import { Apps, type ViewKey, type ViewCall } from "./apps/rpc.ts"
import { allowedCsp } from "./apps/csp.ts"

const extension = "io.modelcontextprotocol/ui"
const descriptor = ({ name, description, inputSchema }: Tool) => ({ name, description, inputSchema })
const summary = S.Struct({
  server: S.String,
  tool: S.String,
  binding: S.String,
  createdAt: S.optionalKey(S.Number),
})
const stored = S.Struct({
  ...summary.fields,
  args: S.Record(S.String, S.Json),
  result: S.Record(S.String, S.Json),
  html: S.String,
  csp: S.optionalKey(S.JsonObject),
  sessionID: S.String,
})

async function readView(client: Client, uri: string, origins: readonly string[], signal: AbortSignal) {
  const { contents } = await client.readResource({ uri }, { signal })
  if (contents.length !== 1 || contents[0].uri !== uri || contents[0].mimeType !== RESOURCE_MIME_TYPE) {
    throw new Error("The tool did not return the declared MCP App HTML resource.")
  }
  const resource = contents[0]
  const html = "text" in resource ? resource.text : Buffer.from(resource.blob, "base64").toString("utf8")
  if (Buffer.byteLength(html) > 8 * 1024 * 1024) throw new Error("MCP App exceeds 8 MiB.")
  let ui = resource._meta?.ui
  if (!ui && origins.length)
    ui = (await client.listResources(undefined, { signal })).resources.find((r) => r.uri === uri)?._meta?.ui
  return { html, csp: allowedCsp(object(ui) ? ui.csp : undefined, origins) }
}

export default {
  id: "mcp-apps",
  async setup(ctx) {
    const options = S.decodeUnknownSync(
      S.Struct({ servers: S.optionalKey(servers), allowedOrigins: S.optionalKey(S.Array(address)) }),
      strict,
    )(ctx.options)
    const config = options.servers ?? {}
    const origins = options.allowedOrigins ?? []
    // Initialization-era Apps servers advertise their views in the tool catalog.
    // Require the extension declaration on modern connections.
    const pool = upstreams(
      ctx,
      config,
      extension,
      { mimeTypes: [RESOURCE_MIME_TYPE] },
      { allowMissingLegacyDeclaration: true, serverPrefix: "apps/" },
    )
    registerProbe(ctx, {
      extension: "mcp-apps",
      run: ({ live, signal }) =>
        probeServers("mcp-apps", config, pool, live, signal, (client, tools) => {
          const count = tools.filter((tool) => visibleTool(tool, "model") && getToolUiResourceUri(tool)).length
          if (!count) return { status: "warn", message: "Connected, but no model-visible tools offer an MCP App view." }
          const protocol = client.getProtocolEra() === "legacy" ? "legacy protocol" : "MCP 2026-07-28"
          return { status: "ok", message: `MCP Apps available on ${protocol}: ${count} tool(s) with views.` }
        }),
    })
    const scope = fingerprint([ctx.location.directory, ctx.location.workspaceID])
    const legacy = `app:${scope}:`
    const viewKey = (handle: string) => `app-view:${scope}:${handle}`
    const indexPrefix = (sessionID: string) => `app-index:${scope}:${fingerprint(sessionID)}:`
    const matchesServer = (record: typeof summary.Type) =>
      Object.hasOwn(config, record.server) && fingerprint(config[record.server]) === record.binding
    async function viewRecord({ handle, sessionID }: ViewKey) {
      const record = (await ctx.storage.get(viewKey(handle))) ?? (await ctx.storage.get(legacy + handle))
      if (!S.is(stored)(record) || record.sessionID !== sessionID || !matchesServer(record)) {
        throw new Error("App not available in this session.")
      }
      return record
    }
    const apps = await ctx.rpc.register(Apps, {
      view: async (input) => {
        const { html, args, result, server, tool, csp } = await viewRecord(input as ViewKey)
        return { html, args, result, title: `${server}: ${tool}`, csp: allowedCsp(csp, origins) }
      },
      views: async (input) => {
        const { sessionID } = input as { sessionID: string }
        const views: { handle: string; title: string; createdAt: number }[] = []
        const prefix = indexPrefix(sessionID)
        const addView = (handle: string, value: typeof summary.Type) =>
          views.push({ handle, title: `${value.server}: ${value.tool}`, createdAt: value.createdAt ?? 0 })
        let after: string | undefined
        do {
          const page = await ctx.storage.scan({ prefix, after, limit: 100 })
          for (const { key, value } of page.entries) {
            if (!S.is(summary)(value) || !matchesServer(value)) continue
            addView(key.slice(key.lastIndexOf(":") + 1), value)
          }
          after = page.next
        } while (after && views.length < 50)

        if (views.length < 50) {
          after = undefined
          do {
            const page = await ctx.storage.scan({ prefix: legacy, after, limit: 10 })
            for (const { key, value } of page.entries) {
              if (!S.is(stored)(value) || value.sessionID !== sessionID || !matchesServer(value)) continue
              addView(key.slice(legacy.length), value)
            }
            after = page.next
          } while (after)
        }
        return { views: views.sort((a, b) => b.createdAt - a.createdAt).slice(0, 50) }
      },
      tools: async (input, { signal }) => {
        const record = await viewRecord(input as ViewKey)
        const list = await catalog(await pool.get(record.server), signal)
        return { tools: list.filter((t) => visibleTool(t, "app")).map(descriptor) }
      },
      call: async (raw, { signal }) => {
        const input = raw as ViewCall
        const record = await viewRecord(input)
        const client = await pool.get(record.server)
        const tool = (await catalog(client, signal)).find((t) => t.name === input.name && visibleTool(t, "app"))
        if (!tool) throw new Error("Tool is not available to this App.")
        await permit(ctx, { sessionID: record.sessionID }, record.server, tool.name, input.arguments)
        return client.callTool(
          { name: tool.name, arguments: input.arguments, _meta: { "ai.opencode/sessionID": record.sessionID } },
          { signal },
        )
      },
    })
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "mcp_apps_list",
        description: `List tools with interactive MCP Apps. Servers: ${Object.keys(config).join(", ")}.`,
        input: input<{ server: string }>({ server: { type: "string" } }),
        execute: async ({ server }, call) => {
          await permit(ctx, call, server, "list_tools", {})
          const tools = await catalog(await pool.get(server), call.signal)
          return {
            content: JSON.stringify(
              tools.filter((t) => visibleTool(t, "model") && getToolUiResourceUri(t)).map(descriptor),
            ),
          }
        },
      })
      editor.add({
        name: "mcp_apps_open",
        description:
          "Run a listed MCP App tool. Include the returned mcp-app fenced block verbatim in your reply to render the interactive view in OpenCode Desktop. Other clients can use the text result.",
        options: { codemode: false },
        input: input<{ server: string; tool: string; arguments: Args }>({
          server: { type: "string" },
          tool: { type: "string" },
          arguments: { type: "object" },
        }),
        execute: async ({ server, tool, arguments: args }, call) => {
          await permit(ctx, call, server, tool, args)
          const client = await pool.get(server)
          const offered = (await catalog(client, call.signal)).find((t) => t.name === tool && visibleTool(t, "model"))
          const uri = offered && getToolUiResourceUri(offered)
          if (!uri) throw new Error("The selected tool does not advertise a view available to the model.")
          await ctx.permission.assert({
            sessionID: call.sessionID,
            agent: call.agent,
            action: "opencode_read_mcp_resource",
            resources: [`${server}:${uri}`],
          })
          const view = await readView(client, uri, origins, call.signal)
          const result = await client.callTool(
            { name: tool, arguments: args, _meta: { "ai.opencode/sessionID": call.sessionID } },
            { signal: call.signal },
          )
          const text = visibleResult(result)
          if (result.isError) return { content: text }
          const handle = randomUUID()
          const createdAt = Date.now()
          const summary = { server, tool, binding: fingerprint(pool.config(server)), createdAt }
          await ctx.storage.set(
            viewKey(handle),
            asJson({
              ...summary,
              args,
              result,
              ...view,
              sessionID: call.sessionID,
            }),
          )
          try {
            const sort = String(Number.MAX_SAFE_INTEGER - createdAt).padStart(16, "0")
            await ctx.storage.set(`${indexPrefix(call.sessionID)}${sort}:${handle}`, asJson(summary))
          } catch (error) {
            await ctx.storage.remove(viewKey(handle)).catch(() => {})
            throw error
          }
          void apps.events.emit("changed", { sessionID: call.sessionID }).catch(() => {})
          return { content: `\`\`\`mcp-app\n${handle}\n\`\`\`\n\n${text}` }
        },
      })
    })
    for (const [name, definition] of Object.entries(config))
      if ("url" in definition) registerSso(ctx, `apps/${name}`, definition)
    return () => pool.close()
  },
} satisfies Plugin.Plugin

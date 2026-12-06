import { randomUUID } from "node:crypto"
import type { Plugin } from "@opencode/plugin"
import { getToolUiResourceUri, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/app-bridge"
import { Schema as S } from "effect"
import type { Client, Tool } from "@modelcontextprotocol/client"
import { probeServers } from "./auth/diagnostic.ts"
import { address, servers, strict } from "./shared/config.ts"
import { registerProbe } from "./shared/diagnostics.ts"
import { catalog, fingerprint, permit, upstreams, visibleResult, visibleTool } from "./shared/client.ts"
import { input } from "./shared/schema.ts"
import { asJson, object, type Args } from "./shared/types.ts"
import { Apps, type ViewKey, type ViewCall } from "./apps/rpc.ts"
import { allowedCsp } from "./apps/csp.ts"

const extension = "io.modelcontextprotocol/ui"
const descriptor = ({ name, description, inputSchema }: Tool) => ({ name, description, inputSchema })
const stored = S.Struct({
  server: S.String,
  tool: S.String,
  args: S.Record(S.String, S.Json),
  result: S.Record(S.String, S.Json),
  html: S.String,
  csp: S.optionalKey(S.JsonObject),
  sessionID: S.String,
  binding: S.String,
  createdAt: S.optionalKey(S.Number),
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
    registerProbe(ctx, {
      extension: "mcp-apps",
      run: ({ live, signal }) => probeServers("mcp-apps", config, live, signal),
    })
    // Initialization-era Apps servers advertise their views in the tool catalog.
    // Require the extension declaration on modern connections.
    const pool = upstreams(
      ctx,
      config,
      extension,
      { mimeTypes: [RESOURCE_MIME_TYPE] },
      { allowMissingLegacyDeclaration: true },
    )
    const prefix = `app:${fingerprint([ctx.location.directory, ctx.location.workspaceID])}:`
    async function viewRecord({ handle, sessionID }: ViewKey) {
      const record = await ctx.storage.get(prefix + handle)
      if (
        !S.is(stored)(record) ||
        record.sessionID !== sessionID ||
        fingerprint(pool.config(record.server)) !== record.binding
      ) {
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
        let after: string | undefined
        let scanned = 0
        do {
          const page = await ctx.storage.scan({ prefix, after, limit: 100 })
          for (const { key, value } of page.entries) {
            scanned += 1
            if (scanned > 2000) break
            if (!S.is(stored)(value) || value.sessionID !== sessionID) continue
            if (fingerprint(pool.config(value.server)) !== value.binding) continue
            views.push({
              handle: key.slice(prefix.length),
              title: `${value.server}: ${value.tool}`,
              createdAt: value.createdAt ?? 0,
            })
          }
          after = page.next
        } while (after && scanned <= 2000)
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
          await ctx.storage.set(
            prefix + handle,
            asJson({
              server,
              tool,
              args,
              result,
              ...view,
              sessionID: call.sessionID,
              binding: fingerprint(pool.config(server)),
              createdAt: Date.now(),
            }),
          )
          void apps.events.emit("changed", { sessionID: call.sessionID }).catch(() => {})
          return { content: `\`\`\`mcp-app\n${handle}\n\`\`\`\n\n${text}` }
        },
      })
    })
    return () => pool.close()
  },
} satisfies Plugin.Plugin

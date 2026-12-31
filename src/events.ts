import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { Plugin } from "@opencode/plugin"
import { Client } from "@modelcontextprotocol/client"
import { Schema as S } from "effect"
import { probeAuth } from "./auth/diagnostic.ts"
import { registerSso } from "./auth/commands.ts"
import { authExtensions, httpTransport } from "./auth/transport.ts"
import { requireExtension, retryTransient, versionNegotiation } from "./shared/client.ts"
import { automaticBrowse, serverName, strict } from "./shared/config.ts"
import { registerProbe, type Check } from "./shared/diagnostics.ts"
import { message, object } from "./shared/types.ts"
import { version } from "./shared/version.ts"
import { listEventTypes, relayConfig } from "./events/protocol.ts"

const extension = "io.modelcontextprotocol/events"

function relayStatusFile(
  ctx: { location: { directory: string; workspaceID?: string } },
  name: string,
  options: typeof relayConfig.Type,
) {
  const directory =
    process.env.XDG_CACHE_HOME ??
    (process.platform === "win32"
      ? (process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"))
      : join(homedir(), ".cache"))
  const key = createHash("sha256")
    .update(JSON.stringify([ctx.location.directory, ctx.location.workspaceID ?? "", name, options]))
    .digest("hex")
    .slice(0, 32)
  return join(directory, "opencode-mcp-extensions", `events-${key}.json`)
}

async function readStatus(file: string): Promise<Record<string, unknown> | undefined> {
  try {
    const value: unknown = JSON.parse(await readFile(file, "utf8"))
    return object(value) ? value : undefined
  } catch {
    return undefined
  }
}

async function probeEvents(
  name: string,
  options: typeof relayConfig.Type,
  statusFile: string,
  live: boolean,
  signal: AbortSignal,
): Promise<Check[]> {
  const checks = await probeAuth("mcp-events", name, options.upstream, false, signal, `events/${name}`)
  if (!live) return checks
  if (!checks.some((check) => check.status === "error")) {
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(10000)])
    let client: Client | undefined
    try {
      client = await retryTransient(async () => {
        const auth = options.upstream.auth
        const candidate = new Client(
          { name: "opencode-mcp-extensions", version },
          {
            versionNegotiation: versionNegotiation(10000),
            capabilities: { extensions: { [extension]: {}, ...(auth ? { [authExtensions[auth.type]]: {} } : {}) } },
          },
        )
        try {
          await candidate.connect(httpTransport(options.upstream, { server: `events/${name}`, signal: timeout }), {
            signal: timeout,
            timeout: 10000,
          })
          requireExtension(candidate, name, extension)
          return candidate
        } catch (error) {
          await candidate.close().catch(() => {})
          throw error
        }
      }, timeout)
      const types = await listEventTypes(client, timeout)
      const modes = [...new Set(types.flatMap((event) => event.delivery))]
      checks.push({
        extension: "mcp-events",
        server: name,
        stage: "events",
        status: "ok",
        message: `${types.length} event types (${modes.join(", ") || "no delivery modes"}).`,
      })
    } catch (error) {
      checks.push({ extension: "mcp-events", server: name, stage: "events", status: "error", message: message(error) })
    } finally {
      await client?.close().catch(() => {})
    }
  }
  const status = await readStatus(statusFile)
  if (!status) {
    checks.push({
      extension: "mcp-events",
      server: name,
      stage: "relay",
      status: "warn",
      message: "Relay status is not available yet; it is written after the relay starts.",
    })
    return checks
  }
  if (options.webhook) {
    const webhook = object(status.webhook) ? status.webhook : {}
    const state = webhook.state
    checks.push({
      extension: "mcp-events",
      server: name,
      stage: "webhook",
      status: state === "verified" ? "ok" : "warn",
      message:
        state === "verified"
          ? `Last webhook verification${typeof webhook.verifiedAt === "string" ? ` at ${webhook.verifiedAt}` : " recorded"}.`
          : "Webhook is awaiting its first verification challenge.",
    })
  }
  if (typeof status.lastPollAt === "string") {
    checks.push({
      extension: "mcp-events",
      server: name,
      stage: "poll",
      status: "ok",
      message: `Last poll at ${status.lastPollAt}.`,
    })
  }
  if (typeof status.lastEventAt === "string")
    checks.push({
      extension: "mcp-events",
      server: name,
      stage: "last-event",
      status: "ok",
      message: `Last event${typeof status.lastEventName === "string" ? ` ${status.lastEventName}` : ""} at ${status.lastEventAt}.`,
    })
  if (typeof status.error === "string")
    checks.push({
      extension: "mcp-events",
      server: name,
      stage: "relay",
      status: "warn",
      message: `Last relay error: ${status.error}`,
    })
  return checks
}

export default {
  id: "mcp-events",
  async setup(ctx) {
    const config =
      S.decodeUnknownSync(S.Struct({ servers: S.optionalKey(S.Record(serverName, relayConfig)) }), strict)(ctx.options)
        .servers ?? {}
    registerProbe(ctx, {
      extension: "mcp-events",
      async run({ live, signal }) {
        return (
          await Promise.all(
            Object.entries(config).map(([name, options]) =>
              probeEvents(name, options, relayStatusFile(ctx, name, options), live, signal),
            ),
          )
        ).flat()
      },
    })
    const directory = fileURLToPath(new URL(".", import.meta.url))
    const relay = fileURLToPath(new URL("./relay.js", import.meta.url))
    await ctx.mcp.transform((editor) => {
      for (const name of Object.keys(config))
        if (editor.get(name) && !(name === "browse" && automaticBrowse(editor.get(name))))
          throw new Error(`MCP server name "${name}" is already in use.`)
      for (const [name, options] of Object.entries(config)) {
        editor.set(name, {
          type: "local",
          command: ["node", relay],
          cwd: directory,
          protocol: "2026-07-28",
          pool: true,
          environment: {
            OPENCODE_MCP_EVENTS_CONFIG: JSON.stringify(options),
            OPENCODE_MCP_EVENTS_STATUS: relayStatusFile(ctx, name, options),
            OPENCODE_MCP_EVENTS_SERVER: `events/${name}`,
          },
        })
      }
    })
    for (const [name, options] of Object.entries(config)) registerSso(ctx, `events/${name}`, options.upstream)
  },
} satisfies Plugin.Plugin

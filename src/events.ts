import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { Plugin } from "@opencode/plugin"
import { Client } from "@modelcontextprotocol/client"
import { Schema as S } from "effect"
import { probeAuth } from "./auth/diagnostic.ts"
import { httpTransport } from "./auth/transport.ts"
import { serverName, strict } from "./shared/config.ts"
import { registerProbe, type Check } from "./shared/diagnostics.ts"
import { message } from "./shared/types.ts"
import { version } from "./shared/version.ts"
import { eventList, relayConfig } from "./events/protocol.ts"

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
    .update(JSON.stringify([ctx.location.directory, ctx.location.workspaceID ?? "", name, options.upstream.url]))
    .digest("hex")
    .slice(0, 32)
  return join(directory, "opencode-mcp-extensions", `events-${key}.json`)
}

async function readStatus(file: string): Promise<Record<string, unknown> | undefined> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>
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
  const checks = await probeAuth("mcp-events", name, options.upstream, false, signal)
  if (!live || checks.some((check) => check.status === "error")) return checks
  const client = new Client(
    { name: "opencode-mcp-extensions", version },
    { versionNegotiation: { mode: "auto" }, capabilities: { extensions: { [extension]: {} } } },
  )
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(10000)])
  try {
    await client.connect(httpTransport(options.upstream, { allowInteractive: false }), {
      signal: timeout,
      timeout: 10000,
    })
    const result = await client.request({ method: "events/list", params: {} }, eventList, { signal: timeout })
    const modes = [...new Set(result.events.flatMap((event) => event.delivery))]
    checks.push({
      extension: "mcp-events",
      server: name,
      stage: "events",
      status: "ok",
      message: `${result.events.length} event types (${modes.join(", ") || "no delivery modes"}).`,
    })
  } catch (error) {
    checks.push({ extension: "mcp-events", server: name, stage: "events", status: "error", message: message(error) })
  } finally {
    await client.close().catch(() => {})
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
    const webhook =
      typeof status.webhook === "object" && status.webhook ? (status.webhook as Record<string, unknown>) : {}
    const state = webhook.state
    checks.push({
      extension: "mcp-events",
      server: name,
      stage: "webhook",
      status: state === "verified" ? "ok" : "warn",
      message:
        state === "verified"
          ? `Webhook verified${webhook.verifiedAt ? ` at ${webhook.verifiedAt}` : ""}.`
          : "Webhook is awaiting its first verification challenge.",
    })
  } else if (typeof status.lastPollAt === "string") {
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
    checks.push({ extension: "mcp-events", server: name, stage: "relay", status: "error", message: status.error })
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
      for (const [name, options] of Object.entries(config)) {
        if (editor.get(name)) throw new Error(`MCP server name "${name}" is already in use.`)
        editor.set(name, {
          type: "local",
          command: ["node", relay],
          cwd: directory,
          protocol: "2026-07-28",
          pool: true,
          environment: {
            OPENCODE_MCP_EVENTS_CONFIG: JSON.stringify(options),
            OPENCODE_MCP_EVENTS_STATUS: relayStatusFile(ctx, name, options),
          },
        })
      }
    })
  },
} satisfies Plugin.Plugin

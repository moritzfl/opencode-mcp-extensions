import type { Plugin } from "@opencode/plugin"
import type { Schema } from "effect"

export type Json = Schema.Json
export type Args = Record<string, Json>
export type ToolEntry = Awaited<ReturnType<Plugin.Context["tool"]["list"]>>[number]
export type ToolCall = Parameters<ToolEntry["execute"]>[1]
export type PermissionCall = { sessionID: string; agent?: string; messageID?: string; id?: string }

export function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
export function message(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}
export function asJson(value: unknown): Json {
  return JSON.parse(JSON.stringify(value)) as Json
}

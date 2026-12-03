const annotation = "x-mcp-header"

import { object } from "./types.ts"

export function headerValue(value: string | number | boolean) {
  const text = String(value)
  const plain = text && text === text.trim() && /^[\t\x20-\x7e]+$/.test(text) && !/^=\?base64\?.*\?=$/.test(text)
  return plain ? text : `=?base64?${Buffer.from(text).toString("base64")}?=`
}

// SEP-2243: extension requests do not pass through the SDK's callTool header
// builder. Only explicitly annotated, statically reachable primitives qualify.
export function argumentHeaders(schema: unknown, args: unknown) {
  const headers: Record<string, string> = {}
  const names = new Set<string>()
  function visit(node: unknown, value: unknown, reachable: boolean, depth: number) {
    if (!object(node)) return
    if (depth > 64) throw new Error("MCP input schema is too deeply nested.")
    const name = node[annotation]
    if (name !== undefined) {
      if (
        !reachable ||
        typeof name !== "string" ||
        !/^[!#$%&'*+\-.^_`|~A-Za-z0-9]+$/.test(name) ||
        !["string", "integer", "boolean"].includes(String(node.type)) ||
        names.has(name.toLowerCase())
      )
        throw new Error("Invalid MCP header annotation.")
      names.add(name.toLowerCase())
      if (value !== undefined) {
        if (
          typeof value !== "string" &&
          typeof value !== "boolean" &&
          !(typeof value === "number" && Number.isSafeInteger(value))
        )
          throw new Error("Invalid MCP header value.")
        headers[`Mcp-Param-${name}`] = headerValue(value)
      }
    }
    for (const [key, child] of Object.entries(node.properties ?? {})) {
      visit(
        child,
        object(value) && Object.hasOwn(value, key) ? value[key] : undefined,
        reachable || depth === 0,
        depth + 1,
      )
    }
    for (const key of [
      "items",
      "additionalProperties",
      "allOf",
      "anyOf",
      "oneOf",
      "not",
      "if",
      "then",
      "else",
      "$defs",
      "definitions",
      "patternProperties",
      "dependentSchemas",
      "prefixItems",
      "contains",
    ]) {
      const item = node[key]
      const children =
        item && (Array.isArray(item) || ["$defs", "definitions", "patternProperties", "dependentSchemas"].includes(key))
          ? Object.values(item)
          : [item]
      for (const child of children) visit(child, undefined, false, depth + 1)
    }
  }
  visit(schema, args, false, 0)
  return headers
}

export const annotation = "x-mcp-header"

import { object } from "./types.ts"

const references = ["$ref", "$dynamicRef", "$recursiveRef"]
const nonSchemaContainers = [
  "$vocabulary",
  "enum",
  "const",
  "dependentRequired",
  "required",
  "default",
  "examples",
  "example",
  "discriminator",
  "xml",
  "externalDocs",
]
const schemaMaps = ["$defs", "definitions", "patternProperties", "dependentSchemas", "dependencies"]
const applicators = [
  "items",
  "additionalItems",
  "additionalProperties",
  "unevaluatedItems",
  "unevaluatedProperties",
  "propertyNames",
  "contentSchema",
  "allOf",
  "anyOf",
  "oneOf",
  "not",
  "if",
  "then",
  "else",
  "extends",
  "$defs",
  "definitions",
  "patternProperties",
  "dependentSchemas",
  "dependencies",
  "prefixItems",
  "contains",
]
const traversed = new Set(["properties", annotation, ...applicators, ...references])

function stringArray(value: unknown) {
  return Array.isArray(value) && value.every((item) => typeof item === "string")
}
function ignoredContainer(key: string, value: unknown) {
  return nonSchemaContainers.includes(key) || (["type", "disallow"].includes(key) && stringArray(value))
}
function arrayValues(value: unknown[]) {
  const children: unknown[] = []
  for (const key of Reflect.ownKeys(value)) {
    if (key === "length") continue
    if (typeof key === "string" && /^(0|[1-9]\d*)$/.test(key)) {
      children.push(Reflect.get(value, key))
      continue
    }
    if (key === annotation) throw new Error("Invalid MCP header annotation.")
    if (typeof key === "string" && references.includes(key))
      throw new Error("MCP input schema references are not supported.")
    throw new Error("Invalid MCP input schema array.")
  }
  return children
}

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
  function visit(node: unknown, value: unknown, reachable: boolean, depth: number, schemaPosition = true) {
    if (depth > 64 && (schemaPosition || object(node) || Array.isArray(node)))
      throw new Error("MCP input schema is too deeply nested.")
    if ((object(node) || Array.isArray(node)) && references.some((key) => Object.hasOwn(node, key)))
      throw new Error("MCP input schema references are not supported.")
    if (Array.isArray(node)) {
      for (const child of arrayValues(node)) visit(child, undefined, false, depth + 1, schemaPosition)
      return
    }
    if (!object(node)) return
    const name = node[annotation]
    if (Object.hasOwn(node, annotation)) {
      if (
        !schemaPosition ||
        !reachable ||
        typeof name !== "string" ||
        !/^[!#$%&'*+\-.^_`|~A-Za-z0-9]+$/.test(name) ||
        typeof node.type !== "string" ||
        !["string", "integer", "boolean"].includes(node.type) ||
        names.has(name.toLowerCase())
      )
        throw new Error("Invalid MCP header annotation.")
      names.add(name.toLowerCase())
      if (value !== undefined && value !== null) {
        if (
          typeof value !== "string" &&
          typeof value !== "boolean" &&
          !(typeof value === "number" && Number.isSafeInteger(value))
        )
          throw new Error("Invalid MCP header value.")
        headers[`Mcp-Param-${name}`] = headerValue(value)
      }
    }
    if (!schemaPosition) {
      for (const [key, child] of Object.entries(node))
        if (!ignoredContainer(key, child) && (object(child) || Array.isArray(child)))
          visit(child, undefined, false, depth + 1, false)
      return
    }
    const properties = Object.hasOwn(node, "properties") ? node.properties : {}
    if (!object(properties)) throw new Error("Invalid MCP input schema properties.")
    for (const [key, child] of Object.entries(properties)) {
      visit(
        child,
        object(value) && Object.hasOwn(value, key) ? value[key] : undefined,
        reachable || depth === 0,
        depth + 1,
      )
    }
    for (const key of applicators) {
      if (!Object.hasOwn(node, key)) continue
      const item = node[key]
      const children = Array.isArray(item)
        ? arrayValues(item)
        : item && schemaMaps.includes(key)
          ? Object.values(item)
          : [item]
      for (const child of children) {
        if (key === "dependencies" && (typeof child === "string" || stringArray(child))) continue
        if (key === "extends" && typeof child === "string")
          throw new Error("MCP input schema references are not supported.")
        visit(child, undefined, false, depth + 1)
      }
    }
    // Extension keywords cannot hide annotations; non-schema containers are not schemas.
    for (const [key, child] of Object.entries(node))
      if (!traversed.has(key) && !ignoredContainer(key, child) && (object(child) || Array.isArray(child)))
        visit(child, undefined, false, depth + 1, false)
  }
  visit(schema, args, false, 0)
  return headers
}

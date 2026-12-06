import type { CallToolResult } from "@modelcontextprotocol/client"
import type { Args } from "../shared/types.ts"
import type { McpUiResourceCsp } from "@modelcontextprotocol/ext-apps/app-bridge"

export interface ViewKey {
  handle: string
  sessionID: string
}
export interface ViewCall extends ViewKey {
  name: string
  arguments: Args
}
export interface AppView {
  html: string
  args: Args
  result: CallToolResult
  title: string
  csp: McpUiResourceCsp
}
const fields = { handle: { type: "string", format: "uuid" }, sessionID: { type: "string" } } as const
const jsonObject = { type: "object" } as const
function shape<const T extends Record<string, object>>(properties: T) {
  return { type: "object", properties, required: Object.keys(properties), additionalProperties: false } as const
}
const session = shape({ sessionID: { type: "string" } })
// Portable contract shared by the server and Desktop's restricted GUI loader.
export const Apps = {
  id: "mcp-apps",
  methods: {
    view: {
      input: shape(fields),
      output: shape({
        html: { type: "string" },
        args: jsonObject,
        result: jsonObject,
        title: { type: "string" },
        csp: jsonObject,
      }),
    },
    call: { input: shape({ ...fields, name: { type: "string" }, arguments: jsonObject }), output: jsonObject },
    tools: { input: shape(fields), output: shape({ tools: { type: "array", items: jsonObject } }) },
    views: {
      input: session,
      output: shape({ views: { type: "array", items: jsonObject } }),
    },
  },
  events: { changed: { schema: session } },
} as const

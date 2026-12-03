import { fromJsonSchema, type JsonSchemaType } from "@modelcontextprotocol/client"

/** All tool arguments here are required. The SDK supplies the Standard Schema adapter. */
export function input<T>(properties: Record<string, JsonSchemaType>) {
  return fromJsonSchema<T>({
    type: "object",
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  })
}

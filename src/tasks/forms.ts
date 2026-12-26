import { specTypeSchemas, type PrimitiveSchemaDefinition } from "@modelcontextprotocol/client"
import type { ElicitRequestV2 } from "@modelcontextprotocol/ext-tasks/core/v2"
import { fingerprint } from "../shared/client.ts"
import { FORM_SOURCE, type TaskForm } from "./rpc.ts"

type Field = TaskForm["fields"][number]

function field(key: string, property: PrimitiveSchemaDefinition, required: boolean): Field {
  const base = { key, title: property.title ?? key, description: property.description, required }
  switch (property.type) {
    case "boolean":
      return { ...base, type: "boolean", default: property.default }
    case "integer":
    case "number":
      return {
        ...base,
        type: property.type,
        minimum: property.minimum,
        maximum: property.maximum,
        default: property.default,
      }
    case "array":
      return {
        ...base,
        type: "multiselect",
        options:
          "anyOf" in property.items
            ? property.items.anyOf.map(({ const: value, title }) => ({ value, label: title }))
            : property.items.enum.map((value) => ({ value, label: value })),
        custom: false,
        minItems: property.minItems,
        maxItems: property.maxItems,
        default: property.default,
      }
    case "string": {
      const options =
        "oneOf" in property
          ? property.oneOf.map(({ const: value, title }) => ({ value, label: title }))
          : "enum" in property
            ? property.enum.map((value, index) => ({
                value,
                label: ("enumNames" in property ? property.enumNames?.[index] : undefined) ?? value,
              }))
            : undefined
      return {
        ...base,
        type: "string",
        options,
        custom: options ? false : undefined,
        format: "format" in property ? property.format : undefined,
        minLength: "minLength" in property ? property.minLength : undefined,
        maxLength: "maxLength" in property ? property.maxLength : undefined,
        default: property.default,
      }
    }
  }
}

export function taskForm(task: { handle: string; server: string }, key: string, params: ElicitRequestV2["params"]) {
  let fields: TaskForm["fields"]
  let urlMode = false
  let approvalOnly = false
  if (params.mode === "url") {
    const url = URL.parse(params.url)
    if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) return
    fields = [{ key: "opened", type: "external", url: url.href }]
    urlMode = true
  } else {
    const schema = specTypeSchemas.ElicitRequestFormParams["~standard"].validate(params)
    if (schema.issues) return
    const requested = schema.value.requestedSchema
    const [first, ...rest] = Object.entries(requested.properties).map(([name, property]) =>
      field(name, property, requested.required?.includes(name) ?? false),
    )
    approvalOnly = !first
    fields = first
      ? [first, ...rest]
      : [
          {
            key: "confirm",
            title: "Confirm request",
            type: "string",
            default: "confirm",
            options: [{ value: "confirm", label: "Confirm" }],
            custom: false,
            required: true,
          },
        ]
  }
  const form: TaskForm = {
    id: `frm_mcp_task_${fingerprint([task.handle, key, params.message, fields])}`,
    title: `${task.server} needs input for an MCP task`,
    metadata: { kind: "mcp-elicitation", source: FORM_SOURCE, task: task.handle, message: params.message },
    fields,
  }
  return { form, key, urlMode, approvalOnly }
}

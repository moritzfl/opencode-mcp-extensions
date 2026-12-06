import type { Context } from "@opencode/plugin/gui"

export const FORM_SOURCE = "mcp-tasks"
type SessionFormCreateInput = Parameters<Context["client"]["session"]["form"]["create"]>[0]
export type TaskForm = Omit<SessionFormCreateInput, "sessionID" | "id"> & { id: string }
export type PendingForms = {
  forms: { handle: string; form: TaskForm }[]
  checking: string[]
}
export type TaskSummary = {
  handle: string
  server: string
  tool: string
  status: string
  statusMessage?: string
  forms: number
  cancellationRequested?: boolean
}

const string = { type: "string" } as const
const object = { type: "object" } as const
const session = {
  type: "object",
  properties: { sessionID: string },
  required: ["sessionID"],
  additionalProperties: false,
} as const

export const TaskForms = {
  id: "mcp-tasks",
  methods: {
    pending: {
      input: session,
      output: {
        type: "object",
        properties: {
          forms: { type: "array", items: object },
          checking: { type: "array", items: string },
        },
        required: ["forms", "checking"],
        additionalProperties: false,
      },
    },
    reply: {
      input: {
        type: "object",
        properties: { sessionID: string, handle: string, formID: string, answer: object },
        required: ["sessionID", "handle", "formID"],
        additionalProperties: false,
      },
      output: { type: "object", additionalProperties: false },
    },
    list: {
      input: session,
      output: {
        type: "object",
        properties: { tasks: { type: "array", items: object } },
        required: ["tasks"],
        additionalProperties: false,
      },
    },
    cancel: {
      input: {
        type: "object",
        properties: { sessionID: string, handle: string },
        required: ["sessionID", "handle"],
        additionalProperties: false,
      },
      output: { type: "object", additionalProperties: false },
    },
  },
  events: { changed: { schema: session } },
} as const

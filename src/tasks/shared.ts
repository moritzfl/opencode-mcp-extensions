import type { SessionApi } from "@opencode/client/promise/api"

export const FORM_SOURCE = "mcp-tasks"
type SessionFormCreateInput = Parameters<SessionApi["form"]["create"]>[0]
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

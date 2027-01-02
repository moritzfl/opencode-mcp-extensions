import type { PendingForms, TaskForm, TaskSummary } from "../shared.ts"

export type Scope = { server: string; directory: string }
export type NativeForm = TaskForm & { sessionID: string }
export type NativeDetail = NativeForm & {
  state:
    | { status: "pending" }
    | { status: "answered"; answer: Record<string, unknown> }
    | { status: "cancelled"; message?: string }
}

export class HostError extends Error {
  readonly status: number
  readonly type?: string
  readonly tag?: string
  readonly sessionID?: string
  readonly body: unknown

  constructor(message: string, response: ServerResponse, body: unknown) {
    super(message)
    this.name = "HostError"
    this.status = response.status
    this.body = body
    const recordBody = record(body)
    const detail = recordBody && record(recordBody.error) ? recordBody.error : recordBody
    this.type = string(detail?.type)
    this.tag = string(detail?._tag)
    this.sessionID = string(detail?.sessionID)
  }
}

function record(value: unknown): Record<string, any> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, any>)
    : undefined
}

function string(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

export function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function responseError(response: ServerResponse, fallback: string): HostError {
  const body = response.json
  const detail = record(body?.error) ? body.error : body
  const detailMessage = string(detail?.message) ?? string(detail?.error)
  return new HostError(
    detailMessage ||
      response.error ||
      response.text ||
      `${fallback}${response.status ? ` (HTTP ${response.status})` : ""}`,
    response,
    body,
  )
}

export function isRpcUnavailable(error: unknown): boolean {
  return error instanceof HostError && (error.type === "rpc.unavailable" || error.type === "rpc.method_not_found")
}

export function isSessionNotFound(error: unknown, sessionID: string): boolean {
  return (
    error instanceof HostError &&
    error.status === 404 &&
    error.tag === "SessionNotFoundError" &&
    error.sessionID === sessionID
  )
}

export function isFormError(error: unknown, tag: "FormNotFoundError" | "FormAlreadySettledError"): boolean {
  return error instanceof HostError && error.tag === tag
}

function options(scope: Scope, timeout = 15): ServerRequestOptions {
  // Always send the location and timeout. Besides routing correctly, this avoids
  // the host's cache-only GET fast path, which cannot report real HTTP statuses.
  return { server: scope.server, directory: scope.directory, timeout }
}

async function request(
  Server: ServerService,
  method: HttpMethod,
  path: string,
  body: unknown,
  scope: Scope,
  fallback: string,
): Promise<ServerResponse> {
  const response = await Server.RequestAsync(method, path, body, options(scope))
  if (!response.ok) throw responseError(response, fallback)
  return response
}

function data(response: ServerResponse, fallback: string): any {
  const body = record(response.json)
  if (!body || !Object.hasOwn(body, "data")) throw new Error(`${fallback}: invalid response envelope.`)
  return body.data
}

function output(response: ServerResponse, fallback: string): any {
  const body = record(response.json)
  if (!body || !Object.hasOwn(body, "output")) throw new Error(`${fallback}: invalid response envelope.`)
  return body.output
}

const fieldTypes = new Set(["string", "number", "integer", "boolean", "multiselect", "external"])
function taskForm(value: unknown, native: boolean): TaskForm | NativeForm {
  const form = record(value)
  if (
    !form ||
    typeof form.id !== "string" ||
    typeof form.title !== "string" ||
    (native && typeof form.sessionID !== "string") ||
    !Array.isArray(form.fields) ||
    form.fields.length === 0 ||
    (form.metadata !== undefined && !record(form.metadata)) ||
    form.fields.some((field: unknown) => {
      const item = record(field)
      return (
        !item ||
        typeof item.key !== "string" ||
        typeof item.type !== "string" ||
        !fieldTypes.has(item.type) ||
        (item.type === "external" && typeof item.url !== "string")
      )
    })
  )
    throw new Error("The Tasks service returned an invalid form.")
  return value as TaskForm | NativeForm
}

function pendingForms(value: unknown): PendingForms {
  const result = record(value)
  if (!result || !Array.isArray(result.forms) || !Array.isArray(result.checking)) {
    throw new Error("The Tasks service returned an invalid pending-form response.")
  }
  return {
    forms: result.forms.map((row: unknown) => {
      const item = record(row)
      if (!item || typeof item.handle !== "string") {
        throw new Error("The Tasks service returned an invalid pending-form row.")
      }
      return { handle: item.handle, form: taskForm(item.form, false) as TaskForm }
    }),
    checking: result.checking.map((handle: unknown) => {
      if (typeof handle !== "string") throw new Error("The Tasks service returned an invalid task handle.")
      return handle
    }),
  }
}

function taskSummary(value: unknown): TaskSummary {
  const task = record(value)
  if (
    !task ||
    typeof task.handle !== "string" ||
    typeof task.server !== "string" ||
    typeof task.tool !== "string" ||
    typeof task.status !== "string" ||
    typeof task.forms !== "number" ||
    !Number.isFinite(task.forms) ||
    task.forms < 0 ||
    (task.statusMessage !== undefined && typeof task.statusMessage !== "string") ||
    (task.cancellationRequested !== undefined && typeof task.cancellationRequested !== "boolean")
  )
    throw new Error("The Tasks service returned an invalid task summary.")
  return value as TaskSummary
}

function nativeDetail(value: unknown, sessionID: string): NativeDetail {
  const form = taskForm(value, true) as NativeForm
  const detail = record(value)
  const state = record(detail?.state)
  if (
    form.sessionID !== sessionID ||
    !state ||
    (state.status !== "pending" && state.status !== "answered" && state.status !== "cancelled") ||
    (state.status === "answered" && !record(state.answer))
  )
    throw new Error("The OpenCode server returned an invalid native form.")
  return value as NativeDetail
}

export function createClient(Server: ServerService) {
  const path = (sessionID: string, formID?: string) =>
    `/api/session/${Server.EncodeUri(sessionID)}/form${formID ? `/${Server.EncodeUri(formID)}` : ""}`

  async function rpc(method: string, input: unknown, scope: Scope): Promise<any> {
    const response = await Server.RpcAsync("mcp-tasks", method, input, options(scope))
    if (!response.ok) throw responseError(response, `Tasks RPC ${method} failed`)
    return output(response, `Tasks RPC ${method}`)
  }

  return {
    async pending(sessionID: string, scope: Scope): Promise<PendingForms | undefined> {
      try {
        return pendingForms(await rpc("pending", { sessionID }, scope))
      } catch (error) {
        if (isRpcUnavailable(error)) return undefined
        throw error
      }
    },
    async list(sessionID: string, scope: Scope): Promise<TaskSummary[]> {
      const result = record(await rpc("list", { sessionID }, scope))
      if (!result || !Array.isArray(result.tasks)) throw new Error("The Tasks service returned an invalid task list.")
      return result.tasks.map(taskSummary)
    },
    async cancel(sessionID: string, handle: string, scope: Scope): Promise<void> {
      await rpc("cancel", { sessionID, handle }, scope)
    },
    async reply(
      sessionID: string,
      handle: string,
      formID: string,
      answer: Record<string, unknown> | undefined,
      scope: Scope,
    ): Promise<void> {
      await rpc("reply", { sessionID, handle, formID, ...(answer === undefined ? {} : { answer }) }, scope)
    },
    async forms(sessionID: string, scope: Scope): Promise<NativeForm[]> {
      const response = await request(Server, "GET", path(sessionID), undefined, scope, "Listing forms failed")
      const rows = data(response, "Listing forms")
      if (!Array.isArray(rows)) throw new Error("The OpenCode server returned an invalid form list.")
      return rows.map((row) => {
        const form = taskForm(row, true) as NativeForm
        if (form.sessionID !== sessionID) throw new Error("The OpenCode server returned a form for another session.")
        return form
      })
    },
    async form(sessionID: string, formID: string, scope: Scope): Promise<NativeDetail | undefined> {
      try {
        const response = await request(
          Server,
          "GET",
          path(sessionID, formID),
          undefined,
          scope,
          "Reading a form failed",
        )
        return nativeDetail(data(response, "Reading a form"), sessionID)
      } catch (error) {
        if (isFormError(error, "FormNotFoundError")) return undefined
        throw error
      }
    },
    async create(sessionID: string, form: TaskForm, scope: Scope): Promise<NativeForm> {
      const response = await request(
        Server,
        "POST",
        path(sessionID),
        { id: form.id, title: form.title, metadata: form.metadata, fields: form.fields },
        scope,
        "Creating a form failed",
      )
      const created = taskForm(data(response, "Creating a form"), true) as NativeForm
      if (created.sessionID !== sessionID || created.id !== form.id)
        throw new Error("The OpenCode server created a different form.")
      return created
    },
    async cancelForm(sessionID: string, formID: string, scope: Scope): Promise<void> {
      await request(Server, "DELETE", path(sessionID, formID), undefined, scope, "Cancelling a form failed")
    },
  }
}

export type Client = ReturnType<typeof createClient>

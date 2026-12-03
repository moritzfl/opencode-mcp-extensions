import type { TaskForm } from "./rpc.ts"

export type BooleanLabels = { yes: string; no: string }

/** Keep the task's stable form ID and original schema when changing its presentation. */
export function questionForm(form: TaskForm, labels: BooleanLabels): TaskForm {
  const [field, ...rest] = form.fields
  if (rest.length !== 0 || (field.type !== "boolean" && field.type !== "string")) return form

  const boolean = field.type === "boolean"
  const options = boolean
    ? [
        { value: "true", label: labels.yes },
        { value: "false", label: labels.no },
      ]
    : field.custom
      ? undefined
      : field.options
  if (!options || options.length < 2 || options.length > 5) return form

  const prompt = String(form.metadata?.message ?? form.title)
  const description =
    field.description && !prompt.includes(field.description) ? `${prompt}\n\n${field.description}` : prompt
  return {
    ...form,
    metadata: { ...form.metadata, kind: "question", closedChoices: true },
    fields: [
      {
        key: field.key,
        title: field.title,
        type: "string",
        description,
        required: field.required,
        options,
        custom: false,
        ...(field.type === "string"
          ? { format: field.format, minLength: field.minLength, maxLength: field.maxLength, pattern: field.pattern }
          : {}),
      },
    ],
  }
}

export function questionAnswer(
  form: TaskForm,
  native: Pick<TaskForm, "metadata">,
  answer: Readonly<Record<string, unknown>>,
) {
  const field = form.fields[0]
  if (native.metadata?.closedChoices && field.type === "boolean") {
    const value = answer[field.key]
    if (value === "true" || value === "false") return { ...answer, [field.key]: value === "true" }
  }
  return { ...answer }
}

export function requestCode(form: TaskForm) {
  return form.id.slice(-12)
}

export function numberedQuestion(form: TaskForm) {
  const native = questionForm(form, { yes: "Yes", no: "No" })
  const field = native.fields[0]
  if (native === form || field.type !== "string" || !field.options) return
  const options = field.options
  return {
    prompt: field.description ?? form.title,
    options,
    answer(number: number) {
      const option = options[number - 1]
      if (!option) throw new Error(`Choose a number from 1 to ${options.length}.`)
      return questionAnswer(form, native, { [field.key]: option.value })
    },
  }
}

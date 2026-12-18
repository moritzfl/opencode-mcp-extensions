import ui = require("@opencode/ui")
import type { TaskSummary } from "../shared.ts"
import { terminal, type TaskModel } from "./model.ts"

const MUTED = Object.freeze({ size: 12, color: "text-weak" as const, wrap: true })
const VALUE = Object.freeze({ size: 12, color: "text-base" as const, wrap: true, selectable: true })

function button(view: View, text: string, onPress: () => void, props: UiButtonProps = {}) {
  return ui.button({ text, size: "small", onPress: view.Handler(onPress), ...props })
}

function statusColor(task: TaskSummary) {
  if (task.cancellationRequested || task.status === "cancelled") return "status-warning" as const
  if (task.status === "failed") return "status-danger" as const
  if (task.status === "completed") return "status-success" as const
  return "text-weak" as const
}

function taskCard(view: View, model: TaskModel, task: TaskSummary) {
  const cancellation = !!task.cancellationRequested && !terminal(task.status)
  const label = cancellation ? "Cancellation requested" : task.status.replaceAll("_", " ")
  return ui.col({ key: task.handle, w: "full", pad: 10, gap: 6, fill: "surface-1", border: "border-weak", radius: 6 }, [
    ui.row({ w: "full", justify: "between", align: "start", gap: 8, wrap: true }, [
      ui.text(`${task.server}: ${task.tool}`, { grow: 1, shrink: true, weight: "semibold", wrap: true }),
      ui.text(label, { size: 12, color: statusColor(task), wrap: true }),
    ]),
    task.statusMessage ? ui.text(task.statusMessage, MUTED, { selectable: true }) : null,
    ui.row({ w: "full", gap: 6, mt: 4, wrap: true }, [
      button(view, `Go to questions${task.forms ? ` (${task.forms})` : ""}`, () => model.focusQuestions(task.handle), {
        key: `${task.handle}:questions`,
        variant: "outline",
        disabled: !task.forms || !model.hasForms(task.handle),
      }),
      button(view, cancellation ? "Cancellation requested" : "Request cancellation", () => model.cancel(task.handle), {
        key: `${task.handle}:cancel`,
        variant: "ghost",
        disabled: terminal(task.status) || cancellation || model.busy,
      }),
    ]),
  ])
}

export function renderPanel(view: View, model: TaskModel | undefined, props: PanelProps) {
  const key = `tasks-${model?.serverID ?? "unknown"}-${props.sessionId}-${props.placement}`
  if (!model) {
    return view.Memo(key, "loading", () => ui.text("Loading MCP tasks…", MUTED, { pad: 16 }))
  }
  const version = [model.changed.Version(), props.width, props.height, props.active].join(":")
  return view.Memo(key, version, () => {
    const tasks = model.tasks
    const body = tasks.length
      ? ui.virtualList({
          w: "full",
          grow: 1,
          minH: 0,
          count: tasks.length,
          estimatedRowHeight: 132,
          version: model.changed.Version(),
          rowVersions: tasks.map(
            (task) =>
              `${task.status}:${task.statusMessage ?? ""}:${task.forms}:${task.cancellationRequested ?? false}:${model.busy}:${model.hasForms(task.handle)}`,
          ),
          scrollY: true,
          gap: 8,
          rowKey: (index) => tasks[index]?.handle ?? String(index),
          renderRow: (index) => taskCard(view, model, tasks[index]),
        })
      : ui.col({ w: "full", grow: 1, minH: 0, scrollY: true, pad: 16 }, [
          ui.text(
            !model.online
              ? "Connect to an OpenCode server to inspect MCP tasks."
              : model.refreshing
                ? "Loading MCP tasks…"
                : "No MCP tasks in this session.",
            MUTED,
            { role: "status" },
          ),
        ])

    return ui.col({ w: "full", h: "full", minH: 0, fill: "bg-base" }, [
      ui.row({ w: "full", px: 12, py: 8, justify: "between", align: "center", gap: 8, border: "border-weak" }, [
        ui.col({ grow: 1, shrink: true, gap: 2 }, [
          ui.text("MCP Tasks", { size: 14, weight: "semibold" }),
          ui.text("Durable tool calls and pending questions in this session.", MUTED),
        ]),
        button(view, "Refresh", () => model.refresh(true), {
          key: "tasks:refresh",
          variant: "ghost",
          icon: "rotate-cw",
          loading: model.refreshing,
          label: "Refresh MCP tasks",
        }),
      ]),
      model.error
        ? ui.text(model.error, {
            size: 12,
            color: "status-danger",
            wrap: true,
            selectable: true,
            role: "alert",
            px: 12,
            py: 8,
          })
        : null,
      model.cancelError
        ? ui.text(model.cancelError, {
            size: 12,
            color: "status-danger",
            wrap: true,
            selectable: true,
            role: "alert",
            px: 12,
            py: 8,
          })
        : null,
      ui.col({ w: "full", grow: 1, minH: 0, pad: 12 }, [body]),
      ui.row({ w: "full", px: 12, py: 6, align: "center", border: "border-weak" }, [
        ui.text(
          !model.online
            ? "Server is not connected."
            : model.refreshing
              ? "Refreshing tasks and forms…"
              : "Forms synchronize with this session’s OpenCode server.",
          VALUE,
          { grow: 1, shrink: true, role: "status" },
        ),
      ]),
    ])
  })
}

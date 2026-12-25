import type { TodoStatus } from "../lib/types.js";

const ITEM_STATUS_LABELS: Record<TodoStatus, string> = {
  todo: "To-do",
  needs_revision: "Needs revision",
  blocked: "Blocked",
  awaiting_check: "Awaiting check",
  done: "Done",
};

/** The `<option>` list for a feature or to-do status select; only to-dos can await a check. */
export function ItemStatusOptions({ todo = false }: { todo?: boolean }) {
  return (
    <>
      {(Object.keys(ITEM_STATUS_LABELS) as TodoStatus[]).filter((status) => todo || status !== "awaiting_check").map((status) => (
        <option key={status} value={status}>{ITEM_STATUS_LABELS[status]}</option>
      ))}
    </>
  );
}

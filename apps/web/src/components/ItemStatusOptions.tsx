import type { FeatureItemStatus } from "../lib/types.js";

const ITEM_STATUS_LABELS: Record<FeatureItemStatus, string> = {
  todo: "To-do",
  needs_revision: "Needs revision",
  blocked: "Blocked",
  done: "Done",
};

/** The `<option>` list for any feature or to-do status select. */
export function ItemStatusOptions() {
  return (
    <>
      {(Object.keys(ITEM_STATUS_LABELS) as FeatureItemStatus[]).map((status) => (
        <option key={status} value={status}>{ITEM_STATUS_LABELS[status]}</option>
      ))}
    </>
  );
}

/**
 * Dashboard icons. Everything comes from Primer Octicons (MIT), GitHub's own set,
 * to match the GitHub-like surfaces in DESIGN.md. Import icons from here rather
 * than from the package so the choices (which glyph means "blocked", which means
 * "decision") stay in one place.
 */
import {
  BlockedIcon,
  CheckCircleFillIcon,
  CircleIcon,
  FileIcon,
  FileMediaIcon,
  IssueReopenedIcon,
  MarkdownIcon,
  type Icon,
} from "@primer/octicons-react";
import type { FeatureItemStatus } from "../lib/types.js";
import { itemStatusColor } from "../styles/ui.js";

export {
  ArchiveIcon,
  ArrowLeftIcon,
  CheckCircleFillIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  EyeClosedIcon,
  EyeIcon,
  FileDirectoryFillIcon,
  GearIcon,
  InfoIcon,
  LawIcon,
  PauseIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  QuestionIcon,
  ScreenFullIcon,
  SearchIcon,
  SignOutIcon,
  TrashIcon,
  XIcon,
} from "@primer/octicons-react";

const STATUS_ICONS: Record<FeatureItemStatus, { icon: Icon; label: string }> = {
  todo: { icon: CircleIcon, label: "To-do" },
  needs_revision: { icon: IssueReopenedIcon, label: "Needs revision" },
  blocked: { icon: BlockedIcon, label: "Blocked" },
  done: { icon: CheckCircleFillIcon, label: "Done" },
};

/** Coloured status mark for a feature or to-do, labelled for screen readers. */
export function ItemStatusIcon({ status }: { status: string }) {
  const entry = STATUS_ICONS[status as FeatureItemStatus] ?? STATUS_ICONS.todo;
  const Glyph = entry.icon;
  return (
    <span className="k-glyph" style={{ color: itemStatusColor(status) }} role="img" aria-label={entry.label} title={entry.label}>
      <Glyph size={16} />
    </span>
  );
}

const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "avif", "ico"]);

/** File-type icon for the project file tree and search results. */
export function FileTypeIcon({ name }: { name: string }) {
  const ext = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  if (ext === "md" || ext === "markdown") return <MarkdownIcon size={16} />;
  if (IMAGE_EXT.has(ext)) return <FileMediaIcon size={16} />;
  return <FileIcon size={16} />;
}

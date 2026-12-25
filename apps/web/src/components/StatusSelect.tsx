import { useEffect, useId, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import type { FeatureItemStatus, TodoStatus } from "../lib/types.js";
import { ItemStatusIcon, itemStatusLabel } from "./icons.js";

export const FEATURE_STATUSES: readonly FeatureItemStatus[] = ["todo", "needs_revision", "blocked", "done"];
/** Only to-dos can await a manual check. */
export const TODO_STATUSES: readonly TodoStatus[] = ["todo", "needs_revision", "blocked", "awaiting_check", "done"];

const MENU_GAP = 4;
const OPTION_HEIGHT = 34;
const MENU_CHROME = 10;

interface StatusSelectProps<T extends TodoStatus> {
  id?: string;
  "aria-label"?: string;
  className?: string;
  value: T;
  options: readonly T[];
  onChange: (status: T) => void;
}

/**
 * Status dropdown with coloured glyphs, which native `<option>`s cannot show.
 * Focus stays on the button; the active option is tracked with aria-activedescendant.
 * The menu is position: fixed so scrolling dialog bodies do not clip it.
 */
export function StatusSelect<T extends TodoStatus>({ id, "aria-label": ariaLabel, className, value, options, onChange }: StatusSelectProps<T>) {
  const listId = useId();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [menuStyle, setMenuStyle] = useState<CSSProperties | null>(null);
  const [active, setActive] = useState(0);
  const open = menuStyle !== null;

  function openMenu() {
    const button = buttonRef.current;
    if (!button) return;
    // Safari does not focus buttons on click, and closing relies on blur.
    button.focus();
    const rect = button.getBoundingClientRect();
    const height = options.length * OPTION_HEIGHT + MENU_CHROME;
    const above = rect.bottom + MENU_GAP + height > window.innerHeight && rect.top > height + MENU_GAP;
    setActive(Math.max(options.indexOf(value), 0));
    setMenuStyle({
      left: rect.left,
      minWidth: rect.width,
      ...(above ? { bottom: window.innerHeight - rect.top + MENU_GAP } : { top: rect.bottom + MENU_GAP }),
    });
  }

  function close() {
    setMenuStyle(null);
  }

  function choose(index: number) {
    close();
    const next = options[index];
    if (next !== undefined && next !== value) onChange(next);
  }

  useEffect(() => {
    if (!open) return;
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [open]);

  function onKeyDown(event: KeyboardEvent) {
    if (!open) {
      if (["ArrowDown", "ArrowUp", "Enter", " "].includes(event.key)) {
        event.preventDefault();
        openMenu();
      }
      return;
    }
    switch (event.key) {
      case "ArrowDown": setActive((current) => Math.min(current + 1, options.length - 1)); break;
      case "ArrowUp": setActive((current) => Math.max(current - 1, 0)); break;
      case "Home": setActive(0); break;
      case "End": setActive(options.length - 1); break;
      case "Enter":
      case " ": choose(active); break;
      case "Escape":
        // Close only the menu, not the dialog around it.
        event.stopPropagation();
        close();
        break;
      case "Tab": close(); return;
      default: {
        if (event.key.length !== 1 || event.metaKey || event.ctrlKey || event.altKey) return;
        const letter = event.key.toLowerCase();
        const match = options.findIndex((status) => itemStatusLabel(status).toLowerCase().startsWith(letter));
        if (match >= 0) setActive(match);
      }
    }
    event.preventDefault();
  }

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        id={id}
        className={`k-select k-status-select${className ? ` ${className}` : ""}`}
        role="combobox"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open ? `${listId}-${active}` : undefined}
        onClick={() => { if (open) close(); else openMenu(); }}
        onKeyDown={onKeyDown}
        onBlur={close}
      >
        <StatusLabel status={value} />
      </button>
      {menuStyle ? (
        // Keep focus on the button while the pointer is in the menu.
        <div id={listId} className="k-status-menu" role="listbox" aria-label="Status" style={menuStyle} onMouseDown={(event) => event.preventDefault()}>
          {options.map((status, index) => (
            <div
              key={status}
              id={`${listId}-${index}`}
              className={`k-status-menu__option${index === active ? " k-status-menu__option--active" : ""}`}
              role="option"
              aria-selected={status === value}
              onMouseEnter={() => setActive(index)}
              onClick={() => choose(index)}
            >
              <StatusLabel status={status} />
            </div>
          ))}
        </div>
      ) : null}
    </>
  );
}

function StatusLabel({ status }: { status: TodoStatus }) {
  return (
    <>
      <span aria-hidden="true" className="k-status-select__glyph"><ItemStatusIcon status={status} /></span>
      <span className="k-status-select__label">{itemStatusLabel(status)}</span>
    </>
  );
}

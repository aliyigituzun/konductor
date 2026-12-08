import { useEffect, useRef, type ReactNode } from "react";

interface ModalBackdropProps {
  onClose: () => void;
  /** Ignore Escape and outside presses, e.g. while a save is in flight. */
  locked?: boolean;
  className?: string;
  children: ReactNode;
}

/**
 * Shared modal backdrop. Closes on Escape and on a press that starts on the
 * backdrop itself, so dialogs need no stopPropagation. A backdrop that contains
 * another open backdrop (a picker inside a dialog) leaves Escape to the inner one.
 * The dashboard renders no portals, so DOM nesting matches modal nesting.
 */
export function ModalBackdrop({ onClose, locked = false, className, children }: ModalBackdropProps) {
  const ref = useRef<HTMLDivElement>(null);
  const latest = useRef({ onClose, locked });
  latest.current = { onClose, locked };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || latest.current.locked) return;
      if (ref.current?.querySelector(".k-backdrop")) return;
      latest.current.onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <div
      ref={ref}
      className={className ? `k-backdrop ${className}` : "k-backdrop"}
      role="presentation"
      onMouseDown={(event) => { if (event.target === event.currentTarget && !latest.current.locked) latest.current.onClose(); }}
    >
      {children}
    </div>
  );
}

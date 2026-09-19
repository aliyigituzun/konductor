import React, { useEffect, useRef } from "react";
import { Crepe } from "@milkdown/crepe";
import "@milkdown/crepe/theme/common/style.css";
import "@milkdown/crepe/theme/classic.css";

interface MarkdownEditorProps {
  value: string;
  onChange: (value: string) => void;
}

/**
 * Crepe keeps Markdown as its interchange format, so the editor never introduces
 * a second document representation into the project repository.
 */
export function MarkdownEditor({ value, onChange }: MarkdownEditorProps) {
  const root = useRef<HTMLDivElement>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  useEffect(() => {
    if (!root.current) return;
    const editor = new Crepe({ root: root.current, defaultValue: value });
    let disposed = false;
    editor.on((listener) => {
      listener.markdownUpdated((_ctx, markdown) => onChangeRef.current(markdown));
    });
    void editor.create().then(() => {
      if (disposed) void editor.destroy();
    });
    return () => {
      disposed = true;
      void editor.destroy();
    };
    // The parent keys this component by document path, so it remounts for a new
    // page but does not recreate the editor on every Markdown change.
  }, []);

  return <div ref={root} className="docs-editor" />;
}

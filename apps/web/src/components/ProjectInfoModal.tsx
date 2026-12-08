import React from "react";
import type { ProjectImportantPaths } from "../lib/types.js";
import { ModalBackdrop } from "./ModalBackdrop.js";
import { XIcon } from "./icons.js";

interface ProjectInfoModalProps {
  paths: ProjectImportantPaths;
  onClose: () => void;
}

export function ProjectInfoModal({ paths, onClose }: ProjectInfoModalProps) {
  return (
    <ModalBackdrop onClose={onClose}>
      <div className="k-dialog" style={{ width: "min(680px, 100%)" }}>
        <div className="k-dialog__header">
          Paths
          <span className="k-spacer" />
          <button type="button" className="k-dialog__close" onClick={onClose} aria-label="Close"><XIcon /></button>
        </div>
        <div className="k-dialog__body">
          <dl className="k-kv" style={{ gap: "6px 14px" }}>
            {Object.entries(paths).map(([key, value]) => (
              <React.Fragment key={key}>
                <dt>{key.replace(/_/g, " ")}</dt>
                <dd className="k-mono">{value}</dd>
              </React.Fragment>
            ))}
          </dl>
        </div>
      </div>
    </ModalBackdrop>
  );
}

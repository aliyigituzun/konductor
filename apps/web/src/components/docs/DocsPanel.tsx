import React, { useEffect, useMemo, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { useSearchParams } from "react-router-dom";
import { fetchProjectDocLinks, fetchProjectDocs, fetchProjectFileText, formatApiError, saveProjectDoc, type ProjectDocLinks } from "../../lib/registry.js";
import { MarkdownEditor } from "./MarkdownEditor.js";
import "./DocsPanel.css";
import { ErrorNotice } from "../ErrorNotice.js";

interface DocsPanelProps {
  projectId: string;
}

type Mode = "edit" | "preview";

type TemplateId = "blank" | "technical-guide" | "reference" | "game-location" | "game-character" | "game-item";

const PAGE_TEMPLATES: Array<{ id: TemplateId; label: string; content: (title: string) => string }> = [
  { id: "blank", label: "Blank page", content: (title) => `# ${title}\n\n` },
  { id: "technical-guide", label: "Technical guide", content: (title) => `# ${title}\n\n## Purpose\n\n## Prerequisites\n\n## Steps\n\n1. \n\n## Verification\n\n## Related pages\n\n` },
  { id: "reference", label: "Reference", content: (title) => `# ${title}\n\n## Overview\n\n## Configuration\n\n## Examples\n\n## Related pages\n\n` },
  { id: "game-location", label: "Game location", content: (title) => `---\ntype: location\n---\n\n# ${title}\n\n## Overview\n\n## Landmarks\n\n## Inhabitants\n\n## Connected locations\n\n` },
  { id: "game-character", label: "Game character", content: (title) => `---\ntype: character\n---\n\n# ${title}\n\n## Overview\n\n## Appearance\n\n## History\n\n## Relationships\n\n` },
  { id: "game-item", label: "Game item", content: (title) => `---\ntype: item\n---\n\n# ${title}\n\n## Description\n\n## Properties\n\n## Acquisition\n\n## Related pages\n\n` },
];

function isManagedDocPath(path: string | null): path is string {
  return path !== null && /^docs\/(?!.*(?:^|\/)\.{1,2}(?:\/|$)).+\.markdown?$/i.test(path);
}

function fileLabel(path: string): string {
  const parts = path.split("/");
  const basename = parts[parts.length - 1] ?? path;
  const label = basename.replace(/\.markdown?$/i, "").replace(/[-_]+/g, " ");
  return label === "index" ? "Overview" : label || path;
}

function documentTitle(content: string, fallback: string): string {
  const heading = content.match(/^#\s+(.+)$/m)?.[1]?.trim();
  return heading || fileLabel(fallback);
}

function normaliseNewPath(value: string): string {
  const trimmed = value.trim().replace(/^\/+/, "");
  const rooted = trimmed.startsWith("docs/") ? trimmed : `docs/${trimmed}`;
  return /\.markdown?$/i.test(rooted) ? rooted : `${rooted}.md`;
}

/** A Markdown-first writing surface for the project-owned `docs/` directory. */
export function DocsPanel({ projectId }: DocsPanelProps) {
  const [searchParams, setSearchParams] = useSearchParams();
  const selected = isManagedDocPath(searchParams.get("doc")) ? searchParams.get("doc") : null;
  const [docs, setDocs] = useState<string[] | null>(null);
  const [content, setContent] = useState<string | null>(null);
  const [savedContent, setSavedContent] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>("edit");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [newPath, setNewPath] = useState("");
  const [templateId, setTemplateId] = useState<TemplateId>("blank");
  const [links, setLinks] = useState<ProjectDocLinks | null>(null);

  const dirty = content !== null && content !== savedContent;
  const depthByPath = useMemo(() => new Map((docs ?? []).map((path) => [path, path.replace(/^docs\//, "").split("/").length - 1])), [docs]);

  function select(path: string) {
    if (path === selected) return;
    if (dirty && !window.confirm("Discard unsaved changes to this page?")) return;
    setSearchParams((current) => {
      const next = new URLSearchParams(current);
      next.set("doc", path);
      next.delete("file");
      return next;
    });
  }

  async function refreshDocs() {
    const files = await fetchProjectDocs(projectId);
    setDocs(files);
    return files;
  }

  useEffect(() => {
    let cancelled = false;
    setDocs(null);
    setError(null);
    void refreshDocs().catch((cause: unknown) => {
      if (!cancelled) setError(formatApiError(cause));
    });
    return () => { cancelled = true; };
  }, [projectId]);

  useEffect(() => {
    let cancelled = false;
    setContent(null);
    setSavedContent(null);
    setError(null);
    setMode("edit");
    if (!selected) return () => { cancelled = true; };
    void fetchProjectFileText(projectId, selected)
      .then((next) => {
        if (cancelled) return;
        setContent(next);
        setSavedContent(next);
      })
      .catch((cause: unknown) => { if (!cancelled) setError(formatApiError(cause)); });
    return () => { cancelled = true; };
  }, [projectId, selected]);

  useEffect(() => {
    let cancelled = false;
    setLinks(null);
    if (!selected) return () => { cancelled = true; };
    void fetchProjectDocLinks(projectId, selected)
      .then((next) => { if (!cancelled) setLinks(next); })
      // Link health is supplementary; an unavailable index must not interrupt writing.
      .catch(() => { if (!cancelled) setLinks({ path: selected, outgoing: [], backlinks: [] }); });
    return () => { cancelled = true; };
  }, [projectId, selected, savedContent]);

  async function save() {
    if (!selected || content === null) return;
    setSaving(true);
    setError(null);
    try {
      await saveProjectDoc(projectId, selected, content);
      setSavedContent(content);
      await refreshDocs();
    } catch (cause) {
      setError(formatApiError(cause));
    } finally {
      setSaving(false);
    }
  }

  async function createPage(event: React.FormEvent) {
    event.preventDefault();
    const path = normaliseNewPath(newPath);
    if (!newPath.trim()) return;
    setSaving(true);
    setError(null);
    try {
      const template = PAGE_TEMPLATES.find((candidate) => candidate.id === templateId) ?? PAGE_TEMPLATES[0]!;
      const initial = template.content(fileLabel(path));
      await saveProjectDoc(projectId, path, initial);
      await refreshDocs();
      setNewPath("");
      setSearchParams((current) => {
        const next = new URLSearchParams(current);
        next.set("doc", path);
        return next;
      });
    } catch (cause) {
      setError(formatApiError(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="docs">
      <aside className="docs__tree" aria-label="Documentation pages">
        <div className="docs__tree-head">
          <div>
            <h2>Docs</h2>
            <p>Stored in <code>docs/</code></p>
          </div>
        </div>
        <form className="docs__new" onSubmit={(event) => { void createPage(event); }}>
          <input className="k-input" value={newPath} onChange={(event) => setNewPath(event.target.value)} placeholder="New page path" aria-label="New document path" />
          <select className="k-input" value={templateId} onChange={(event) => setTemplateId(event.target.value as TemplateId)} aria-label="Page template">
            {PAGE_TEMPLATES.map((template) => <option value={template.id} key={template.id}>{template.label}</option>)}
          </select>
          <button className="k-btn k-btn--primary k-btn--sm" type="submit" disabled={saving || !newPath.trim()}>New page</button>
        </form>
        <div className="docs__pages">
          {docs === null ? <p className="docs__state">Loading pages…</p> : null}
          {docs?.length === 0 ? <p className="docs__state">Create the first page for this project.</p> : null}
          {docs?.map((path) => (
            <button
              type="button"
              key={path}
              className={`docs__page${selected === path ? " docs__page--active" : ""}`}
              style={{ paddingLeft: 12 + (depthByPath.get(path) ?? 0) * 14 }}
              onClick={() => select(path)}
              title={path}
            >
              <span className="docs__page-name">{fileLabel(path)}</span>
              <span className="docs__page-path">{path.replace(/^docs\//, "")}</span>
            </button>
          ))}
          {selected && links ? (
            <section className="docs__references" aria-label="Page references">
              <h3>References</h3>
              {links.outgoing.length > 0 ? <p className="docs__reference-label">Links from this page</p> : null}
              {links.outgoing.map((link, index) => link.path ? (
                <button type="button" className="docs__reference" key={`${link.target}-${index}`} onClick={() => select(link.path!)}>
                  {link.label}
                </button>
              ) : <span className="docs__reference docs__reference--broken" key={`${link.target}-${index}`}>{link.label} · missing</span>)}
              {links.backlinks.length > 0 ? <p className="docs__reference-label">Linked from</p> : null}
              {links.backlinks.map((link) => (
                <button type="button" className="docs__reference" key={link.path} onClick={() => select(link.path)}>{link.title}</button>
              ))}
              {links.outgoing.length === 0 && links.backlinks.length === 0 ? <p className="docs__state">No page references yet.</p> : null}
            </section>
          ) : null}
        </div>
      </aside>
      <section className="docs__workspace">
        {!selected ? (
          <div className="docs__empty">
            <h1>No page selected</h1>
            <p>Open a page from the list or create one.</p>
          </div>
        ) : error ? <div className="docs__empty"><ErrorNotice error={error} /></div>
          : content === null ? <div className="docs__empty">Loading page…</div>
            : (
              <>
                <header className="docs__bar">
                  <div>
                    <h1>{documentTitle(content, selected)}</h1>
                    <p>{selected}</p>
                  </div>
                  <div className="docs__actions">
                    <div className="docs__modes" role="group" aria-label="Document mode">
                      <button type="button" className={mode === "edit" ? "is-active" : ""} onClick={() => setMode("edit")}>Edit</button>
                      <button type="button" className={mode === "preview" ? "is-active" : ""} onClick={() => setMode("preview")}>Preview</button>
                    </div>
                    <button type="button" className="k-btn k-btn--primary k-btn--sm" disabled={!dirty || saving} onClick={() => { void save(); }}>
                      {saving ? "Saving…" : dirty ? "Save changes" : "Saved"}
                    </button>
                  </div>
                </header>
                <div className="docs__body">
                  {mode === "edit"
                    ? <MarkdownEditor key={selected} value={content} onChange={setContent} />
                    : <article className="docs__preview prose"><ReactMarkdown remarkPlugins={[remarkGfm]}>{content}</ReactMarkdown></article>}
                </div>
              </>
            )}
      </section>
    </div>
  );
}

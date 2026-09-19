# Wiki and Docs Builder Implementation Plan

## Goal

Give every Konductor project an operator-owned, Markdown-first documentation
workspace. It must work equally well for technical runbooks and release notes,
and for an informational game wiki with nested pages, links, images, and later
structured article metadata. The repository remains the durable source of truth:
Konductor is the editor, navigator, and publisher of those files, not a second
content silo.

## Product boundary

- Managed pages live under `docs/` and are UTF-8 Markdown files. Existing project
  files, including `README.md`, stay readable in Project Details but are never
  changed by the docs builder.
- The Docs tab provides hierarchy, visual editing, rendered preview, and explicit
  saves. Project Details continues to provide the general repository browser.
- A Docs page is identified by its repository-relative path; its title comes from
  its first Markdown heading when available, with the filename as a stable fallback.
- The initial editor is Milkdown Crepe, selected because it edits standard Markdown
  while offering a practical visual authoring experience. Its embedded AI feature is
  disabled; Konductor's own agent and permission model remains the only route for
  assisted writing.
- All document mutations stay within `docs/`, are size-limited, and require the
  dashboard's new `files:write` permission. Git owns durable revision history for
  this initial release.

## Delivery sequence

1. **Markdown workspace — implemented baseline**
   - Recursively list managed Markdown pages under `docs/`.
   - Add safe create/update API operations that cannot write outside that directory.
   - Add a Docs tab with a nested page list, visual editor, preview, explicit save,
     and a clear empty state.
   - Keep Project Details as a separate read-only repository explorer.
   - Add route and UI-adjacent tests plus package/type checks.

2. **Wiki navigation and authoring — started**
   - Resolve `[[Wiki links]]`, report broken links, and add a linked/backlinks panel.
     This is implemented for saved pages; inline links in the rendered article are
     the next refinement.
   - Add templates for technical guides, reference pages, game locations, characters,
     and items. This is implemented; templates produce ordinary Markdown and
     frontmatter.
   - Support safe image selection from the existing Asset Manager, emitting relative
     Markdown links instead of copying opaque editor data into the document.
   - Add document search over titles, paths, and content with results scoped to `docs/`.

3. **Revision and workflow**
   - Show the relevant Git history/diff for a page and allow an operator to restore a
     prior revision through an explicit confirmation flow.
   - Add draft/published frontmatter state, review attribution, and agent hand-offs
     that pass a page path rather than duplicating its content into prompts.
   - Surface doc changes in project activity while keeping progress rollups separate.

4. **Publishing and collaboration**
   - Add an optional Docusaurus publishing app that consumes the same `docs/` tree,
     with versions tied to Git tags/releases. It is a distinct deployment concern,
     not a second editor.
   - Add Yjs-based collaborative editing only when simultaneous authorship is needed;
     persist the resolved Markdown through the same protected write route.
   - Add game-wiki frontmatter schemas and configurable rendered infobox components.

## Acceptance criteria for the first slice

- An operator can create `docs/guide.md`, edit it visually, preview it, save it, and
  reload without losing content.
- API attempts to write a non-Markdown file, an oversized file, or any path outside
  `docs/` fail without touching the repository.
- The page tree discovers nested Markdown documents and does not expose ignored build
  or dependency folders.
- Existing Project Details reading behavior remains available and no existing project
  file is modified through the Docs UI.

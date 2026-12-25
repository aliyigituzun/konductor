import { useEffect, useRef, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  createAssetCategory,
  deleteAssetCategory,
  deleteAssetVariationRequest,
  deleteManagedAssetRequest,
  fetchAssetWorkspace,
  formatApiError,
  moveAssetCategory,
  moveManagedAssetRequest,
  requestManagedAsset,
  resolveAssetRequest,
  saveAssetSettings,
  setAssetVariationApproval,
  setAssetVariationUsage,
  updateAssetCategoryMetadata,
  updateAssetCategorySettings,
  updateAssetMetadata,
  uploadAssetVariation,
  uploadManagedAsset,
  type AssetWorkspaceData,
} from "../lib/registry.js";
import type { AgentProfile, AssetBucket, AssetBucketColor, AssetMetadata, AssetVariation, FeaturePhase, ManagedAsset, TodoItem } from "../lib/types.js";
import { ContextPickerField } from "./agents/ContextPickerField.js";
import "./AssetManager.css";
import { ModalBackdrop } from "./ModalBackdrop.js";
import { formatBytes } from "../styles/ui.js";
import { ChevronRightIcon, FileDirectoryFillIcon, PauseIcon, PlayIcon, PlusIcon, SearchIcon, XIcon } from "./icons.js";
import { StatusGlyph } from "./StatusGlyph.js";
import { toast } from "../lib/toast.js";
import { ErrorNotice } from "./ErrorNotice.js";
import { InputError } from "../lib/errors.js";

const UNCATEGORIZED_BUCKET_ID = "uncategorized";

declare module "react" {
  namespace JSX {
    interface IntrinsicElements {
      "model-viewer": React.HTMLAttributes<HTMLElement> & {
        src?: string;
        alt?: string;
        "camera-controls"?: boolean;
        "auto-rotate"?: boolean;
        "interaction-prompt"?: string;
        "shadow-intensity"?: string;
      };
    }
  }
}

type Preset = "no_relation" | "page_based" | "type_based" | "custom";

const presets: Array<{ id: Preset; title: string; detail: string }> = [
  { id: "no_relation", title: "No relation", detail: "Manual" },
  { id: "page_based", title: "Page based", detail: "Route, screen, scene, level" },
  { id: "type_based", title: "Type based", detail: "Media or source type" },
];

const folderColors: Array<{ id: AssetBucketColor; label: string; value: string }> = [
  { id: "gray", label: "Gray", value: "#6b7280" },
  { id: "red", label: "Red", value: "#dc2626" },
  { id: "orange", label: "Orange", value: "#ea580c" },
  { id: "yellow", label: "Yellow", value: "#ca8a04" },
  { id: "green", label: "Green", value: "#16a34a" },
  { id: "blue", label: "Blue", value: "#2563eb" },
  { id: "purple", label: "Purple", value: "#9333ea" },
  { id: "pink", label: "Pink", value: "#db2777" },
];

function folderColorValue(color: AssetBucketColor): string {
  return folderColors.find((item) => item.id === color)?.value ?? folderColors[0]!.value;
}

const emptyMetadata = (): AssetMetadata => ({
  description: "",
  tags: [],
  fields: {},
  expose_to_agents: false,
});

function FormDialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {

  return (
    <ModalBackdrop onClose={onClose}>
      <section className="k-dialog" style={{ width: "min(520px, 100%)" }} role="dialog" aria-modal="true" aria-label={title}>
        <div className="k-dialog__header">
          {title}
          <span className="k-spacer" />
          <button type="button" className="k-dialog__close" aria-label="Close" onClick={onClose}><XIcon /></button>
        </div>
        <div className="k-dialog__body" style={{ display: "grid", gap: 10 }}>{children}</div>
      </section>
    </ModalBackdrop>
  );
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error("Could not read file."));
    reader.onload = () => {
      const result = String(reader.result ?? "");
      resolve(result.includes(",") ? result.slice(result.indexOf(",") + 1) : result);
    };
    reader.readAsDataURL(file);
  });
}

function metadataFieldsText(metadata: AssetMetadata): string {
  return Object.entries(metadata.fields).map(([key, value]) => `${key}=${value}`).join("\n");
}

function parseMetadata(description: string, tags: string, fields: string, expose: boolean): AssetMetadata {
  return {
    description: description.trim(),
    tags: tags.split(",").map((item) => item.trim()).filter(Boolean),
    fields: Object.fromEntries(
      fields.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
        const separator = line.indexOf("=");
        return separator < 0 ? [line, ""] : [line.slice(0, separator).trim(), line.slice(separator + 1).trim()];
      }),
    ),
    expose_to_agents: expose,
  };
}

function previewUrl(projectId: string, assetId: string, variationId: string): string {
  return `/api/project/${encodeURIComponent(projectId)}/assets/items/${encodeURIComponent(assetId)}/variations/${encodeURIComponent(variationId)}/content`;
}

function primaryVariation(asset: ManagedAsset): AssetVariation | undefined {
  return asset.variations.find((variation) => variation.used) ?? asset.variations[0];
}

/** Starts playback, ignoring the rejection a pause (or unmount) before it starts causes. */
function playQuietly(media: HTMLMediaElement): void {
  void media.play().catch(() => undefined);
}

/** The tile or button a thumbnail sits in; hovering anywhere on it plays the video. */
const HOVER_TARGET = ".am__tile-btn, .am__variation-btn, .am__vchoice";

function VideoPreview({ src, label, large, interactive }: { src: string; label: string; large: boolean; interactive: boolean }) {
  const frame = useRef<HTMLDivElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  const [ready, setReady] = useState(false);

  useEffect(() => { setReady(false); }, [src]);

  // Thumbnails play muted from the start while hovered and rewind when left.
  useEffect(() => {
    if (large) return;
    const target = frame.current?.closest<HTMLElement>(HOVER_TARGET) ?? frame.current;
    if (!target) return;
    const enter = () => { if (video.current) playQuietly(video.current); };
    const leave = () => {
      const element = video.current;
      if (!element) return;
      element.pause();
      element.currentTime = 0;
    };
    target.addEventListener("pointerenter", enter);
    target.addEventListener("pointerleave", leave);
    return () => {
      target.removeEventListener("pointerenter", enter);
      target.removeEventListener("pointerleave", leave);
    };
  }, [large]);

  const toggle = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    const element = video.current;
    if (!element) return;
    if (element.paused) playQuietly(element);
    else element.pause();
  };
  return (
    <div ref={frame} className={`am__media${ready ? " am__media--ready" : ""}`}>
      {/* `#t=0.001` makes Safari paint the first frame instead of a blank box. */}
      <video
        ref={video}
        src={`${src}#t=0.001`}
        muted
        playsInline
        loop
        controls={large && interactive}
        preload="metadata"
        aria-label={label}
        onLoadedData={() => setReady(true)}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
      />
      {interactive && !large ? <button type="button" className="k-btn k-btn--sm am__media-btn" onClick={toggle} aria-label={`${playing ? "Pause" : "Play"} ${label}`}>{playing ? <PauseIcon /> : <PlayIcon />}</button> : null}
    </div>
  );
}

function AudioPreview({ src, label, interactive }: { src: string; label: string; interactive: boolean }) {
  const audio = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const toggle = async (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (!audio.current) return;
    if (audio.current.paused) playQuietly(audio.current);
    else audio.current.pause();
  };
  return (
    <div className="am__tile">
      <strong>AUDIO</strong>
      <audio ref={audio} src={src} preload="metadata" onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)} />
      {interactive ? <button type="button" className="k-btn k-btn--sm" onClick={(event) => void toggle(event)} aria-label={`${playing ? "Pause" : "Play"} ${label}`}>{playing ? <PauseIcon /> : <PlayIcon />}</button> : null}
    </div>
  );
}

function ModelPreview({ src, label }: { src: string; label: string }) {
  useEffect(() => { void import("@google/model-viewer"); }, []);
  return (
    <div className="am__media">
      <model-viewer src={src} alt={label} camera-controls auto-rotate interaction-prompt="none" shadow-intensity="1" className="am__model" />
      <span className="k-tag" style={{ position: "absolute", right: 6, bottom: 6 }}>3D</span>
    </div>
  );
}

function isDocumentVariation(variation: AssetVariation): "text" | "markdown" | "rtf" | "pdf" | null {
  const extension = variation.file_name.split(".").pop()?.toLowerCase();
  const mediaType = variation.media_type.toLowerCase();
  if (mediaType === "application/pdf" || extension === "pdf") return "pdf";
  if (mediaType === "text/markdown" || extension === "md" || extension === "markdown") return "markdown";
  if (mediaType === "text/rtf" || mediaType === "application/rtf" || mediaType === "application/x-rtf" || extension === "rtf") return "rtf";
  if (mediaType.startsWith("text/") || extension === "txt" || extension === "text") return "text";
  return null;
}

function rtfToText(value: string): string {
  return value
    .replace(/\\'[0-9a-f]{2}/gi, (match) => String.fromCharCode(Number.parseInt(match.slice(2), 16)))
    .replace(/\\u(-?\d+)\??/g, (_, code: string) => String.fromCharCode(Number(code) < 0 ? Number(code) + 65536 : Number(code)))
    .replace(/\\(par|line)\b/g, "\n")
    .replace(/\\[a-z]+-?\d* ?/gi, "")
    .replace(/[{}]/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function DocumentPreview({ src, kind }: { src: string; kind: "text" | "markdown" | "rtf" | "pdf" }) {
  const [content, setContent] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    if (kind === "pdf") return;
    let active = true;
    setContent(null);
    setLoadError(null);
    void fetch(src)
      .then((response) => { if (!response.ok) throw new InputError("Couldn't load the document."); return response.text(); })
      .then((value) => { if (active) setContent(kind === "rtf" ? rtfToText(value) : value); })
      .catch((error) => { if (active) setLoadError(error instanceof Error ? error.message : "Could not load document."); });
    return () => { active = false; };
  }, [kind, src]);

  if (kind === "pdf") return <iframe style={{ width: "100%", height: "100%", minHeight: 560, border: 0 }} src={src} title="PDF preview" />;
  if (loadError) return <div className="am__tile" style={{ minHeight: 420 }}><ErrorNotice error={loadError} /></div>;
  if (content === null) return <div className="am__tile" style={{ minHeight: 420 }}>…</div>;
  if (kind === "markdown") return <article className="am__doc"><div className="prose"><ReactMarkdown remarkPlugins={[remarkGfm]}>{content}</ReactMarkdown></div></article>;
  return <div className="am__doc"><pre>{content || "(empty)"}</pre></div>;
}

function AssetPreview({ projectId, asset, variation, large = false, interactive = true, requested = false }: { projectId: string; asset: ManagedAsset; variation: AssetVariation | undefined; large?: boolean; interactive?: boolean; requested?: boolean }) {
  if (!variation) return <div className={`am__tile${requested ? " am__tile--requested" : ""}`}><span>{requested ? "REQUESTED" : "EMPTY"}</span></div>;
  const source = previewUrl(projectId, asset.id, variation.id);
  const label = `${asset.name}: ${variation.name}`;
  if (variation.media_type.startsWith("image/")) return <img src={source} alt={label} style={large ? { objectFit: "contain" } : undefined} />;
  if (variation.media_type.startsWith("video/")) return <VideoPreview src={source} label={label} large={large} interactive={interactive} />;
  if (variation.media_type.startsWith("audio/")) return <AudioPreview src={source} label={label} interactive={interactive} />;
  if (variation.media_type.startsWith("model/")) return <ModelPreview src={source} label={label} />;
  const documentKind = isDocumentVariation(variation);
  if (large && documentKind) return <DocumentPreview src={source} kind={documentKind} />;
  const extension = variation.file_name.split(".").pop()?.toUpperCase() || "FILE";
  return <div className="am__tile"><strong style={{ fontSize: large ? 28 : 16 }}>{extension}</strong></div>;
}

function AssetDetailDialog({ projectId, asset, request, phases, busy, onClose, onSetUsed, onDeleteVariation, onDeleteAsset, onRequest, onResolveRequest, onUpload }: { projectId: string; asset: ManagedAsset; request: TodoItem | null; phases: FeaturePhase[]; busy: boolean; onClose: () => void; onSetUsed: (variationId: string, used: boolean) => void; onDeleteVariation: (variation: AssetVariation) => void; onDeleteAsset: () => void; onRequest: () => void; onResolveRequest: () => void; onUpload: (assetId: string, file: File, name: string, used: boolean) => Promise<boolean> }) {
  const [variationId, setVariationId] = useState(() => primaryVariation(asset)?.id ?? "");
  const variation = asset.variations.find((item) => item.id === variationId) ?? primaryVariation(asset);

  useEffect(() => { setVariationId(primaryVariation(asset)?.id ?? ""); }, [asset.id]);

  return (
    <ModalBackdrop onClose={onClose}>
      <section className="k-dialog am__detail" role="dialog" aria-modal="true" aria-label={asset.name}>
        <div className="am__detail-preview"><AssetPreview projectId={projectId} asset={asset} variation={variation} large requested={Boolean(request)} /></div>
        <div className="am__detail-side">
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <strong className="k-truncate" style={{ fontSize: 13 }}>{asset.name}</strong>
            <span className="k-spacer" />
            <button type="button" className="k-dialog__close" aria-label="Close" onClick={onClose}><XIcon /></button>
          </div>
          {asset.metadata.description ? <p className="k-note">{asset.metadata.description}</p> : null}
          {request ? (
            <div className="am__request">
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span className="k-tag k-tag--accent">Requested</span>
                <span className="k-faint k-truncate">{request.related_phase_ids.length ? request.related_phase_ids.map((id) => phases.find((phase) => phase.id === id)?.title ?? id).join(", ") : "No phase"}</span>
              </div>
              {request.description ? <p className="k-note">{request.description}</p> : null}
              <span className="k-faint">Uploading a file resolves it.</span>
            </div>
          ) : null}
          <div style={{ display: "grid", gap: 4 }}>
            <span className="k-label">Variations</span>
            {asset.variations.length === 0 ? <span className="k-faint">No variations yet</span> : null}
            {asset.variations.map((item) => (
              <button key={item.id} type="button" className={`am__vchoice${item.id === variation?.id ? " am__vchoice--active" : ""}`} onClick={() => setVariationId(item.id)}>
                <span className="am__vthumb"><AssetPreview projectId={projectId} asset={asset} variation={item} interactive={false} /></span>
                <span className="k-truncate"><strong>{item.name}</strong> <span className="k-faint">{formatBytes(item.size_bytes)}</span></span>
                <span className="k-tag">{item.used ? "used" : "unused"}</span>
              </button>
            ))}
          </div>
          <div className="k-actions">
            {variation ? (
              <>
                <button type="button" className="k-btn k-btn--sm" disabled={busy} onClick={() => onSetUsed(variation.id, !variation.used)}>{variation.used ? "Mark unused" : "Mark used"}</button>
                <button type="button" className="k-btn k-btn--sm k-btn--danger" disabled={busy} onClick={() => onDeleteVariation(variation)}>Delete variation</button>
              </>
            ) : null}
            {request
              ? <button type="button" className="k-btn k-btn--sm" disabled={busy} onClick={onResolveRequest}>Resolve request</button>
              : <button type="button" className="k-btn k-btn--sm" disabled={busy} onClick={onRequest}>Request asset</button>}
            <button type="button" className="k-btn k-btn--sm k-btn--danger" disabled={busy} onClick={onDeleteAsset}>Delete asset</button>
          </div>
          <VariationUploader asset={asset} busy={busy} onUpload={onUpload} />
        </div>
      </section>
    </ModalBackdrop>
  );
}

function MetadataEditor({ title, value, busy, onSave }: { title: string; value: AssetMetadata; busy: boolean; onSave: (metadata: AssetMetadata) => Promise<boolean> }) {
  const [open, setOpen] = useState(false);
  const [description, setDescription] = useState(value.description);
  const [tags, setTags] = useState(value.tags.join(", "));
  const [fields, setFields] = useState(metadataFieldsText(value));
  const [expose, setExpose] = useState(value.expose_to_agents);

  useEffect(() => {
    setDescription(value.description);
    setTags(value.tags.join(", "));
    setFields(metadataFieldsText(value));
    setExpose(value.expose_to_agents);
  }, [value]);

  if (!open) {
    return (
      <div className="am__meta-row">
        <span className="k-truncate">{value.description || "No metadata"}</span>
        <span className="k-tag">{value.expose_to_agents ? "shared" : "private"}</span>
        <span className="k-spacer" />
        <button type="button" className="k-btn k-btn--ghost k-btn--sm" onClick={() => setOpen(true)}>Edit {title}</button>
      </div>
    );
  }

  return (
    <div className="am__meta-form">
      <div className="k-field"><label className="k-label">Description</label><textarea className="k-textarea" style={{ minHeight: 56 }} value={description} onChange={(event) => setDescription(event.target.value)} /></div>
      <div className="k-field-grid">
        <div className="k-field"><label className="k-label">Tags</label><input className="k-input" placeholder="comma separated" value={tags} onChange={(event) => setTags(event.target.value)} /></div>
        <div className="k-field"><label className="k-label">Fields</label><textarea className="k-textarea" style={{ minHeight: 56 }} placeholder="key=value per line" value={fields} onChange={(event) => setFields(event.target.value)} /></div>
      </div>
      <label className="k-check"><input type="checkbox" checked={expose} onChange={(event) => setExpose(event.target.checked)} />Expose to agents</label>
      <div className="k-actions" style={{ justifyContent: "flex-end" }}>
        <button type="button" className="k-btn k-btn--sm" onClick={() => setOpen(false)}>Cancel</button>
        <button type="button" className="k-btn k-btn--sm k-btn--primary" disabled={busy} onClick={() => void onSave(parseMetadata(description, tags, fields, expose)).then((saved) => { if (saved) setOpen(false); })}>Save</button>
      </div>
    </div>
  );
}

function VariationUploader({ asset, busy, onUpload }: { asset: ManagedAsset; busy: boolean; onUpload: (assetId: string, file: File, name: string, used: boolean) => Promise<boolean> }) {
  const [file, setFile] = useState<File | null>(null);
  const [name, setName] = useState("");
  const [used, setUsed] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const submit = () => {
    setAttempted(true);
    if (!file) return;
    void onUpload(asset.id, file, name, used).then((uploaded) => {
      if (uploaded) { setFile(null); setName(""); setUsed(false); setAttempted(false); if (fileInput.current) fileInput.current.value = ""; }
    });
  };
  return (
    <div className="am__uploader">
      <div className="k-field">
        <label className="k-label">Add variation</label>
        <input ref={fileInput} className="k-input" style={attempted && !file ? { borderColor: "var(--danger)" } : undefined} type="file" onChange={(event) => setFile(event.target.files?.[0] ?? null)} />
      </div>
      <div className="k-field"><label className="k-label">Label</label><input className="k-input" value={name} placeholder="B, blue finish…" onChange={(event) => setName(event.target.value)} /></div>
      <label className="k-check" style={{ paddingBottom: 6 }}><input type="checkbox" checked={used} onChange={(event) => setUsed(event.target.checked)} />Used</label>
      <button type="button" className="k-btn" disabled={busy} onClick={submit}>Upload</button>
    </div>
  );
}


type FolderOption = { id: string; label: string; depth: number };

/** Root-first folder chain for `folderId`. Unknown ids yield []. */
function folderTrail(buckets: AssetBucket[], folderId: string | null): AssetBucket[] {
  const byId = new Map(buckets.map((bucket) => [bucket.id, bucket]));
  const trail: AssetBucket[] = [];
  const seen = new Set<string>();
  let current = folderId ? byId.get(folderId) : undefined;
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    trail.unshift(current);
    current = current.parent_id ? byId.get(current.parent_id) : undefined;
  }
  return trail;
}

function folderDescendants(buckets: AssetBucket[], folderId: string): Set<string> {
  const result = new Set<string>();
  const queue = [folderId];
  while (queue.length > 0) {
    const parent = queue.shift()!;
    for (const bucket of buckets) {
      if (bucket.parent_id === parent && !result.has(bucket.id)) { result.add(bucket.id); queue.push(bucket.id); }
    }
  }
  return result;
}

/** Depth-first folder list for selects, excluding the root archive and any ids in `omit`. */
function folderOptions(buckets: AssetBucket[], omit: Set<string> = new Set()): FolderOption[] {
  const options: FolderOption[] = [];
  const walk = (parentId: string | null, depth: number) => {
    for (const bucket of buckets) {
      if (bucket.id === UNCATEGORIZED_BUCKET_ID || bucket.parent_id !== parentId || omit.has(bucket.id)) continue;
      options.push({ id: bucket.id, label: bucket.title, depth });
      walk(bucket.id, depth + 1);
    }
  };
  walk(null, 0);
  return options;
}

function FolderSelect({ value, options, includeRoot, invalid, onChange, autoFocus }: { value: string; options: FolderOption[]; includeRoot: boolean; invalid?: boolean; onChange: (value: string) => void; autoFocus?: boolean }) {
  return (
    <select className="k-select" style={invalid ? { borderColor: "var(--danger)" } : undefined} value={value} onChange={(event) => onChange(event.target.value)} autoFocus={autoFocus}>
      {includeRoot ? <option value={UNCATEGORIZED_BUCKET_ID}>Assets</option> : null}
      {options.map((option) => <option key={option.id} value={option.id}>{`${"   ".repeat(option.depth)}${option.depth > 0 ? "└ " : ""}${option.label}`}</option>)}
    </select>
  );
}

function FolderIcon({ color = "gray" }: { color?: AssetBucketColor }) {
  return <FileDirectoryFillIcon className="am__folder-icon" fill={folderColorValue(color)} />;
}

type AssetKind = "image" | "audio" | "video" | "model" | "document" | "other" | "requested";

const KIND_FILTERS: Array<{ id: AssetKind; label: string; one: string }> = [
  { id: "image", label: "Images", one: "Image" },
  { id: "audio", label: "Audio", one: "Audio" },
  { id: "video", label: "Video", one: "Video" },
  { id: "model", label: "Models", one: "Model" },
  { id: "document", label: "Documents", one: "Document" },
  { id: "other", label: "Other", one: "File" },
];

/** What an asset is, from its primary variation's media type. */
function assetKind(asset: ManagedAsset): AssetKind {
  const variation = primaryVariation(asset);
  if (!variation) return "requested";
  const type = variation.media_type;
  if (type.startsWith("image/")) return "image";
  if (type.startsWith("audio/")) return "audio";
  if (type.startsWith("video/")) return "video";
  if (type.startsWith("model/") || /\.(glb|gltf|fbx|obj|usdz)$/i.test(variation.file_name)) return "model";
  if (isDocumentVariation(variation)) return "document";
  return "other";
}

/** The first variation waiting for the operator, with its 1-based position. */
function pendingVariation(asset: ManagedAsset): { variation: AssetVariation; number: number } | null {
  const index = asset.variations.findIndex((variation) => variation.approval === "pending");
  return index >= 0 ? { variation: asset.variations[index]!, number: index + 1 } : null;
}

function fileFormat(variation: AssetVariation): string {
  return variation.file_name.includes(".") ? variation.file_name.split(".").pop()!.toUpperCase() : variation.media_type.split("/").pop()?.toUpperCase() ?? "";
}

function madeBy(variation: AssetVariation, profiles: AgentProfile[]): string {
  if (variation.created_by === "agent") {
    const profile = profiles.find((item) => item.id === variation.originating_profile_id);
    return profile ? profile.title : "An agent";
  }
  if (variation.created_by === "import") return "Imported";
  return "Uploaded from the dashboard";
}

export function AssetManagerPanel({ projectId, profiles, phases }: { projectId: string; profiles: AgentProfile[]; phases: FeaturePhase[] }) {
  const [data, setData] = useState<AssetWorkspaceData | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [folderTitle, setFolderTitle] = useState("");
  const [folderInstruction, setFolderInstruction] = useState("");
  const [folderPreventAgentUploads, setFolderPreventAgentUploads] = useState(false);
  const [assetName, setAssetName] = useState("");
  const [assetFolder, setAssetFolder] = useState(UNCATEGORIZED_BUCKET_ID);
  const [assetFiles, setAssetFiles] = useState<File[]>([]);
  const [assetUsed, setAssetUsed] = useState(true);
  const [uploadAttempted, setUploadAttempted] = useState(false);
  const assetFileInput = useRef<HTMLInputElement>(null);
  const [libraryView, setLibraryView] = useState<"grid" | "list">("grid");
  const [activeFolderId, setActiveFolderId] = useState<string | null>(null);
  const [selectedAssetId, setSelectedAssetId] = useState<string | null>(null);
  const [folderModalOpen, setFolderModalOpen] = useState(false);
  const [uploadModalOpen, setUploadModalOpen] = useState(false);
  // A request is raised for a new placeholder asset or for an existing one.
  const [requestTarget, setRequestTarget] = useState<{ kind: "new" } | { kind: "existing"; asset: ManagedAsset } | null>(null);
  const [requestFolder, setRequestFolder] = useState(UNCATEGORIZED_BUCKET_ID);
  const [requestName, setRequestName] = useState("");
  const [requestNote, setRequestNote] = useState("");
  const [requestPhaseIds, setRequestPhaseIds] = useState<string[]>([]);
  const [requestFiles, setRequestFiles] = useState<File[]>([]);
  const [requestAttempted, setRequestAttempted] = useState(false);
  const [editingFolder, setEditingFolder] = useState(false);
  const [moveTarget, setMoveTarget] = useState<{ kind: "asset"; asset: ManagedAsset } | { kind: "folder"; folder: AssetBucket } | null>(null);
  const [moveDestination, setMoveDestination] = useState(UNCATEGORIZED_BUCKET_ID);
  const [showSetup, setShowSetup] = useState(false);
  const [query, setQuery] = useState("");
  const [kindFilter, setKindFilter] = useState<AssetKind | "all" | "pending">("all");
  const [panelVariationId, setPanelVariationId] = useState<string | null>(null);
  const [managedAssetId, setManagedAssetId] = useState<string | null>(null);

  const reload = async () => setData(await fetchAssetWorkspace(projectId));
  useEffect(() => { void reload().catch((event) => setError(formatApiError(event))); }, [projectId]);
  useEffect(() => {
    if (activeFolderId && data && !data.library.buckets.some((bucket) => bucket.id === activeFolderId)) setActiveFolderId(null);
  }, [data, activeFolderId]);
  useEffect(() => { setEditingFolder(false); }, [activeFolderId]);
  useEffect(() => { if (selectedAssetId && data && !data.library.assets.some((asset) => asset.id === selectedAssetId)) setSelectedAssetId(null); }, [data, selectedAssetId]);

  const mutate = async (action: () => Promise<void>): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try { await action(); await reload(); return true; }
    catch (event) { setError(formatApiError(event)); return false; }
    finally { setBusy(false); }
  };

  if (!data) return error ? <ErrorNotice error={error} /> : <p className="k-empty">…</p>;

  const settings = data.settings;
  const buckets = data.library.buckets;
  const selectedAsset = selectedAssetId ? data.library.assets.find((asset) => asset.id === selectedAssetId) ?? null : null;
  const requestByAsset = new Map((data.requests ?? []).flatMap((todo) => todo.requested_asset_id ? [[todo.requested_asset_id, todo] as const] : []));
  const updateSettings = (patch: Partial<typeof settings>) => mutate(async () => { setData(await saveAssetSettings(projectId, { ...settings, ...patch })); });

  if (!settings.enabled && !showSetup) {
    return (
      <div className="am">
        <h1 className="k-display-sm">Assets</h1>
        <p className="k-section-empty am__off">
          The asset library is off for this project.{" "}
          <button type="button" className="k-btn k-btn--sm" onClick={() => setShowSetup(true)}>Turn on the asset library</button>
        </p>
      </div>
    );
  }

  if (!settings.enabled) {
    return (
      <section className="k-section">
        <div className="k-section__header">Turn on the asset library</div>
        <div className="k-section__body" style={{ display: "grid", gap: 12 }}>
          <ErrorNotice error={error} />
          <div className="k-field">
            <span className="k-label">How assets are organised</span>
            <div className="am__presets">
              {presets.map((item) => (
                <button key={item.id} type="button" className={`am__preset${settings.preset === item.id ? " am__preset--active" : ""}`} onClick={() => setData({ ...data, settings: { ...settings, preset: item.id } })}>
                  <strong>{item.title}</strong>
                  <span className="k-faint">{item.detail}</span>
                </button>
              ))}
            </div>
          </div>
          <div className="k-field">
            <span className="k-label">Profiles with asset access</span>
            <div className="k-checks">
              {profiles.length === 0 ? <p className="k-empty">No profiles</p> : profiles.map((profile) => (
                <label key={profile.id} className="k-check">
                  <input type="checkbox" checked={settings.selected_profile_ids.includes(profile.id)} onChange={() => setData({ ...data, settings: { ...settings, selected_profile_ids: settings.selected_profile_ids.includes(profile.id) ? settings.selected_profile_ids.filter((id) => id !== profile.id) : [...settings.selected_profile_ids, profile.id] } })} />
                  {profile.title}
                </label>
              ))}
            </div>
          </div>
          <div className="k-actions">
            <button type="button" className="k-btn k-btn--primary" disabled={busy || settings.selected_profile_ids.length === 0} onClick={() => void updateSettings({ enabled: true })}>Turn on</button>
            <button type="button" className="k-btn k-btn--ghost" onClick={() => setShowSetup(false)}>Cancel</button>
          </div>
        </div>
      </section>
    );
  }

  const trail = folderTrail(buckets, activeFolderId);
  const activeFolder = trail[trail.length - 1] ?? null;
  const currentBucketId = activeFolder?.id ?? UNCATEGORIZED_BUCKET_ID;
  const childFolders = buckets.filter((bucket) => bucket.id !== UNCATEGORIZED_BUCKET_ID && bucket.parent_id === activeFolderId);
  const folderAssets = data.library.assets.filter((asset) => asset.bucket_id === currentBucketId);
  const allOptions = folderOptions(buckets);
  const folderItemCount = (folderId: string) => buckets.filter((bucket) => bucket.parent_id === folderId).length + data.library.assets.filter((asset) => asset.bucket_id === folderId).length;

  const uploadNewAsset = async () => {
    const uploaded = await mutate(async () => {
      setUploadAttempted(true);
      const missing: string[] = [];
      if (!assetFolder) missing.push("folder");
      if (!assetName.trim()) missing.push("name");
      if (assetFiles.length === 0) missing.push("file");
      if (missing.length > 0) throw new InputError(`Missing ${missing.join(", ")}.`);
      const [first, ...rest] = assetFiles;
      const created = await uploadManagedAsset(projectId, { bucket_id: assetFolder, name: assetName.trim(), metadata: emptyMetadata(), upload: { file_name: first!.name, media_type: first!.type, content_base64: await fileToBase64(first!), variation_name: first!.name, used: assetUsed } });
      for (const file of rest) await uploadAssetVariation(projectId, created.id, { file_name: file.name, media_type: file.type, content_base64: await fileToBase64(file), variation_name: file.name, used: assetUsed });
      setAssetName(""); setAssetFiles([]); setUploadAttempted(false); if (assetFileInput.current) assetFileInput.current.value = "";
    });
    if (uploaded) setUploadModalOpen(false);
  };

  const openRequest = (target: NonNullable<typeof requestTarget>) => {
    setError(null);
    setRequestFolder(target.kind === "existing" ? target.asset.bucket_id : currentBucketId);
    setRequestName(target.kind === "existing" ? target.asset.name : "");
    setRequestNote("");
    setRequestPhaseIds([]);
    setRequestFiles([]);
    setRequestAttempted(false);
    setRequestTarget(target);
  };
  const submitRequest = async () => {
    if (!requestTarget) return;
    const done = await mutate(async () => {
      setRequestAttempted(true);
      const request = { note: requestNote.trim(), phase_ids: requestPhaseIds };
      if (requestTarget.kind === "existing") {
        await requestManagedAsset(projectId, requestTarget.asset.id, request);
        return;
      }
      if (!requestFolder || !requestName.trim()) throw new InputError(`Missing ${[!requestFolder ? "folder" : null, !requestName.trim() ? "name" : null].filter(Boolean).join(", ")}.`);
      const [first, ...rest] = requestFiles;
      // Operator uploads resolve an open request, so every attached file lands
      // before the request is raised; a file-less request is one call.
      const created = await uploadManagedAsset(projectId, {
        bucket_id: requestFolder,
        name: requestName.trim(),
        metadata: emptyMetadata(),
        ...(first ? { upload: { file_name: first.name, media_type: first.type, content_base64: await fileToBase64(first), variation_name: first.name, used: false } } : { request }),
      });
      if (!first) return;
      for (const file of rest) await uploadAssetVariation(projectId, created.id, { file_name: file.name, media_type: file.type, content_base64: await fileToBase64(file), variation_name: file.name, used: false });
      await requestManagedAsset(projectId, created.id, request);
    });
    if (done) setRequestTarget(null);
  };

  const createFolder = async () => {
    const created = await mutate(async () => {
      await createAssetCategory(projectId, { title: folderTitle, parent_id: activeFolderId, preset: settings.preset, instruction: folderInstruction, prevent_agent_uploads: folderPreventAgentUploads, metadata: emptyMetadata() });
      setFolderTitle("");
      setFolderInstruction("");
      setFolderPreventAgentUploads(false);
    });
    if (created) setFolderModalOpen(false);
  };

  const deleteAsset = (asset: ManagedAsset) => window.confirm(`Delete "${asset.name}" and all variations?`) && void mutate(() => deleteManagedAssetRequest(projectId, asset.id));
  const deleteFolder = (folder: AssetBucket) => {
    const nested = folderDescendants(buckets, folder.id);
    const subtree = new Set([folder.id, ...nested]);
    const moved = data.library.assets.filter((asset) => subtree.has(asset.bucket_id)).length;
    const parts = [`Delete "${folder.title}"${nested.size ? ` and ${nested.size} subfolder${nested.size === 1 ? "" : "s"}` : ""}?`];
    if (moved) parts.push(`${moved} asset${moved === 1 ? "" : "s"} move to Assets root.`);
    if (!window.confirm(parts.join(" "))) return;
    void mutate(async () => {
      await deleteAssetCategory(projectId, folder.id);
      if (activeFolderId && subtree.has(activeFolderId)) setActiveFolderId(folder.parent_id);
    });
  };
  const openMove = (target: NonNullable<typeof moveTarget>) => {
    setError(null);
    setMoveDestination(target.kind === "asset" ? target.asset.bucket_id : target.folder.parent_id ?? UNCATEGORIZED_BUCKET_ID);
    setMoveTarget(target);
  };
  const submitMove = async () => {
    if (!moveTarget) return;
    const moved = await mutate(async () => {
      if (moveTarget.kind === "asset") await moveManagedAssetRequest(projectId, moveTarget.asset.id, moveDestination);
      else await moveAssetCategory(projectId, moveTarget.folder.id, moveDestination === UNCATEGORIZED_BUCKET_ID ? null : moveDestination);
    });
    if (moved) setMoveTarget(null);
  };
  const openUpload = () => { setError(null); setAssetFolder(currentBucketId); setUploadModalOpen(true); };
  const moveOptions = moveTarget?.kind === "folder" ? folderOptions(buckets, new Set([moveTarget.folder.id, ...folderDescendants(buckets, moveTarget.folder.id)])) : allOptions;

  const folderTile = (folder: AssetBucket) => (
    <div key={folder.id} className="am__folder">
      <button type="button" className="am__folder-open" onClick={() => setActiveFolderId(folder.id)} aria-label={`Open ${folder.title}`}>
        <FolderIcon color={folder.color} />
        <span className="k-truncate">{folder.title}</span>
        <span className="k-faint k-num">{folderItemCount(folder.id)}</span>
      </button>
      <button type="button" className="k-btn k-btn--ghost k-btn--sm am__folder-move" disabled={busy} title="Move folder" aria-label={`Move ${folder.title}`} onClick={() => openMove({ kind: "folder", folder })}>Move</button>
    </div>
  );

  const filtering = query.trim() !== "" || kindFilter !== "all";
  const needle = query.trim().toLowerCase();
  const allAssets = data.library.assets;
  const matchesQuery = (asset: ManagedAsset) => !needle
    || asset.name.toLowerCase().includes(needle)
    || asset.metadata.tags.some((tag) => tag.toLowerCase().includes(needle))
    || asset.metadata.description.toLowerCase().includes(needle)
    || (buckets.find((bucket) => bucket.id === asset.bucket_id)?.title.toLowerCase().includes(needle) ?? false);
  const matchesKind = (asset: ManagedAsset) => kindFilter === "all"
    || (kindFilter === "pending" ? pendingVariation(asset) !== null : assetKind(asset) === kindFilter);
  // The top level lists every asset after the folders, so "All" means all; a folder narrows to its own.
  const shownAssets = filtering ? allAssets.filter((asset) => matchesQuery(asset) && matchesKind(asset)) : activeFolderId ? folderAssets : allAssets;
  const kindCounts = new Map<AssetKind, number>();
  for (const asset of allAssets) kindCounts.set(assetKind(asset), (kindCounts.get(assetKind(asset)) ?? 0) + 1);
  const pendingAssets = allAssets.filter((asset) => pendingVariation(asset) !== null).length;
  const pendingVariations = allAssets.reduce((total, asset) => total + asset.variations.filter((variation) => variation.approval === "pending").length, 0);
  const requestedCount = allAssets.filter((asset) => requestByAsset.has(asset.id)).length;
  const summary = [
    `${allAssets.length} asset${allAssets.length === 1 ? "" : "s"}.`,
    pendingVariations > 0 ? `${pendingVariations} variation${pendingVariations === 1 ? " waits" : "s wait"} for approval${requestedCount > 0 ? "," : "."}` : "",
    requestedCount > 0 ? `${requestedCount} asset${requestedCount === 1 ? " is" : "s are"} requested.` : "",
  ].filter(Boolean).join(" ");

  const panelVariation = selectedAsset
    ? selectedAsset.variations.find((variation) => variation.id === panelVariationId) ?? pendingVariation(selectedAsset)?.variation ?? primaryVariation(selectedAsset)
    : undefined;
  const panelNumber = selectedAsset && panelVariation ? selectedAsset.variations.indexOf(panelVariation) + 1 : 0;
  const managedAsset = managedAssetId ? allAssets.find((asset) => asset.id === managedAssetId) ?? null : null;

  const selectAsset = (asset: ManagedAsset) => {
    setSelectedAssetId(asset.id);
    setPanelVariationId(null);
  };
  const approve = (asset: ManagedAsset, variation: AssetVariation, number: number) => void mutate(async () => {
    await setAssetVariationApproval(projectId, asset.id, variation.id, "approved");
    toast(`Approved variation ${number}`);
  });
  const requestChanges = (asset: ManagedAsset, variation: AssetVariation | undefined) => {
    if (variation?.approval === "pending") void mutate(() => setAssetVariationApproval(projectId, asset.id, variation.id, "refused"));
    openRequest({ kind: "existing", asset });
  };

  const tileMeta = (asset: ManagedAsset): { text: string; tone: "amber" | "plain" } => {
    const pending = pendingVariation(asset);
    if (pending) return { text: `Variation ${pending.number} needs approval`, tone: "amber" };
    const request = requestByAsset.get(asset.id);
    if (!primaryVariation(asset)) return { text: request ? "Requested" : "No files yet", tone: "plain" };
    const kind = KIND_FILTERS.find((item) => item.id === assetKind(asset))?.one ?? "File";
    const count = asset.variations.length;
    return { text: `${kind}, ${count} variation${count === 1 ? "" : "s"}${request ? ", requested" : ""}`, tone: "plain" };
  };

  return (
    <div className="am">
      <div className="k-pagehead">
        <div className="k-pagehead__text">
          <h1 className="k-display-sm">Assets</h1>
          <p className="am__summary">{summary}</p>
        </div>
        <div className="am__search">
          <SearchIcon className="am__search-icon" />
          <input className="k-input" type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search by name, folder or tag" aria-label="Search assets" />
        </div>
      </div>

      <div className="am__bar">
        <div className="k-filters" role="group" aria-label="Filter assets">
          <button type="button" className="k-filter" aria-pressed={kindFilter === "all"} onClick={() => setKindFilter("all")}>All <span className="k-filter__count">{allAssets.length}</span></button>
          {KIND_FILTERS.filter((item) => (kindCounts.get(item.id) ?? 0) > 0).map((item) => (
            <button key={item.id} type="button" className="k-filter" aria-pressed={kindFilter === item.id} onClick={() => setKindFilter(item.id)}>{item.label} <span className="k-filter__count">{kindCounts.get(item.id)}</span></button>
          ))}
          {(kindCounts.get("requested") ?? 0) > 0 ? (
            <button type="button" className="k-filter" aria-pressed={kindFilter === "requested"} onClick={() => setKindFilter("requested")}>Not made yet <span className="k-filter__count">{kindCounts.get("requested")}</span></button>
          ) : null}
          {pendingAssets > 0 ? (
            <button type="button" className="k-filter" aria-pressed={kindFilter === "pending"} onClick={() => setKindFilter("pending")}><StatusGlyph kind="approval" size={12} />Needs approval <span className="k-filter__count">{pendingAssets}</span></button>
          ) : null}
        </div>
        <div className="k-actions">
          <button type="button" className="k-btn" onClick={openUpload}><PlusIcon />Upload</button>
          <button type="button" className="k-btn" onClick={() => openRequest({ kind: "new" })}>Request an asset</button>
          <button type="button" className="k-btn k-btn--ghost" onClick={() => { setError(null); setFolderModalOpen(true); }}>New folder</button>
        </div>
      </div>

      <ErrorNotice error={error} />

      {!filtering ? (
        <div className="am__folderbar">
          <nav className="am__crumbs" aria-label="Folder path">
            {activeFolderId ? <button type="button" className="am__crumb" onClick={() => setActiveFolderId(null)}>All folders</button> : <span className="am__crumb am__crumb--current">All folders</span>}
            {trail.map((folder, index) => (
              <span key={folder.id} className="am__crumb-seg">
                <ChevronRightIcon className="am__crumb-sep" size={12} />
                {index === trail.length - 1
                  ? <span className="am__crumb am__crumb--current" aria-current="location">{folder.title}</span>
                  : <button type="button" className="am__crumb" onClick={() => setActiveFolderId(folder.id)}>{folder.title}</button>}
              </span>
            ))}
          </nav>
          {activeFolder ? (
            <div className="am__folder-tools">
              <span className="k-faint k-truncate">{activeFolder.instruction}</span>
              <label className="k-check k-faint" title="Prevent agents from uploading here">
                <input type="checkbox" checked={activeFolder.prevent_agent_uploads} disabled={busy} onChange={(event) => void mutate(async () => { await updateAssetCategorySettings(projectId, activeFolder.id, { prevent_agent_uploads: event.target.checked }); })} />
                No agent uploads
              </label>
              <label className="am__color-picker">
                <span className="am__color-swatch" style={{ backgroundColor: folderColorValue(activeFolder.color) }} aria-hidden="true" />
                <span className="k-faint">Colour</span>
                <select className="k-select" aria-label="Folder colour" value={activeFolder.color} disabled={busy} onChange={(event) => void mutate(() => updateAssetCategorySettings(projectId, activeFolder.id, { color: event.target.value as AssetBucketColor }))}>
                  {folderColors.map((color) => <option key={color.id} value={color.id}>{color.label}</option>)}
                </select>
              </label>
              <button type="button" className="k-btn k-btn--ghost k-btn--sm" aria-pressed={editingFolder} onClick={() => setEditingFolder((v) => !v)}>Details</button>
              <button type="button" className="k-btn k-btn--ghost k-btn--sm" disabled={busy} onClick={() => openMove({ kind: "folder", folder: activeFolder })}>Move</button>
              <button type="button" className="k-btn k-btn--ghost k-btn--sm k-btn--danger" disabled={busy} onClick={() => deleteFolder(activeFolder)}>Delete folder</button>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="am__body">
        <div className="am__main">
          {editingFolder && activeFolder && !filtering ? <MetadataEditor title="folder" value={activeFolder.metadata} busy={busy} onSave={(metadata) => mutate(() => updateAssetCategoryMetadata(projectId, activeFolder.id, metadata))} /> : null}
          {!filtering && childFolders.length > 0 ? <div className="am__folders">{childFolders.map(folderTile)}</div> : null}
          {shownAssets.length === 0 ? (
            <p className="k-section-empty">{filtering ? "No assets match." : childFolders.length > 0 ? "" : "This folder is empty. Upload a file or request an asset."}</p>
          ) : (
            <ul className="am__grid">
              {shownAssets.map((asset) => {
                const variation = primaryVariation(asset);
                const pending = pendingVariation(asset);
                const meta = tileMeta(asset);
                const selected = asset.id === selectedAssetId;
                return (
                  <li key={asset.id}>
                    <button type="button" className={`am__tile-btn${selected ? " am__tile-btn--selected" : ""}`} aria-pressed={selected} onClick={() => selectAsset(asset)}>
                      <span className={`am__thumb${variation ? "" : " am__thumb--missing"}`}>
                        {variation ? <AssetPreview projectId={projectId} asset={asset} variation={pending?.variation ?? variation} interactive={false} /> : <span>Not made yet</span>}
                        {pending ? <span className="am__thumb-flag"><StatusGlyph kind="approval" size={12} label="Needs approval" /></span> : null}
                      </span>
                      <span className="am__tile-name">{asset.name}</span>
                      <span className={`am__tile-meta${meta.tone === "amber" ? " am__tile-meta--amber" : ""}`}>{meta.text}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {selectedAsset ? (
          <aside className="am__panel" aria-label={selectedAsset.name}>
            <div className="am__panel-head">
              <h2 className="k-title k-truncate">{selectedAsset.name}</h2>
              {panelVariation ? <span className="k-small">{formatBytes(panelVariation.size_bytes)} {fileFormat(panelVariation)}</span> : null}
              <button type="button" className="k-dialog__close" aria-label="Close" onClick={() => setSelectedAssetId(null)}><XIcon /></button>
            </div>
            <div className="am__panel-preview">
              {panelVariation ? <AssetPreview projectId={projectId} asset={selectedAsset} variation={panelVariation} large /> : <span className="k-small">Not made yet</span>}
            </div>
            {selectedAsset.variations.length > 1 ? (
              <div className="am__variations">
                <span className="am__panel-label">Variations</span>
                <div className="am__variation-row">
                  {selectedAsset.variations.map((variation, index) => (
                    <button
                      key={variation.id}
                      type="button"
                      className={`am__variation-btn${variation.id === panelVariation?.id ? " am__variation-btn--selected" : ""}`}
                      aria-label={`Variation ${index + 1}${variation.approval === "pending" ? ", needs approval" : ""}`}
                      aria-pressed={variation.id === panelVariation?.id}
                      onClick={() => setPanelVariationId(variation.id)}
                    >
                      <AssetPreview projectId={projectId} asset={selectedAsset} variation={variation} interactive={false} />
                      {variation.approval === "pending" ? <span className="am__thumb-flag"><StatusGlyph kind="approval" size={10} /></span> : null}
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
            <dl className="k-kv am__facts">
              <dt>Folder</dt><dd>{selectedAsset.bucket_id === UNCATEGORIZED_BUCKET_ID ? "No folder" : folderTrail(buckets, selectedAsset.bucket_id).map((folder) => folder.title).join(" / ")}</dd>
              {panelVariation ? <><dt>Made by</dt><dd>{madeBy(panelVariation, profiles)}</dd></> : null}
              {panelVariation ? <><dt>Status</dt><dd>{panelVariation.approval === "pending" ? "Needs approval" : panelVariation.approval === "refused" ? "Changes requested" : panelVariation.used ? "Approved, in use" : "Approved"}</dd></> : null}
              {selectedAsset.metadata.tags.length ? <><dt>Tags</dt><dd>{selectedAsset.metadata.tags.join(", ")}</dd></> : null}
              {selectedAsset.metadata.description ? <><dt>About</dt><dd>{selectedAsset.metadata.description}</dd></> : null}
              {requestByAsset.get(selectedAsset.id)?.description ? <><dt>Request</dt><dd>{requestByAsset.get(selectedAsset.id)!.description}</dd></> : null}
            </dl>
            <div className="am__panel-actions">
              {panelVariation?.approval === "pending" ? (
                <button type="button" className="k-btn k-btn--primary k-btn--lg" disabled={busy} onClick={() => approve(selectedAsset, panelVariation, panelNumber)}>Approve variation {panelNumber}</button>
              ) : null}
              <button type="button" className="k-btn k-btn--lg" disabled={busy} onClick={() => requestChanges(selectedAsset, panelVariation)}>{panelVariation ? "Request changes" : "Add to the request"}</button>
            </div>
            <div className="am__panel-more">
              <button type="button" className="k-link" onClick={() => setManagedAssetId(selectedAsset.id)}>Manage files</button>
              <button type="button" className="k-link" disabled={busy} onClick={() => openMove({ kind: "asset", asset: selectedAsset })}>Move</button>
              <button type="button" className="k-link am__danger-link" disabled={busy} onClick={() => deleteAsset(selectedAsset)}>Delete</button>
            </div>
          </aside>
        ) : null}
      </div>

      {folderModalOpen ? (
        <FormDialog title="New folder" onClose={() => setFolderModalOpen(false)}>
          <span className="k-faint">In {["Assets", ...trail.map((folder) => folder.title)].join(" › ")}</span>
          <div className="k-field"><label className="k-label">Name</label><input className="k-input" value={folderTitle} onChange={(event) => setFolderTitle(event.target.value)} placeholder="Characters" autoFocus /></div>
          <div className="k-field"><label className="k-label">Placement instruction</label><textarea className="k-textarea" style={{ minHeight: 64 }} value={folderInstruction} onChange={(event) => setFolderInstruction(event.target.value)} /></div>
          <label className="k-check"><input type="checkbox" checked={folderPreventAgentUploads} onChange={(event) => setFolderPreventAgentUploads(event.target.checked)} />No agent uploads</label>
          <ErrorNotice error={error} />
          <div className="k-actions" style={{ justifyContent: "flex-end" }}>
            <button type="button" className="k-btn" onClick={() => setFolderModalOpen(false)}>Cancel</button>
            <button type="button" className="k-btn k-btn--primary" disabled={busy || !folderTitle.trim()} onClick={() => void createFolder()}>Create</button>
          </div>
        </FormDialog>
      ) : null}

      {uploadModalOpen ? (
        <FormDialog title="Upload asset" onClose={() => setUploadModalOpen(false)}>
          <div className="k-field-grid">
            <div className="k-field">
              <label className="k-label">Folder</label>
              <FolderSelect value={assetFolder} options={allOptions} includeRoot invalid={uploadAttempted && !assetFolder} onChange={setAssetFolder} />
            </div>
            <div className="k-field">
              <label className="k-label">Name</label>
              <input className="k-input" style={uploadAttempted && !assetName.trim() ? { borderColor: "var(--danger)" } : undefined} value={assetName} onChange={(event) => setAssetName(event.target.value)} placeholder="Checkout hero" autoFocus />
            </div>
          </div>
          <div className="k-field">
            <label className="k-label">Files</label>
            <input ref={assetFileInput} className="k-input" style={uploadAttempted && assetFiles.length === 0 ? { borderColor: "var(--danger)" } : undefined} type="file" multiple onChange={(event) => setAssetFiles(Array.from(event.target.files ?? []))} />
            <span className="k-faint">Files become variations</span>
          </div>
          <label className="k-check"><input type="checkbox" checked={assetUsed} onChange={(event) => setAssetUsed(event.target.checked)} />Mark as used</label>
          <ErrorNotice error={error} />
          <div className="k-actions" style={{ justifyContent: "flex-end" }}>
            <button type="button" className="k-btn" onClick={() => setUploadModalOpen(false)}>Cancel</button>
            <button type="button" className="k-btn k-btn--primary" disabled={busy} onClick={() => void uploadNewAsset()}>Upload</button>
          </div>
        </FormDialog>
      ) : null}

      {requestTarget ? (
        <FormDialog title={requestTarget.kind === "existing" ? `Request "${requestTarget.asset.name}"` : "Request asset"} onClose={() => setRequestTarget(null)}>
          {requestTarget.kind === "new" ? (
            <div className="k-field-grid">
              <div className="k-field">
                <label className="k-label">Folder</label>
                <FolderSelect value={requestFolder} options={allOptions} includeRoot invalid={requestAttempted && !requestFolder} onChange={setRequestFolder} />
              </div>
              <div className="k-field">
                <label className="k-label">Name</label>
                <input className="k-input" style={requestAttempted && !requestName.trim() ? { borderColor: "var(--danger)" } : undefined} value={requestName} onChange={(event) => setRequestName(event.target.value)} placeholder="Checkout hero" autoFocus />
              </div>
            </div>
          ) : null}
          <div className="k-field">
            <label className="k-label">Note</label>
            <textarea className="k-textarea" style={{ minHeight: 64 }} value={requestNote} onChange={(event) => setRequestNote(event.target.value)} placeholder="What is needed" autoFocus={requestTarget.kind === "existing"} />
          </div>
          <ContextPickerField label="Phases" addLabel="Add phase" searchLabel="Search phases" options={phases.map((phase) => ({ id: phase.id, title: phase.title }))} selected={requestPhaseIds} onChange={setRequestPhaseIds} />
          {requestTarget.kind === "new" ? (
            <div className="k-field">
              <label className="k-label">Files</label>
              <input className="k-input" type="file" multiple onChange={(event) => setRequestFiles(Array.from(event.target.files ?? []))} />
              <span className="k-faint">Optional. Attached files stay requested until resolved.</span>
            </div>
          ) : null}
          <ErrorNotice error={error} />
          <div className="k-actions" style={{ justifyContent: "flex-end" }}>
            <button type="button" className="k-btn" onClick={() => setRequestTarget(null)}>Cancel</button>
            <button type="button" className="k-btn k-btn--primary" disabled={busy || (requestTarget.kind === "new" && !requestName.trim())} onClick={() => void submitRequest()}>Request</button>
          </div>
        </FormDialog>
      ) : null}

      {moveTarget ? (
        <FormDialog title={moveTarget.kind === "asset" ? `Move "${moveTarget.asset.name}"` : `Move "${moveTarget.folder.title}"`} onClose={() => setMoveTarget(null)}>
          <div className="k-field">
            <label className="k-label">Destination</label>
            <FolderSelect value={moveDestination} options={moveOptions} includeRoot onChange={setMoveDestination} autoFocus />
          </div>
          <ErrorNotice error={error} />
          <div className="k-actions" style={{ justifyContent: "flex-end" }}>
            <button type="button" className="k-btn" onClick={() => setMoveTarget(null)}>Cancel</button>
            <button type="button" className="k-btn k-btn--primary" disabled={busy} onClick={() => void submitMove()}>Move</button>
          </div>
        </FormDialog>
      ) : null}

      {managedAsset ? (
        <AssetDetailDialog
          projectId={projectId}
          asset={managedAsset}
          request={requestByAsset.get(managedAsset.id) ?? null}
          phases={phases}
          busy={busy}
          onClose={() => setManagedAssetId(null)}
          onRequest={() => openRequest({ kind: "existing", asset: managedAsset })}
          onResolveRequest={() => void mutate(async () => { await resolveAssetRequest(projectId, managedAsset.id); })}
          onUpload={(assetId, file, name, used) => mutate(async () => { await uploadAssetVariation(projectId, assetId, { file_name: file.name, media_type: file.type, content_base64: await fileToBase64(file), variation_name: name || file.name, used }); })}
          onSetUsed={(variationId, used) => void mutate(() => setAssetVariationUsage(projectId, managedAsset.id, variationId, used))}
          onDeleteVariation={(variation) => { if (window.confirm(`Delete variation "${variation.name}"?`)) void mutate(() => deleteAssetVariationRequest(projectId, managedAsset.id, variation.id)); }}
          onDeleteAsset={() => { if (window.confirm(`Delete "${managedAsset.name}" and all variations?`)) void mutate(() => deleteManagedAssetRequest(projectId, managedAsset.id)); }}
        />
      ) : null}
    </div>
  );
}

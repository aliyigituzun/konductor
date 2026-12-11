import React, { useEffect, useMemo, useRef, useState } from "react";
import { useAuth } from "../AuthContext.js";
import {
  connectMyGitHub,
  disconnectMyGitHub,
  formatApiError,
  removeMyAvatar,
  updateMyProfile,
  uploadMyAvatar,
} from "../lib/registry.js";
import { userHasAccountPermission } from "@konductor/schema";
import type { AuthUser, AuthUserProfile } from "../lib/types.js";
import { ModalBackdrop } from "./ModalBackdrop.js";
import { connectGitHubApp, fetchGitHubLinkMode } from "../lib/github.js";
import { UserAvatar } from "./UserAvatar.js";
import "./ProfileDialog.css";
import { XIcon } from "./icons.js";
import { ErrorNotice } from "./ErrorNotice.js";

const AVATAR_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];
const AVATAR_MAX_BYTES = 2 * 1024 * 1024;

type ProfileForm = { display_name: string } & Record<keyof AuthUserProfile, string>;

function formFromUser(user: AuthUser): ProfileForm {
  const p = user.profile;
  return {
    display_name: user.display_name,
    full_name: p.full_name ?? "",
    username: p.username ?? "",
    pronouns: p.pronouns ?? "",
    job_title: p.job_title ?? "",
    bio: p.bio ?? "",
    location: p.location ?? "",
    timezone: p.timezone ?? "",
  };
}

function timeZones(): string[] {
  const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
  try { return intl.supportedValuesOf?.("timeZone") ?? []; } catch { return []; }
}

export function ProfileDialog({ onClose }: { onClose: () => void }) {
  const { status, refresh, signOut } = useAuth();
  const user = status?.principal?.user ?? null;
  const [form, setForm] = useState<ProfileForm | null>(() => user ? formFromUser(user) : null);
  const [githubToken, setGithubToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(() => {
    const result = new URLSearchParams(window.location.search).get("github");
    return result === "expired" ? "That GitHub sign-in link expired. Try again." : result === "failed" ? "GitHub did not finish connecting. Try again." : null;
  });
  const [notice, setNotice] = useState<string | null>(() => {
    const result = new URLSearchParams(window.location.search).get("github");
    return result === "connected" ? "GitHub connected." : null;
  });
  const fileInput = useRef<HTMLInputElement>(null);
  const zones = useMemo(timeZones, []);
  // "app": link through this instance's GitHub App; "token": a personal access token (local instances).
  const [githubMode, setGithubMode] = useState<"app" | "token" | null>(null);
  useEffect(() => {
    void fetchGitHubLinkMode().then(setGithubMode).catch(() => setGithubMode("token"));
  }, []);

  if (!user || !form) return null;

  const canName = userHasAccountPermission(user, "account.name.edit");
  const canDetails = userHasAccountPermission(user, "account.details.edit");
  const canPicture = userHasAccountPermission(user, "account.avatar.edit");
  const dirty = JSON.stringify(form) !== JSON.stringify(formFromUser(user));

  async function run(work: () => Promise<unknown>, success: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await work();
      await refresh();
      setNotice(success);
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setBusy(false);
    }
  }

  function set<K extends keyof ProfileForm>(key: K, value: string) {
    setForm((current) => current ? { ...current, [key]: value } : current);
  }

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (!form) return;
    const { display_name, ...profile } = form;
    await run(async () => {
      const { user: saved } = await updateMyProfile({ display_name, profile });
      setForm(formFromUser(saved));
    }, "Profile saved.");
  }

  async function pickAvatar(file: File | undefined) {
    if (fileInput.current) fileInput.current.value = "";
    if (!file) return;
    if (!AVATAR_TYPES.includes(file.type)) { setError("Use a PNG, JPEG, WebP, or GIF image."); return; }
    if (file.size > AVATAR_MAX_BYTES) { setError("Profile pictures must be 2 MB or smaller."); return; }
    await run(() => uploadMyAvatar(file), "Picture updated.");
  }

  async function connectGithub() {
    await run(async () => {
      await connectMyGitHub(githubToken);
      setGithubToken("");
    }, "GitHub connected.");
  }

  async function disconnectGithub() {
    if (!window.confirm("Disconnect GitHub? The stored token will be removed.")) return;
    await run(() => disconnectMyGitHub(), "GitHub disconnected.");
  }

  return (
    <ModalBackdrop onClose={onClose} locked={busy}>
      <form className="k-dialog prf" role="dialog" aria-modal="true" aria-label="Your profile" onSubmit={(event) => { void save(event); }}>
        <div className="k-dialog__header">
          <span>Your profile</span>
          <span className="k-spacer" />
          <button type="button" className="k-dialog__close" aria-label="Close" disabled={busy} onClick={onClose}><XIcon /></button>
        </div>
        <div className="k-dialog__body prf__body">
          <section className="prf__identity">
            <UserAvatar user={user} size={72} />
            <div className="prf__identity-text">
              <strong>{user.display_name}</strong>
              <small>{user.email}{user.profile.username ? ` · @${user.profile.username}` : ""}</small>
              {canPicture ? <div className="k-actions">
                <input ref={fileInput} type="file" accept={AVATAR_TYPES.join(",")} hidden onChange={(event) => void pickAvatar(event.target.files?.[0])} />
                <button type="button" className="k-btn k-btn--sm" disabled={busy} onClick={() => fileInput.current?.click()}>
                  {user.avatar ? "Change picture" : "Upload picture"}
                </button>
                {user.avatar ? (
                  <button type="button" className="k-btn k-btn--sm k-btn--ghost" disabled={busy} onClick={() => void run(() => removeMyAvatar(), "Picture removed.")}>Remove</button>
                ) : null}
              </div> : null}
            </div>
          </section>

          <section className="prf__section">
            <h3>Name</h3>
            <div className="k-field-grid">
              <label className="k-field"><span className="k-label">Display name</span><input className="k-input" required maxLength={80} disabled={!canName} value={form.display_name} onChange={(event) => set("display_name", event.target.value)} /></label>
              <label className="k-field"><span className="k-label">Full name</span><input className="k-input" maxLength={120} disabled={!canName} value={form.full_name} onChange={(event) => set("full_name", event.target.value)} /></label>
              <label className="k-field"><span className="k-label">Username</span><input className="k-input" maxLength={39} disabled={!canName} value={form.username} placeholder="e.g. ada" onChange={(event) => set("username", event.target.value.toLowerCase())} /></label>
              <label className="k-field"><span className="k-label">Pronouns</span><input className="k-input" maxLength={40} disabled={!canDetails} value={form.pronouns} onChange={(event) => set("pronouns", event.target.value)} /></label>
            </div>
          </section>

          <section className="prf__section">
            <h3>About</h3>
            <div className="k-field-grid">
              <label className="k-field"><span className="k-label">Title</span><input className="k-input" maxLength={80} disabled={!canDetails} value={form.job_title} onChange={(event) => set("job_title", event.target.value)} /></label>
              <label className="k-field"><span className="k-label">Location</span><input className="k-input" maxLength={80} disabled={!canDetails} value={form.location} onChange={(event) => set("location", event.target.value)} /></label>
              <label className="k-field">
                <span className="k-label">Time zone</span>
                <input className="k-input" list="prf-zones" disabled={!canDetails} value={form.timezone} placeholder={Intl.DateTimeFormat().resolvedOptions().timeZone} onChange={(event) => set("timezone", event.target.value)} />
                <datalist id="prf-zones">{zones.map((zone) => <option key={zone} value={zone} />)}</datalist>
              </label>
            </div>
            <label className="k-field"><span className="k-label">Bio</span><textarea className="k-textarea" maxLength={500} disabled={!canDetails} value={form.bio} onChange={(event) => set("bio", event.target.value)} /></label>
          </section>

          <section className="prf__section">
            <h3>GitHub</h3>
            {user.github ? (
              <div className="prf__github">
                {user.github.avatar_url ? <img src={user.github.avatar_url} alt="" width={24} height={24} className="prf__github-avatar" /> : null}
                <span>
                  {user.github.html_url
                    ? <a href={user.github.html_url} target="_blank" rel="noreferrer">@{user.github.login}</a>
                    : <strong>@{user.github.login}</strong>}
                  {user.github.name ? <small> {user.github.name}</small> : null}
                </span>
                <span className="k-spacer" />
                <button type="button" className="k-btn k-btn--sm k-btn--danger" disabled={busy} onClick={() => void disconnectGithub()}>Disconnect</button>
              </div>
            ) : githubMode === "app" ? (
              <div className="prf__github-connect">
                <button type="button" className="k-btn" disabled={busy} onClick={() => void run(async () => {
                  const { url } = await connectGitHubApp();
                  window.location.assign(url);
                }, "Opening GitHub…")}>Connect GitHub</button>
              </div>
            ) : githubMode === null ? null : (
              <div className="prf__github-connect">
                <label className="k-field"><span className="k-label">Personal access token</span><input className="k-input" type="password" autoComplete="off" value={githubToken} placeholder="github_pat_…" onChange={(event) => setGithubToken(event.target.value)} /></label>
                <button type="button" className="k-btn" disabled={busy || !githubToken.trim()} onClick={() => void connectGithub()}>Connect</button>
              </div>
            )}
          </section>

          <ErrorNotice error={error} />
          {notice && !error ? <p className="k-note">{notice}</p> : null}
          <div className="k-actions">
            <button type="submit" className="k-btn k-btn--primary" disabled={busy || !dirty || !form.display_name.trim()}>Save profile</button>
            <span className="k-spacer" />
            <button type="button" className="k-btn k-btn--ghost" disabled={busy} onClick={() => { void signOut().then(onClose); }}>Sign out</button>
          </div>
        </div>
      </form>
    </ModalBackdrop>
  );
}

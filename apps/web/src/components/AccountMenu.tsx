import { useContext, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { AppContext } from "../AppContext.js";
import { useAuth } from "../AuthContext.js";
import { fetchRegistry } from "../lib/registry.js";
import { ConfigurationDialog } from "./ConfigurationDialog.js";
import { ProfileDialog } from "./ProfileDialog.js";
import { UserAvatar } from "./UserAvatar.js";
import { CheckIcon, GearIcon, PlusIcon, SignOutIcon } from "./icons.js";
import "./AccountMenu.css";

function initials(name: string): string {
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0]?.toUpperCase()).join("") || "P";
}

/**
 * The top-right corner: who is signed in, which project profile is open, Settings and
 * Log out. The full profile form opens from Settings, never straight from the avatar.
 * Without sign-in there is no account, so the menu keeps only the project profiles.
 */
export function AccountMenu() {
  const { profiles, activeProfile, selectProfile, createProfile, setProfileProjects } = useContext(AppContext);
  const { status, signOut } = useAuth();
  const user = status?.principal?.user ?? null;
  const navigate = useNavigate();
  const location = useLocation();
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  // Connect GitHub returns here with ?github=<result>; reopen the profile to show it.
  const [settingsOpen, setSettingsOpen] = useState(() => new URLSearchParams(window.location.search).has("github"));
  const [configurationOpen, setConfigurationOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    // Counts and the configuration scope need the project list on every page, not only the portfolio.
    void fetchRegistry().then((registry) => setProfileProjects("personal", registry.projects.map((project) => project.id))).catch(() => {});
    root.current?.querySelector<HTMLElement>(".acct__item")?.focus();
    const outside = (event: MouseEvent) => { if (!root.current?.contains(event.target as Node)) close(false); };
    const keys = (event: KeyboardEvent) => {
      if (event.key === "Escape") { close(true); return; }
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      const items = [...(root.current?.querySelectorAll<HTMLElement>(".acct__item") ?? [])];
      if (items.length === 0 || document.activeElement?.tagName === "INPUT") return;
      event.preventDefault();
      const at = items.indexOf(document.activeElement as HTMLElement);
      items[(at + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
    };
    document.addEventListener("mousedown", outside);
    document.addEventListener("keydown", keys);
    return () => {
      document.removeEventListener("mousedown", outside);
      document.removeEventListener("keydown", keys);
    };
  }, [open, setProfileProjects]);

  function close(refocus: boolean) {
    setOpen(false);
    setCreating(false);
    setName("");
    if (refocus) trigger.current?.focus();
  }

  function choose(work: () => void) {
    close(false);
    work();
  }

  function openProfile(id: string) {
    choose(() => {
      selectProfile(id);
      // A project belongs to one profile's list, so switching leaves the open project.
      if (location.pathname !== "/") navigate("/");
    });
  }

  function create() {
    const next = name.trim();
    if (!next) return;
    choose(() => {
      createProfile(next);
      if (location.pathname !== "/") navigate("/");
    });
  }

  return (
    <div className="acct" ref={root}>
      <button
        ref={trigger}
        type="button"
        className="acct__trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={user ? `Account: ${user.display_name}` : `Profile: ${activeProfile.name}`}
        onClick={() => (open ? close(false) : setOpen(true))}
      >
        {user ? <UserAvatar user={user} size={32} /> : <span className="acct__mark acct__mark--lg" style={{ background: activeProfile.color }}>{initials(activeProfile.name)}</span>}
      </button>
      {open ? (
        <div className="acct__menu" role="menu">
          {user ? (
            <div className="acct__who">
              <strong className="k-truncate">{user.display_name}</strong>
              <span className="k-truncate">{user.email}</span>
            </div>
          ) : null}
          <div role="group" aria-label="Profiles" className="acct__group">
            {profiles.map((profile) => (
              <button key={profile.id} type="button" role="menuitemradio" aria-checked={profile.id === activeProfile.id} className="acct__item" onClick={() => openProfile(profile.id)}>
                <span className="acct__mark" style={{ background: profile.color }}>{initials(profile.name)}</span>
                <span className="k-truncate acct__label">{profile.name}</span>
                {profile.id === activeProfile.id ? <CheckIcon /> : null}
              </button>
            ))}
            {creating ? (
              <form className="acct__new" onSubmit={(event) => { event.preventDefault(); create(); }}>
                <input autoFocus className="k-input" aria-label="Profile name" placeholder="Profile name" value={name} onChange={(event) => setName(event.target.value)} />
                <button type="submit" className="k-btn k-btn--primary" disabled={!name.trim()}>Add</button>
              </form>
            ) : (
              <button type="button" role="menuitem" className="acct__item" onClick={() => setCreating(true)}>
                <span className="acct__icon"><PlusIcon /></span><span className="acct__label">New profile</span>
              </button>
            )}
          </div>
          <div className="acct__group">
            {user ? (
              <button type="button" role="menuitem" className="acct__item" onClick={() => choose(() => setSettingsOpen(true))}>
                <span className="acct__icon"><GearIcon /></span><span className="acct__label">Settings</span>
              </button>
            ) : null}
            <button type="button" role="menuitem" className="acct__item" onClick={() => choose(() => setConfigurationOpen(true))}>
              <span className="acct__icon">{user ? null : <GearIcon />}</span><span className="acct__label k-truncate">Configure {activeProfile.name}</span>
            </button>
          </div>
          {user ? (
            <div className="acct__group">
              <button type="button" role="menuitem" className="acct__item" onClick={() => choose(() => void signOut())}>
                <span className="acct__icon"><SignOutIcon /></span><span className="acct__label">Log out</span>
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
      {settingsOpen ? <ProfileDialog onClose={() => setSettingsOpen(false)} /> : null}
      <ConfigurationDialog
        open={configurationOpen}
        scope={{ type: "project_space", id: activeProfile.id, label: activeProfile.name, projectIds: activeProfile.projectIds }}
        onClose={() => setConfigurationOpen(false)}
      />
    </div>
  );
}

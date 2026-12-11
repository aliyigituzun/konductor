import type { SkillInstallResult, SkillLink } from "../../lib/registry.js";
import type { SkillProfile } from "../../lib/types.js";
import { FormGroup } from "./ConfigLayout.js";

interface SkillProfilesPanelProps {
  skillProfiles: SkillProfile[];
  query: string;
  onQueryChange: (query: string) => void;
  link: SkillLink | null;
  linkMessage: string | null;
  installingPackage: string | null;
  installResult: SkillInstallResult | null;
  onAdd: (link: SkillLink) => void;
  onInstall: (link: SkillLink) => void;
  onDelete: (id: string) => void;
  busy: boolean;
}

/** npm packages this project's agents are expected to have available. */
export function SkillProfilesPanel({
  skillProfiles,
  query,
  onQueryChange,
  link,
  linkMessage,
  installingPackage,
  installResult,
  onAdd,
  onInstall,
  onDelete,
  busy,
}: SkillProfilesPanelProps) {
  const exists = link ? skillProfiles.some((skill) => skill.registry_url === link.url) : false;

  return (
    <div className="acfg">
      <section className="k-section">
        <div className="k-section__header">Skills<span className="k-section__count">{skillProfiles.length}</span></div>
        {skillProfiles.length === 0 ? <p className="k-empty acfg__empty">No skills yet.</p> : (
          <div className="acfg__scroll">
            <table className="k-table k-table--static acfg__table acfg__table--skills">
              <thead><tr><th>Name</th><th>Source</th><th>Package</th><th aria-label="Actions" /></tr></thead>
              <tbody>{skillProfiles.map((skill) => (
                <tr key={skill.id}>
                  <td><span className="acfg__name">{skill.title}</span></td>
                  <td>{skill.source === "github" ? "GitHub" : skill.source === "npm" ? "npm" : "Manual"}</td>
                  <td>
                    <code className="acfg__code k-truncate" title={skill.package_name}>{skill.package_name}{skill.latest_version ? ` ${skill.latest_version}` : ""}</code>
                    {skill.install_command ? <span className="acfg__sub k-truncate" title={skill.install_command}>{skill.install_command}</span> : null}
                  </td>
                  <td>
                    <div className="acfg__actions">
                      <button type="button" className="k-btn k-btn--ghost k-btn--sm k-btn--danger" disabled={busy} onClick={() => onDelete(skill.id)}>Remove</button>
                    </div>
                  </td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </section>

      <section className="k-section">
        <div className="k-section__header">Add a skill</div>
        <div className="k-section__body acfg__form">
          <FormGroup title="Link" layout="stack">
          <div className="k-field">
            <label className="k-label" htmlFor="skill-query">npm or GitHub link</label>
            <input
              id="skill-query"
              className="k-input"
              value={query}
              onChange={(event) => onQueryChange(event.target.value)}
              placeholder="https://www.npmjs.com/package/… or https://github.com/…"
            />
          </div>
          </FormGroup>
          {linkMessage ? <p className="k-note">{linkMessage}</p> : null}
          {link ? (
            <div className="k-row acfg__found">
              <span className="k-row__main">
                <strong>{link.name}</strong>
                <span className="acfg__sub">{link.source}</span>
              </span>
              <button type="button" className="k-btn k-btn--sm" disabled={exists || busy} onClick={() => onAdd(link)}>
                {exists ? "Added" : "Add"}
              </button>
              <button type="button" className="k-btn k-btn--sm k-btn--primary" disabled={installingPackage === link.url} onClick={() => onInstall(link)}>
                {installingPackage === link.url ? "Installing…" : "Install"}
              </button>
            </div>
          ) : null}
          {installResult ? (
            <div className={`k-callout k-mono${installResult.error ? " k-callout--danger" : ""}`}>
              {installResult.command}
              {installResult.error ? `\n\n${installResult.error}` : ""}
              {installResult.stdout ? `\n\n${installResult.stdout}` : ""}
              {installResult.stderr ? `\n\n${installResult.stderr}` : ""}
            </div>
          ) : null}
        </div>
      </section>
    </div>
  );
}

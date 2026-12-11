import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  EnvironmentProviderSettingsSchema,
  HOST_SCOPE_ID,
  InstanceSettingsSchema,
  RemoteSchema,
  RemotesFileSchema,
  ScopeConfigurationSchema,
  type EnvironmentKind,
  type EnvironmentProviderSettings,
  type FeatureFlags,
  type InstanceSettings,
  type InstanceTls,
  type Remote,
  type RemotesFile,
  type ScopeConfiguration,
} from "@konductor/schema";
import type { Database } from "bun:sqlite";
import { withDatabase } from "./database.js";
import { GLOBAL_DATABASE, GLOBAL_DIR } from "./paths.js";
import {
  createAuthUser,
  readConfigurationState,
  setAuthenticationEnabled,
  updateFeatureFlags,
} from "./configuration.js";

/**
 * Instance settings live on the `host`/`local` configuration scope, next to auth and
 * feature flags. Secrets referenced from here (sandbox keys, client tokens) live in
 * mode-600 files under `<KONDUCTOR_HOME>/secrets/<namespace>/<name>`; config JSON only
 * ever carries the ref (`host/e2b-api-key`, `remotes/team`).
 */
const SECRETS_ROOT = join(GLOBAL_DIR, "secrets");
/** Host-side credentials: sandbox provider keys and the like. */
export const HOST_SECRETS_DIR = join(SECRETS_ROOT, "host");
/** Client-side member tokens for remotes. */
export const CLIENT_SECRETS_DIR = join(SECRETS_ROOT, "remotes");
/** Client record of server instances this machine connects to. */
export const REMOTES_FILE = join(GLOBAL_DIR, "remotes.json");

const SECRET_NAMESPACES = ["host", "remotes"] as const;
export type SecretNamespace = (typeof SECRET_NAMESPACES)[number];
const SECRET_NAME = /^[a-z0-9][a-z0-9_.-]*$/i;

// ---------------------------------------------------------------------------
// Host configuration scope rows

function hostRow(db: Database): ScopeConfiguration {
  const row = db.query<{ body: string }, [string, string]>(
    "SELECT body FROM configuration_scopes WHERE scope_type = ? AND scope_id = ?",
  ).get("host", HOST_SCOPE_ID);
  if (row) return ScopeConfigurationSchema.parse(JSON.parse(row.body));
  return ScopeConfigurationSchema.parse({
    schema_version: "0.1.0",
    scope_type: "host",
    scope_id: HOST_SCOPE_ID,
    general: {},
    remote: {},
    auth: {},
    updated_at: new Date().toISOString(),
  });
}

function writeHostRow(db: Database, settings: ScopeConfiguration): void {
  db.query(`
    INSERT INTO configuration_scopes (scope_type, scope_id, body) VALUES (?, ?, ?)
    ON CONFLICT(scope_type, scope_id) DO UPDATE SET body = excluded.body
  `).run(settings.scope_type, settings.scope_id, JSON.stringify(settings));
}

export function readInstanceSettings(): InstanceSettings {
  return withDatabase(GLOBAL_DATABASE, (db) => hostRow(db).instance);
}

export type InstanceSettingsPatch = Partial<InstanceSettings>;

/** Merges `patch` over the stored settings, validates, and stores the result. */
export function writeInstanceSettings(patch: InstanceSettingsPatch): InstanceSettings {
  return withDatabase(GLOBAL_DATABASE, (db) => db.transaction(() => {
    const current = hostRow(db);
    const instance = InstanceSettingsSchema.parse({ ...current.instance, ...patch });
    writeHostRow(db, ScopeConfigurationSchema.parse({
      ...current,
      instance,
      updated_at: new Date().toISOString(),
    }));
    return instance;
  }).immediate());
}

export function isInstanceConfigured(): boolean {
  return readInstanceSettings().configured_at !== null;
}

export function readEnvironmentProviderSettings(): EnvironmentProviderSettings {
  return withDatabase(GLOBAL_DATABASE, (db) => hostRow(db).environments);
}

type ProviderPatch = {
  [K in keyof EnvironmentProviderSettings]?: EnvironmentProviderSettings[K] extends object
    ? Partial<EnvironmentProviderSettings[K]>
    : EnvironmentProviderSettings[K];
};

/** Shallow-merges each provider block; secret values never pass through here. */
export function writeEnvironmentProviderSettings(patch: ProviderPatch): EnvironmentProviderSettings {
  return withDatabase(GLOBAL_DATABASE, (db) => db.transaction(() => {
    const current = hostRow(db);
    const merged: Record<string, unknown> = { ...current.environments };
    for (const [key, value] of Object.entries(patch)) {
      const existing = merged[key];
      merged[key] = value && typeof value === "object" && existing && typeof existing === "object"
        ? { ...existing, ...value }
        : value;
    }
    const environments = EnvironmentProviderSettingsSchema.parse(merged);
    writeHostRow(db, ScopeConfigurationSchema.parse({
      ...current,
      environments,
      updated_at: new Date().toISOString(),
    }));
    return environments;
  }).immediate());
}

export function isLoopbackHost(host: string): boolean {
  const value = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return value === "localhost" || value === "::1" || value === "127.0.0.1" || /^127\./.test(value)
    || value === "::ffff:127.0.0.1";
}

// ---------------------------------------------------------------------------
// Secrets

function secretFile(ref: string): string {
  const [namespace, name, ...extra] = ref.split("/");
  if (extra.length > 0 || !name || !SECRET_NAMESPACES.includes(namespace as SecretNamespace) || !SECRET_NAME.test(name)) {
    throw new Error(`Invalid secret reference: ${ref}`);
  }
  return join(SECRETS_ROOT, namespace!, name);
}

function writePrivateFile(path: string, contents: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  chmodSync(dirname(path), 0o700);
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, contents, { encoding: "utf-8", mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, path);
}

/** Stores a secret in a mode-600 file and returns the ref to keep in configuration. */
export async function writeSecret(name: string, value: string, namespace: SecretNamespace = "host"): Promise<string> {
  const ref = `${namespace}/${name}`;
  const trimmed = value.trim();
  if (!trimmed) throw new Error("Secret value is empty.");
  writePrivateFile(secretFile(ref), `${trimmed}\n`);
  return ref;
}

export async function readSecret(ref: string): Promise<string | null> {
  try { return readFileSync(secretFile(ref), "utf-8").trim() || null; } catch { return null; }
}

export async function removeSecret(ref: string): Promise<void> {
  try { unlinkSync(secretFile(ref)); } catch { /* already gone */ }
}

// ---------------------------------------------------------------------------
// Server setup (shared by `konductor setup --server` and POST /api/instance/setup)

export type SandboxCredentialInput = {
  e2b?: string | null;
  daytona?: string | null;
  modal?: string | null;
  anthropic?: string | null;
};

export type ServerSetupInput = {
  public_url?: string | null;
  bind_host?: string;
  bind_port?: number | null;
  tls?: InstanceTls;
  /** Omit or null to skip authentication; the instance then stays loopback-only. */
  admin?: { email: string; display_name: string; password: string } | null;
  default_environment?: EnvironmentKind;
  credentials?: SandboxCredentialInput;
  features?: FeatureFlags;
};

export type ServerSetupResult = {
  settings: InstanceSettings;
  authentication_enabled: boolean;
  admin_created: boolean;
  /** True when no admin exists, so the bind was forced to loopback. */
  loopback_only: boolean;
  secret_refs: Record<string, string>;
};

const CREDENTIAL_SECRETS: Record<keyof SandboxCredentialInput, string> = {
  e2b: "e2b-api-key",
  daytona: "daytona-api-key",
  modal: "modal-token",
  anthropic: "anthropic-api-key",
};

/**
 * Applies the server setup steps in order. Each step is idempotent: an existing
 * admin with the same email is kept, credentials are overwritten in place, and
 * re-running only moves `configured_at` forward.
 */
export async function applyServerSetup(input: ServerSetupInput): Promise<ServerSetupResult> {
  // Step 2: public URL and bind address.
  const current = readInstanceSettings();
  let settings = writeInstanceSettings({
    mode: "server",
    public_url: input.public_url !== undefined ? input.public_url : current.public_url,
    bind_host: input.bind_host ?? current.bind_host,
    bind_port: input.bind_port !== undefined ? input.bind_port : current.bind_port,
    tls: input.tls ?? current.tls,
  });

  // Step 3: authentication and the first admin, the operator's explicit choice.
  let adminCreated = false;
  const state = await readConfigurationState("host", HOST_SCOPE_ID);
  if (input.admin) {
    const email = input.admin.email.trim().toLowerCase();
    if (!state.users.some((user) => user.email === email)) {
      await createAuthUser({
        scope_type: "host",
        scope_id: HOST_SCOPE_ID,
        display_name: input.admin.display_name,
        email,
        password: input.admin.password,
        role: "admin",
      });
      adminCreated = true;
    }
    await setAuthenticationEnabled("host", HOST_SCOPE_ID, true);
  }
  const authEnabled = (await readConfigurationState("host", HOST_SCOPE_ID)).settings.auth.enabled;
  const loopbackOnly = !authEnabled;
  if (loopbackOnly && !isLoopbackHost(settings.bind_host)) {
    settings = writeInstanceSettings({ bind_host: "127.0.0.1" });
  }

  // Step 4: default environment and optional sandbox credentials.
  const secretRefs: Record<string, string> = {};
  for (const [provider, secretName] of Object.entries(CREDENTIAL_SECRETS) as [keyof SandboxCredentialInput, string][]) {
    const value = input.credentials?.[provider];
    if (value && value.trim()) secretRefs[provider] = await writeSecret(secretName, value);
  }
  const defaultEnvironment = input.default_environment ?? settings.default_environment;
  writeEnvironmentProviderSettings({
    default_kind: defaultEnvironment,
    ...(defaultEnvironment === "docker" ? { docker: { enabled: true } } : {}),
    ...(secretRefs["e2b"] ? { e2b: { enabled: true, api_key_secret_ref: secretRefs["e2b"] } } : {}),
    ...(secretRefs["daytona"] ? { daytona: { enabled: true, api_key_secret_ref: secretRefs["daytona"] } } : {}),
    ...(secretRefs["modal"] ? { modal: { enabled: true, token_secret_ref: secretRefs["modal"] } } : {}),
    ...(secretRefs["anthropic"] ? { managed: { enabled: true, api_key_secret_ref: secretRefs["anthropic"] } } : {}),
  });

  if (input.features) await updateFeatureFlags("host", HOST_SCOPE_ID, input.features);

  settings = writeInstanceSettings({
    default_environment: defaultEnvironment,
    configured_at: new Date().toISOString(),
  });
  return {
    settings,
    authentication_enabled: authEnabled,
    admin_created: adminCreated,
    loopback_only: loopbackOnly,
    secret_refs: secretRefs,
  };
}

// ---------------------------------------------------------------------------
// Client remotes

export function readRemotesFile(): RemotesFile {
  if (!existsSync(REMOTES_FILE)) return RemotesFileSchema.parse({});
  return RemotesFileSchema.parse(JSON.parse(readFileSync(REMOTES_FILE, "utf-8")));
}

function writeRemotesFile(file: RemotesFile): void {
  writePrivateFile(REMOTES_FILE, `${JSON.stringify(RemotesFileSchema.parse(file), null, 2)}\n`);
}

export async function listRemotes(): Promise<{ current: string | null; remotes: Remote[] }> {
  const file = readRemotesFile();
  return { current: file.current, remotes: file.remotes };
}

export type AddRemoteInput = {
  name: string;
  url: string;
  token: string;
  /** The delegated token for the member's own agents, when the server issued one. */
  agent_token?: string | null;
  user_email?: string | null;
  default_project_id?: string | null;
  /** Defaults to true when no remote is current yet. */
  make_current?: boolean;
};

/** Adds or replaces a remote; the token goes to `secrets/remotes/<name>` (mode 600). */
export async function addRemote(input: AddRemoteInput): Promise<Remote> {
  const url = input.url.replace(/\/+$/, "");
  const tokenRef = await writeSecret(input.name, input.token, "remotes");
  const agentTokenRef = input.agent_token ? await writeSecret(`${input.name}.agent`, input.agent_token, "remotes") : null;
  const remote = RemoteSchema.parse({
    name: input.name,
    url,
    token_ref: tokenRef,
    agent_token_ref: agentTokenRef,
    user_email: input.user_email ?? null,
    default_project_id: input.default_project_id ?? null,
    added_at: new Date().toISOString(),
  });
  const file = readRemotesFile();
  const remotes = [...file.remotes.filter((entry) => entry.name !== remote.name), remote];
  const current = (input.make_current ?? !file.current) ? remote.name : file.current;
  writeRemotesFile({ ...file, current, remotes });
  return remote;
}

export async function removeRemote(name: string): Promise<boolean> {
  const file = readRemotesFile();
  const found = file.remotes.find((entry) => entry.name === name);
  if (!found) return false;
  await removeSecret(found.token_ref);
  if (found.agent_token_ref) await removeSecret(found.agent_token_ref);
  writeRemotesFile({
    ...file,
    current: file.current === name ? null : file.current,
    remotes: file.remotes.filter((entry) => entry.name !== name),
  });
  return true;
}

export async function useRemote(name: string): Promise<Remote> {
  const file = readRemotesFile();
  const found = file.remotes.find((entry) => entry.name === name);
  if (!found) throw new Error(`No remote named ${name}. Run \`konductor remote list\`.`);
  writeRemotesFile({ ...file, current: name });
  return found;
}

export type ResolvedRemote = {
  name: string;
  url: string;
  token: string;
  /** What agents on this machine use; falls back to the member's token on older remotes. */
  agent_token: string;
  default_project_id: string | null;
};

/**
 * The remote a client command should talk to: `name`, else `KONDUCTOR_REMOTE`, else
 * the current remote. Null when none is selected (talk to the local host); throws
 * when a requested remote is unknown or its token file is missing.
 */
export async function resolveRemote(name?: string): Promise<ResolvedRemote | null> {
  const file = readRemotesFile();
  const requested = name ?? (process.env["KONDUCTOR_REMOTE"] || null);
  const selected = requested ?? file.current;
  if (!selected) return null;
  const remote = file.remotes.find((entry) => entry.name === selected);
  if (!remote) {
    if (!requested) return null;
    throw new Error(`No remote named ${selected}. Run \`konductor connect <url> --name ${selected}\`.`);
  }
  const token = await readSecret(remote.token_ref);
  if (!token) throw new Error(`The token for remote ${remote.name} is missing. Run \`konductor connect ${remote.url}\` again.`);
  const agentToken = remote.agent_token_ref ? await readSecret(remote.agent_token_ref) : null;
  return { name: remote.name, url: remote.url, token, agent_token: agentToken ?? token, default_project_id: remote.default_project_id };
}

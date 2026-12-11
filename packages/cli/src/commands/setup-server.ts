import { spawnSync } from "node:child_process";
import { readGitHubApp } from "@konductor/store";
import { githubAppRegistrationLink } from "./github.js";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { EnvironmentKindSchema, HOST_SCOPE_ID, InstanceTlsSchema, type EnvironmentKind, type InstanceTls } from "@konductor/schema";
import {
  GLOBAL_DIR,
  applyServerSetup,
  ensureRootKey,
  isLoopbackHost,
  readConfigurationState,
  readInstanceSettings,
  rootKeyPath,
  type SandboxCredentialInput,
  type ServerSetupInput,
} from "@konductor/store";
import { fmt, header } from "../ui/format.js";
import { ask, askSecret, confirm, isInteractive, option, readSecretFile } from "../ui/prompt.js";

const DEFAULT_PORT = 4096;
const SERVICE_KINDS = ["systemd", "launchd", "none"] as const;
type ServiceKind = (typeof SERVICE_KINDS)[number];

const CREDENTIAL_FLAGS: { flag: string; key: keyof SandboxCredentialInput; label: string }[] = [
  { flag: "--e2b-key-file", key: "e2b", label: "E2B API key" },
  { flag: "--daytona-key-file", key: "daytona", label: "Daytona API key" },
  { flag: "--modal-token-file", key: "modal", label: "Modal token" },
  { flag: "--anthropic-key-file", key: "anthropic", label: "Anthropic API key (managed agents)" },
];

export function parseBind(value: string): { host: string; port: number | null } {
  const trimmed = value.trim();
  const bracket = trimmed.match(/^\[([^\]]+)\](?::(\d+))?$/);
  if (bracket) return { host: bracket[1]!, port: bracket[2] ? Number(bracket[2]) : null };
  const parts = trimmed.split(":");
  if (parts.length === 2) {
    const port = Number(parts[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid port in --bind: ${value}`);
    return { host: parts[0] || "0.0.0.0", port };
  }
  if (/^\d+$/.test(trimmed)) return { host: "0.0.0.0", port: Number(trimmed) };
  return { host: trimmed, port: null };
}

function validUrl(value: string): string {
  const parsed = new URL(value);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("The public URL must be http(s).");
  return value.replace(/\/+$/, "");
}

function dockerAvailable(): boolean {
  try {
    return spawnSync("docker", ["info"], { stdio: "ignore", timeout: 5000 }).status === 0;
  } catch {
    return false;
  }
}

/** How the service should invoke Konductor: the installed binary, else this bun script. */
function konductorCommand(): string[] {
  const installed = Bun.which("konductor");
  if (installed) return [installed];
  const script = process.argv[1];
  return script && /\.(ts|js)$/.test(script) ? [process.execPath, script] : ["konductor"];
}

export function systemdUnit(command: string[], user: string): string {
  return `[Unit]
Description=Konductor host
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${user}
Environment=KONDUCTOR_HOME=${GLOBAL_DIR}
ExecStart=${command.join(" ")} start --headless
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
`;
}

export function launchdPlist(command: string[]): string {
  const args = [...command, "start", "--headless"].map((arg) => `    <string>${arg}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>dev.konductor.host</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>KONDUCTOR_HOME</key>
    <string>${GLOBAL_DIR}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${join(GLOBAL_DIR, "host", "service.log")}</string>
  <key>StandardErrorPath</key>
  <string>${join(GLOBAL_DIR, "host", "service.log")}</string>
</dict>
</plist>
`;
}

export function caddySnippet(publicUrl: string, port: number): string {
  const host = new URL(publicUrl).host;
  return `${host} {
  reverse_proxy 127.0.0.1:${port}
}`;
}

export function nginxSnippet(publicUrl: string, port: number): string {
  const host = new URL(publicUrl).hostname;
  return `server {
  listen 443 ssl http2;
  server_name ${host};
  # ssl_certificate / ssl_certificate_key: your certificate paths

  location / {
    proxy_pass http://127.0.0.1:${port};
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    # WebSockets (terminals, live events) and streaming MCP
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_buffering off;
    proxy_read_timeout 1h;
  }
}`;
}

function runCommand(argv: string[]): boolean {
  console.log(`  ${fmt.dim("$")} ${argv.join(" ")}`);
  const result = spawnSync(argv[0]!, argv.slice(1), { stdio: "inherit" });
  return result.status === 0;
}

function writeService(kind: ServiceKind, install: boolean): void {
  if (kind === "none") return;
  const command = konductorCommand();
  const serviceDir = join(GLOBAL_DIR, "service");
  mkdirSync(serviceDir, { recursive: true });
  if (kind === "systemd") {
    const user = process.env["USER"] ?? "root";
    const file = join(serviceDir, "konductor.service");
    writeFileSync(file, systemdUnit(command, user));
    console.log(`${fmt.green("✓")} Wrote systemd unit: ${fmt.dim(file)}`);
    const target = "/etc/systemd/system/konductor.service";
    const steps = [
      ["sudo", "cp", file, target],
      ["sudo", "systemctl", "daemon-reload"],
      ["sudo", "systemctl", "enable", "--now", "konductor"],
    ];
    if (install) {
      const ok = steps.every((step) => runCommand(process.getuid?.() === 0 ? step.slice(1) : step));
      console.log(ok ? `${fmt.green("✓")} Service installed and started.` : `${fmt.yellow("!")} Service install failed; run the commands above by hand.`);
    } else {
      console.log("  Enable it with:");
      for (const step of steps) console.log(`    ${step.join(" ")}`);
    }
    return;
  }
  const file = join(serviceDir, "dev.konductor.host.plist");
  writeFileSync(file, launchdPlist(command));
  console.log(`${fmt.green("✓")} Wrote launchd agent: ${fmt.dim(file)}`);
  const target = join(homedir(), "Library", "LaunchAgents", "dev.konductor.host.plist");
  const uid = process.getuid?.() ?? 501;
  if (install) {
    mkdirSync(join(homedir(), "Library", "LaunchAgents"), { recursive: true });
    copyFileSync(file, target);
    const ok = runCommand(["launchctl", "bootstrap", `gui/${uid}`, target]);
    console.log(ok ? `${fmt.green("✓")} Service loaded.` : `${fmt.yellow("!")} launchctl failed; it may already be loaded.`);
  } else {
    console.log("  Enable it with:");
    console.log(`    cp ${file} ${target}`);
    console.log(`    launchctl bootstrap gui/${uid} ${target}`);
  }
}

/**
 * `konductor setup --server`: the server setup steps in the order the v2 plan lists.
 * Every answer has a flag; with `--yes` (or no terminal) nothing is prompted and
 * missing answers take their defaults. Re-running is safe.
 */
export async function runServerSetup(args: string[]): Promise<void> {
  const yes = args.includes("--yes") || args.includes("-y");
  const interactive = !yes && isInteractive();
  const current = readInstanceSettings();
  const hostState = await readConfigurationState("host", HOST_SCOPE_ID);

  console.log(header("konductor setup --server"));
  console.log(`${fmt.dim("home:")} ${GLOBAL_DIR}\n`);

  // 1. Root key.
  const { created, key } = ensureRootKey();
  if (created && key) {
    console.log(`${fmt.green("✓")} Generated the root key. ${fmt.bold("Shown once; store it somewhere safe.")}`);
    console.log(`  ${fmt.cyan(key)}`);
    console.log(`  Saved to ${fmt.dim(rootKeyPath())} (mode 600).\n`);
  } else {
    console.log(`${fmt.green("✓")} Root key exists at ${fmt.dim(rootKeyPath())}.\n`);
  }

  // 2. Public URL and bind address.
  let publicUrl = option(args, "--public-url") ?? current.public_url;
  if (interactive) {
    const answer = await ask("Public URL members will open (blank for SSH tunnel only)", publicUrl ?? "");
    publicUrl = answer || null;
  }
  publicUrl = publicUrl ? validUrl(publicUrl) : null;

  // 3. Authentication and first admin.
  const adminExists = hostState.users.some((user) => user.role === "admin" && user.status === "active");
  let admin: ServerSetupInput["admin"] = null;
  const adminEmail = option(args, "--admin-email");
  const passwordFile = option(args, "--admin-password-file");
  if (adminEmail || passwordFile) {
    if (!adminEmail || !passwordFile) throw new Error("--admin-email and --admin-password-file go together.");
    admin = {
      email: adminEmail,
      display_name: option(args, "--admin-name") ?? adminEmail.split("@")[0]!,
      password: readSecretFile(passwordFile),
    };
  } else if (adminExists && hostState.settings.auth.enabled) {
    console.log(`${fmt.green("✓")} Authentication is on with an administrator.`);
  } else if (interactive && await confirm("Turn on sign-in and create the first admin?", true)) {
    const email = await ask("Admin email");
    const displayName = await ask("Admin name", email.split("@")[0] ?? "");
    let password = "";
    for (;;) {
      password = await askSecret("Password (12+ characters)");
      if (password.length < 12) { console.log(fmt.yellow("  Use at least 12 characters.")); continue; }
      if (await askSecret("Repeat password") === password) break;
      console.log(fmt.yellow("  Passwords did not match."));
    }
    admin = { email, display_name: displayName, password };
  }
  if (admin && admin.password.length < 12) throw new Error("The admin password needs at least 12 characters.");
  const authWillBeOn = Boolean(admin) || (adminExists && hostState.settings.auth.enabled);

  const bindFlag = option(args, "--bind");
  let bind = bindFlag
    ? parseBind(bindFlag)
    : { host: current.configured_at ? current.bind_host : (authWillBeOn ? "0.0.0.0" : "127.0.0.1"), port: current.bind_port ?? DEFAULT_PORT };
  if (interactive && !bindFlag) {
    bind = parseBind(await ask("Bind address", `${bind.host}:${bind.port ?? DEFAULT_PORT}`));
  }
  const port = bind.port ?? DEFAULT_PORT;
  const tlsFlag = option(args, "--tls");
  const tls: InstanceTls = tlsFlag
    ? InstanceTlsSchema.parse(tlsFlag)
    : publicUrl?.startsWith("https://") ? "terminated_upstream" : current.tls;

  // 4. Default environment and sandbox credentials.
  const envFlag = option(args, "--default-environment");
  let defaultEnvironment: EnvironmentKind = envFlag
    ? EnvironmentKindSchema.parse(envFlag)
    : current.configured_at ? current.default_environment : (dockerAvailable() ? "docker" : "worktree");
  if (interactive && !envFlag) {
    defaultEnvironment = EnvironmentKindSchema.parse(await ask(
      `Default environment (${EnvironmentKindSchema.options.join(", ")})`,
      defaultEnvironment,
    ));
  }
  const credentials: SandboxCredentialInput = {};
  for (const entry of CREDENTIAL_FLAGS) {
    const file = option(args, entry.flag);
    if (file) credentials[entry.key] = readSecretFile(file);
  }
  if (interactive && Object.keys(credentials).length === 0 && await confirm("Add sandbox provider credentials?", false)) {
    for (const entry of CREDENTIAL_FLAGS) {
      const value = (await askSecret(`${entry.label} (blank to skip)`)).trim();
      if (value) credentials[entry.key] = value;
    }
  }

  const result = await applyServerSetup({
    public_url: publicUrl,
    bind_host: bind.host,
    bind_port: port,
    tls,
    admin,
    default_environment: defaultEnvironment,
    credentials,
  });
  console.log(`${fmt.green("✓")} Instance settings saved (server, ${result.settings.bind_host}:${port}, ${result.settings.default_environment}).`);
  if (result.admin_created) console.log(`${fmt.green("✓")} Created admin ${admin!.email} and turned on sign-in.`);
  else if (admin) console.log(`${fmt.green("✓")} Admin ${admin.email} already exists; sign-in is on.`);
  for (const [provider, ref] of Object.entries(result.secret_refs)) {
    console.log(`${fmt.green("✓")} Stored ${provider} credential (${fmt.dim(ref)}).`);
  }
  if (result.loopback_only) {
    console.log(`\n${fmt.yellow("!")} Sign-in is off, so the host stays on 127.0.0.1. Reach it over an SSH tunnel:`);
    console.log(`    ssh -N -L ${port}:127.0.0.1:${port} <user>@<this-server>`);
    console.log(`  then open http://127.0.0.1:${port}. Re-run with --admin-email to open it to a team.`);
  } else if (!isLoopbackHost(result.settings.bind_host) && result.settings.tls === "none") {
    console.log(`\n${fmt.yellow("!")} Serving without TLS. Put a reverse proxy in front (below) before sharing the URL.`);
  }

  // 5. Service unit and reverse proxy.
  const serviceFlag = option(args, "--service");
  let service: ServiceKind = serviceFlag ? (SERVICE_KINDS.includes(serviceFlag as ServiceKind) ? serviceFlag as ServiceKind : (() => {
    throw new Error("--service must be systemd, launchd, or none.");
  })()) : "none";
  const platformService: ServiceKind = process.platform === "darwin" ? "launchd" : process.platform === "linux" ? "systemd" : "none";
  if (interactive && !serviceFlag && platformService !== "none" && await confirm(`Write a ${platformService} service that runs the host?`, true)) {
    service = platformService;
  }
  if (service !== "none") {
    console.log("");
    // Installing only makes sense on the platform the unit is for.
    const native = service === platformService;
    const install = native && (yes || (interactive && await confirm("Install and start it now?", false)));
    writeService(service, install);
  }
  if (publicUrl && !result.loopback_only) {
    console.log(`\n${fmt.bold("Reverse proxy (TLS)")} — Caddy:`);
    console.log(caddySnippet(publicUrl, port).replace(/^/gm, "  "));
    console.log(`\n  nginx:`);
    console.log(nginxSnippet(publicUrl, port).replace(/^/gm, "  "));
  }

  // 6. GitHub App (manifest flow). Webhooks need the public URL, so only then.
  let githubLink: string | null = null;
  if (publicUrl && !args.includes("--no-github") && !(await readGitHubApp())) {
    githubLink = await githubAppRegistrationLink(option(args, "--github-owner"));
  }

  // 7. Next steps.
  const url = publicUrl ?? `http://127.0.0.1:${port}`;
  console.log(`\n${fmt.bold("Next steps")}`);
  if (service === "none") console.log(`  Start the host:        ${fmt.bold("konductor start --headless")}`);
  console.log(`  Open:                  ${fmt.cyan(url)}`);
  console.log(`  Members connect with:  ${fmt.bold(`konductor connect ${url}`)}`);
  console.log(`  MCP endpoint:          ${fmt.cyan(`${url}/mcp`)}`);
  console.log(`  Add members in the dashboard under Configuration → Users.`);
  if (githubLink) {
    console.log(`  Register the GitHub App (once the host is reachable at ${publicUrl}):`);
    console.log(`                         ${fmt.cyan(githubLink)}`);
    console.log(fmt.dim(`                         Valid for an hour; ${fmt.bold("konductor github app")} prints a fresh one.`));
  }
  console.log("");
}

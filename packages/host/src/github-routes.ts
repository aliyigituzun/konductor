import { readInstanceSettings, readGitHubAppSetupState, clearGitHubAppSetupState, writeGitHubApp } from "@konductor/store";
import { appManifest, convertManifestCode, handleWebhook, manifestFormUrl } from "@konductor/github";

/**
 * Host-served GitHub endpoints outside `/api` (no dashboard session):
 * - `POST /github/webhook`: deliveries, authenticated by their signature;
 * - `GET /github/app/new?state=`: posts this instance's App manifest to GitHub;
 * - `GET /github/app/created?code=&state=`: stores the App's credentials;
 * - `GET /github/app/installed`: back to the dashboard after installation.
 * The manifest pages need the one-time state from `konductor setup --server` or
 * an administrator's "Register GitHub App".
 */

function html(body: string, status = 200): Response {
  return new Response(`<!doctype html><meta charset="utf-8"><title>Konductor · GitHub</title><body style="font:14px system-ui;margin:3rem">${body}</body>`, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]!));
}

export async function handleGitHubRequest(req: Request): Promise<Response | null> {
  const url = new URL(req.url);
  if (!url.pathname.startsWith("/github/")) return null;

  if (url.pathname === "/github/webhook" && req.method === "POST") {
    const body = await req.text();
    const outcome = await handleWebhook({
      body,
      signature: req.headers.get("x-hub-signature-256"),
      event: req.headers.get("x-github-event"),
      delivery: req.headers.get("x-github-delivery"),
    });
    return Response.json(outcome.body, { status: outcome.status });
  }

  if (req.method !== "GET") return null;
  const publicUrl = readInstanceSettings().public_url;

  if (url.pathname === "/github/app/new") {
    const state = url.searchParams.get("state") ?? "";
    const setup = await readGitHubAppSetupState(state);
    if (!setup || !publicUrl) return html("<p>This registration link expired. Run <code>konductor setup --server</code> again.</p>", 403);
    const manifest = JSON.stringify(appManifest(publicUrl));
    return html(`<p>Sending you to GitHub to create this instance's App…</p>
<form id="f" method="post" action="${escapeHtml(manifestFormUrl(setup.owner, state))}"><input type="hidden" name="manifest" value="${escapeHtml(manifest)}"><button>Continue to GitHub</button></form>
<script>document.getElementById("f").submit()</script>`);
  }

  if (url.pathname === "/github/app/created") {
    const state = url.searchParams.get("state") ?? "";
    const code = url.searchParams.get("code") ?? "";
    if (!(await readGitHubAppSetupState(state)) || !code) return html("<p>This registration link expired. Run <code>konductor setup --server</code> again.</p>", 403);
    try {
      const app = await convertManifestCode(code);
      await writeGitHubApp({
        app_id: app.id, slug: app.slug, client_id: app.client_id, html_url: app.html_url, owner: app.owner?.login ?? null,
        created_at: new Date().toISOString(), private_key: app.pem, client_secret: app.client_secret, webhook_secret: app.webhook_secret,
      });
      await clearGitHubAppSetupState();
      return new Response(null, { status: 302, headers: { Location: `${app.html_url.replace(/\/+$/, "")}/installations/new` } });
    } catch (error) {
      return html(`<p>GitHub did not finish creating the App: ${escapeHtml((error as Error).message)}</p>`, 502);
    }
  }

  if (url.pathname === "/github/app/installed") {
    return new Response(null, { status: 302, headers: { Location: "/" } });
  }
  return null;
}

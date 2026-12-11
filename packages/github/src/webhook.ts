import { markGitHubDelivery, readGitHubApp, recordGitHubDelivery } from "@konductor/store";
import { verifyWebhookSignature } from "./app.js";
import { readerClient } from "./credentials.js";
import { checksForRef } from "./ops.js";
import { dispatchEvent } from "./sync.js";

export type WebhookOutcome = { status: number; body: { ok: boolean; detail: string } };

/**
 * `POST /github/webhook`. Verifies `X-Hub-Signature-256` with the App's webhook
 * secret, dedupes on `X-GitHub-Delivery`, stores the raw delivery (kept seven
 * days), and applies it. Checks are rolled up from every run on the commit, so a
 * single passing run does not hide a failing one.
 */
export async function handleWebhook(input: { body: string; signature: string | null; event: string | null; delivery: string | null }): Promise<WebhookOutcome> {
  const app = await readGitHubApp();
  if (!app) return { status: 404, body: { ok: false, detail: "No GitHub App is registered on this instance." } };
  if (!verifyWebhookSignature(app.webhook_secret, input.body, input.signature)) {
    return { status: 401, body: { ok: false, detail: "Signature does not match." } };
  }
  if (!input.event || !input.delivery) return { status: 400, body: { ok: false, detail: "Missing event or delivery headers." } };
  if (!(await recordGitHubDelivery(input.delivery, input.event, input.body))) {
    return { status: 200, body: { ok: true, detail: "Already processed." } };
  }
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(input.body) as Record<string, unknown>;
  } catch {
    await markGitHubDelivery(input.delivery, "Body is not JSON.");
    return { status: 400, body: { ok: false, detail: "Body is not JSON." } };
  }
  try {
    const touched = await dispatchEvent(input.event, payload, async (target, repo, sha) => {
      const reader = await readerClient(target.config);
      return reader ? checksForRef(reader.client, repo, sha) : undefined;
    });
    await markGitHubDelivery(input.delivery, null);
    return { status: 200, body: { ok: true, detail: `Applied to ${touched} project(s).` } };
  } catch (error) {
    await markGitHubDelivery(input.delivery, (error as Error).message);
    return { status: 500, body: { ok: false, detail: (error as Error).message } };
  }
}

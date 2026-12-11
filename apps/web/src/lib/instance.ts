import type { EnvironmentKind, FeatureFlags, InstanceInfo, InstanceTls } from "@konductor/schema";
import { apiErrorFromResponse, apiFetch } from "./errors.js";

export type InstanceSetupRequest = {
  public_url: string | null;
  bind_host: string;
  bind_port: number | null;
  tls: InstanceTls;
  admin: { email: string; display_name: string; password: string } | null;
  default_environment: EnvironmentKind;
  credentials: { e2b?: string; daytona?: string; modal?: string; anthropic?: string };
  features: FeatureFlags;
};

/** Null when the host is unreachable; onboarding then falls back to the local flow. */
export async function fetchInstanceInfo(): Promise<InstanceInfo | null> {
  try {
    const res = await fetch("/api/instance");
    if (!res.ok) return null;
    return await res.json() as InstanceInfo;
  } catch {
    return null;
  }
}

export async function submitInstanceSetup(body: InstanceSetupRequest): Promise<{ instance: InstanceInfo }> {
  const res = await apiFetch("/api/instance/setup", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const payload = await res.json().catch(() => null) as { error?: string; instance?: InstanceInfo } | null;
  if (!res.ok || !payload?.instance) throw apiErrorFromResponse(res.status, payload, "Setup failed.");
  return { instance: payload.instance };
}

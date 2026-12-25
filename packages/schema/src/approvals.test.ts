import { describe, expect, test } from "bun:test";
import { AgentPolicySettingsSchema, canonicalJson, classifyAction, globMatches } from "./approvals.js";

const policy = (rules: unknown[]) => AgentPolicySettingsSchema.parse({ rules });

describe("classifyAction", () => {
  test("defaults apply when no rule matches", () => {
    expect(classifyAction(null, { class: "git.push.branch" }).tier).toBe("T2");
    expect(classifyAction(null, { class: "sandbox.work" }).tier).toBe("T0");
    expect(classifyAction(null, { class: "harness.prompt" }).tier).toBe("T1");
  });

  test("the first matching rule wins", () => {
    const settings = policy([
      { id: "a", classes: ["git.push.branch"], target: "agent/*", tier: "T0", expiry_hours: 2 },
      { id: "b", classes: ["git.push.branch"], tier: "T1" },
    ]);
    expect(classifyAction(settings, { class: "git.push.branch", target: "agent/fix" })).toEqual({ tier: "T0", rule_id: "a", expiry_hours: 2 });
    expect(classifyAction(settings, { class: "git.push.branch", target: "feature/x" })).toEqual({ tier: "T1", rule_id: "b", expiry_hours: 24 });
  });

  test("fixed T3 classes cannot be lowered", () => {
    const settings = policy([{ id: "open", tier: "T0" }]);
    for (const actionClass of ["self.modify", "secrets.read", "git.push.protected"] as const) {
      expect(classifyAction(settings, { class: actionClass }).tier).toBe("T3");
    }
    expect(classifyAction(settings, { class: "external.write" }).tier).toBe("T0");
  });

  test("rules can narrow by environment, profile, requester, and cost", () => {
    const settings = policy([{ id: "big", classes: ["spend.over_budget"], min_cost_usd: 50, tier: "T3" }, { id: "dock", environment_kinds: ["docker"], profile_ids: ["p"], requester_user_ids: ["u"], tier: "T0" }]);
    expect(classifyAction(settings, { class: "spend.over_budget", cost_usd: 60 }).tier).toBe("T3");
    expect(classifyAction(settings, { class: "spend.over_budget", cost_usd: 10 }).tier).toBe("T2");
    expect(classifyAction(settings, { class: "network.egress", environment_kind: "docker", profile_id: "p", requester_user_id: "u" }).tier).toBe("T0");
    expect(classifyAction(settings, { class: "network.egress", environment_kind: "docker", profile_id: "p", requester_user_id: "v" }).tier).toBe("T1");
  });

  test("allow everything makes every class T0 except fixed T3, explicit denies, and budgets", () => {
    const settings = AgentPolicySettingsSchema.parse({ allow_everything: true, rules: [
      { id: "no-prod", classes: ["external.write"], target: "prod:*", tier: "T3" },
      { id: "ask-push", classes: ["git.push.branch"], tier: "T2" },
    ] });
    for (const cls of ["harness.prompt", "network.egress", "environment.host", "git.pull_request", "konductor.destructive", "provider.escalate"] as const) {
      expect(classifyAction(settings, { class: cls }).tier).toBe("T0");
    }
    expect(classifyAction(settings, { class: "git.push.branch" })).toMatchObject({ tier: "T0", rule_id: "ask-push" });
    expect(classifyAction(settings, { class: "external.write", target: "prod:db" }).tier).toBe("T3");
    expect(classifyAction(settings, { class: "external.write", target: "staging:db" }).tier).toBe("T0");
    expect(classifyAction(settings, { class: "secrets.read" }).tier).toBe("T3");
    expect(classifyAction(settings, { class: "git.push.protected" }).tier).toBe("T3");
    expect(classifyAction(settings, { class: "spend.over_budget" }).tier).toBe("T2");
    expect(AgentPolicySettingsSchema.parse({}).allow_everything).toBe(false);
  });
});

test("globMatches: * stays within a segment, ** crosses", () => {
  expect(globMatches("agent/*", "agent/fix")).toBe(true);
  expect(globMatches("agent/*", "agent/a/b")).toBe(false);
  expect(globMatches("agent/**", "agent/a/b")).toBe(true);
  expect(globMatches("*.example.com", "api.example.com")).toBe(true);
});

test("canonicalJson sorts keys and drops undefined", () => {
  expect(canonicalJson({ b: 1, a: { d: undefined, c: [2, { z: 1, y: 0 }] } })).toBe('{"a":{"c":[2,{"y":0,"z":1}]},"b":1}');
});

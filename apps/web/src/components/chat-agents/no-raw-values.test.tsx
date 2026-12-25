import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { TaskRunSchema } from "@konductor/schema";
import { AgentStatusTag } from "./parts.js";
import { RunRow } from "../tasks/TasksPanel.js";

describe("chat agents speak in words", () => {
  test("agent states are labels, not stored values", () => {
    expect(renderToStaticMarkup(<AgentStatusTag agent={{ status: "published" }} />)).toContain("Published");
    expect(renderToStaticMarkup(<AgentStatusTag agent={{ status: "suspended" }} />)).toContain("Suspended");
  });

  test("a run row shows its state and trigger in words", () => {
    const run = TaskRunSchema.parse({
      id: "run_1", project_id: "p1", template_id: "playtest-triage", template_version: "1.0.0", template_hash: "h",
      trigger: { kind: "schedule" }, mode: "shadow", status: "collecting_inputs", created_at: new Date().toISOString(),
    });
    const html = renderToStaticMarkup(<RunRow run={run} title="Playtest triage" agentName="Mira" onOpen={() => {}} />);
    expect(html).toContain("Waiting for inputs");
    expect(html).toContain("Mira · Schedule · Shadow");
    expect(html).not.toContain("collecting_inputs");
    expect(html).not.toContain("run_1");
  });
});

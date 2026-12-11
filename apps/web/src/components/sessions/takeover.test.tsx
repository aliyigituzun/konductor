import { describe, expect, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { TakeoverStatus, TakeoverTarget } from "@konductor/schema";
import { TakeoverBody } from "./TakeoverCommandDialog.js";

const COMMAND = "tmux attach-session -t =konductor";
const SSH_COMMAND = "ssh -t dev@agent-host tmux";

function target(patch: Partial<TakeoverTarget> = {}): TakeoverTarget {
  return {
    execution_host: { kind: "remote", hostname: "build-01", environment: "worktree", containerized: false },
    ssh: { host: "agent-host", user: "dev", port: null, container: null },
    ssh_problem: null,
    ...patch,
  };
}

function render(status: TakeoverStatus, busy = false): string {
  const noop = () => {};
  return renderToStaticMarkup(<TakeoverBody status={status} busy={busy} error={null} onStart={noop} onRetry={noop} onClose={noop} />);
}

const ready: TakeoverStatus = { state: "ready", reason: null, hint: null, target: target(), attach: null };
const active = (patch: Partial<TakeoverTarget> = {}): TakeoverStatus => {
  const where = target(patch);
  return { ...ready, state: "active", target: where, attach: { ...where, command: COMMAND, ssh_command: where.ssh_problem ? null : SSH_COMMAND } };
};

function expectWarning(html: string) {
  for (const text of ["Network access required", "personal computer", "LAN, VPN, a secure tunnel", "SSH port forwarding", "behind NAT"]) expect(html).toContain(text);
}

describe("takeover dialog", () => {
  test("confirms first: the warning and Start, but no command yet", () => {
    const html = render(ready);
    expectWarning(html);
    expect(html).toContain("Start takeover");
    expect(html).toContain("build-01");
    expect(html).not.toContain("Copy");
  });

  test("an active takeover shows the commands and never offers to start again", () => {
    const html = render(active());
    expectWarning(html);
    expect(html).toContain(SSH_COMMAND);
    expect(html).toContain(COMMAND);
    expect(html).toContain("Works only if your computer can reach agent-host over SSH.");
    expect(html).not.toContain("Start takeover");
  });

  test("without an SSH address it says so and gives only the on-machine command", () => {
    const html = render(active({ ssh: null, ssh_problem: "not_configured" }));
    expectWarning(html);
    expect(html).not.toContain("ssh -t");
    expect(html).toContain("In a shell on build-01");
    expect(html).toContain("no SSH address saved");
  });

  test("a host in an unnamed container gets no SSH command", () => {
    const html = render(active({ ssh_problem: "container_unnamed", execution_host: { kind: "remote", hostname: "3f2a9c", environment: "local", containerized: true } }));
    expect(html).not.toContain("ssh -t");
    expect(html).not.toContain("3f2a9c");
    expect(html).toContain("inside the Konductor container");
  });

  test("an unsupported environment shows its reason and nothing to run", () => {
    const html = render({ ...ready, state: "unavailable", reason: "This agent runs in an E2B sandbox, which has no terminal to attach to." });
    expect(html).toContain("E2B sandbox");
    expect(html).not.toContain("Start takeover");
    expect(html).not.toContain("<code>");
  });
});

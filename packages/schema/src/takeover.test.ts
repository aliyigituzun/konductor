import { describe, expect, test } from "bun:test";
import { InstanceSettingsSchema, SshAccessSchema } from "./instance.js";

describe("SSH access", () => {
  const ok = (input: unknown) => SshAccessSchema.safeParse(input).success;

  test("accepts host names, aliases, and addresses", () => {
    for (const host of ["agent-host.example.com", "build_box", "10.0.0.4", "::1", "fe80::1"]) expect(ok({ host })).toBe(true);
    expect(SshAccessSchema.parse({ host: "box" })).toEqual({ host: "box", user: null, port: null, container: null });
  });

  test("refuses URLs, option-like values, and shell syntax", () => {
    for (const host of ["", "https://k.example.com", "dev@host", "host:22", "-oProxyCommand=id", "a b", "a;id", "$(id)", "a'b"]) expect(ok({ host })).toBe(false);
    expect(ok({ host: "h", user: "-l" })).toBe(false);
    expect(ok({ host: "h", user: "a;id" })).toBe(false);
    expect(ok({ host: "h", port: 70000 })).toBe(false);
    expect(ok({ host: "h", container: "--privileged" })).toBe(false);
  });

  test("a public URL never implies SSH", () => {
    expect(InstanceSettingsSchema.parse({ mode: "server", public_url: "https://k.example.com" }).ssh_access).toBeNull();
  });
});

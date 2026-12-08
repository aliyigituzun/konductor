import { expect, test } from "bun:test";
import { caddySnippet, launchdPlist, nginxSnippet, parseBind, systemdUnit } from "./setup-server.js";
import { remoteNameFromUrl } from "./connect.js";

test("--bind accepts host, host:port, bare port, and bracketed IPv6", () => {
  expect(parseBind("0.0.0.0:4096")).toEqual({ host: "0.0.0.0", port: 4096 });
  expect(parseBind("127.0.0.1")).toEqual({ host: "127.0.0.1", port: null });
  expect(parseBind("4300")).toEqual({ host: "0.0.0.0", port: 4300 });
  expect(parseBind("[::1]:4096")).toEqual({ host: "::1", port: 4096 });
  expect(() => parseBind("host:99999")).toThrow();
});

test("service files run the headless host and proxies point at loopback", () => {
  expect(systemdUnit(["/usr/local/bin/konductor"], "konductor")).toContain("ExecStart=/usr/local/bin/konductor start --headless");
  expect(launchdPlist(["/usr/local/bin/konductor"])).toContain("<string>--headless</string>");
  expect(caddySnippet("https://k.example.com", 4096)).toContain("reverse_proxy 127.0.0.1:4096");
  expect(nginxSnippet("https://k.example.com", 4096)).toContain("server_name k.example.com;");
});

test("remote names derive from the host", () => {
  expect(remoteNameFromUrl("https://konductor.acme.dev")).toBe("konductor");
  expect(remoteNameFromUrl("https://www.Team.example.com")).toBe("team");
  expect(remoteNameFromUrl("http://127.0.0.1:4096")).toBe("remote");
});

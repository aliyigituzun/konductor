import { describe, expect, test } from "bun:test";
import { JsonRpcConnection, JsonRpcError } from "./jsonrpc.js";
import { FakeProcess } from "./test-helpers.js";

describe("JsonRpcConnection", () => {
  test("correlates responses, dispatches peer requests and notifications", async () => {
    const peer = new FakeProcess([]);
    const notes: string[] = [];
    const unparsed: string[] = [];
    const conn = new JsonRpcConnection(peer.stdin, peer.stdout, {
      onNotification: (method) => notes.push(method),
      onRequest: async (method, params) => {
        if (method === "fail") throw new JsonRpcError(-32000, "nope");
        return { echo: params };
      },
      onUnparsed: (line) => unparsed.push(line),
    });
    peer.onMessage((m) => {
      if (m.method === "add") peer.write({ jsonrpc: "2.0", id: m.id as number, result: 3 });
      if (m.method === "bad") peer.write({ jsonrpc: "2.0", id: m.id as number, error: { code: -1, message: "bad call" } });
    });

    expect(await conn.request<number>("add", [1, 2])).toBe(3);
    await expect(conn.request("bad")).rejects.toThrow("bad call");
    peer.stdout.write("banner text\n");
    peer.write({ jsonrpc: "2.0", method: "ping" });
    peer.write({ jsonrpc: "2.0", id: "r1", method: "echo", params: { a: 1 } });
    peer.write({ jsonrpc: "2.0", id: "r2", method: "fail" });
    await Bun.sleep(5);
    expect(notes).toEqual(["ping"]);
    expect(unparsed).toEqual(["banner text"]);
    expect(peer.received.find((m) => m.id === "r1")).toEqual({ jsonrpc: "2.0", id: "r1", result: { echo: { a: 1 } } });
    expect(peer.received.find((m) => m.id === "r2")).toEqual({ jsonrpc: "2.0", id: "r2", error: { code: -32000, message: "nope" } });

    const pending = conn.request("never");
    peer.exit(0);
    await expect(pending).rejects.toThrow("Connection closed");
  });
});

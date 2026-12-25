import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../server.js";
import type { Backend } from "../types.js";

/**
 * The backend contract: the same tool calls, through the real MCP server, against
 * any `Backend`. Returns a normalized summary so local and remote runs compare equal.
 */
export async function runBackendContract(backend: Backend, projectId: string): Promise<Record<string, unknown>> {
  const server = createMcpServer(backend);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "contract", version: "0.0.0" });
  await client.connect(clientSide);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<{ error: boolean; body: any }> => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as Array<{ text: string }>)[0]!.text;
    return { error: Boolean(result.isError), body: JSON.parse(text) };
  };
  try {
    const tools = (await client.listTools()).tools.map((tool) => tool.name);
    const run = await call("get_run_context");
    const update = await call("write_update", { message: "contract hello", subject: "agent", action: "success" });
    const missing = await client.callTool({ name: "write_update", arguments: {} });
    const status = await call("get_current_status");
    const context = await call("get_project_context");
    const pack = await call("get_prompt_pack", { id: "no-such-pack" });
    const todo = await call("create_todo", { title: "Ship remote" });
    const closed = await call("update_todo", { id: todo.body.todo.id, status: "done" });
    const checked = await call("create_todo", { title: "Restyle login", requires_manual_check: true });
    const checkedDone = await call("update_todo", { id: checked.body.todo.id, status: "done" });
    const checkedNoNotes = await call("update_todo", { id: checked.body.todo.id, status: "awaiting_check" });
    const checkedAwaiting = await call("update_todo", { id: checked.body.todo.id, status: "awaiting_check", check_notes: "Look at the login page on mobile." });
    const checkedUnflag = await call("update_todo", { id: checked.body.todo.id, requires_manual_check: false });
    const decision = await call("create_decision", {
      title: "Pick transport", question: "Which one?", impact: "low", options: [{ title: "Alpha" }, { title: "Beta" }],
    });
    const open = await call("list_decisions", { status: "open" });
    const resolved = await call("resolve_decision", { id: decision.body.decision.id, option_id: "beta" });
    const snapshot = { ...status.body.status, status: { ...status.body.status.status, summary: "Contract snapshot." } };
    const written = await call("write_status", { payload: snapshot });
    const invalid = await call("write_status", { payload: { nope: true } });
    const assets = await call("get_asset_context");
    const memory = await call("memory_write", { kind: "fact", title: "Remote works", body: "Both backends agree." });
    const search = await call("memory_search", { query: "Remote" });
    const forgot = await call("memory_forget", { id: memory.body.entry?.id ?? "missing" });
    const unknown = await client.callTool({ name: "no_such_tool", arguments: {} });
    return {
      tools,
      run_context: run.body,
      update: { error: update.error, success: update.body.success, has_id: typeof update.body.id === "string" },
      missing_message: (missing.content as Array<{ text: string }>)[0]!.text,
      status_project: status.body.status.project.id === projectId,
      context_keys: Object.keys(context.body).sort(),
      pack: [pack.error, pack.body.error],
      recent_has_hello: status.body.recent_updates.some((entry: { message: string }) => entry.message === "contract hello"),
      todo: [todo.error, todo.body.todo.id, todo.body.todo.status],
      closed: [closed.error, closed.body.todo.status],
      manual_check: [
        checkedDone.error, checkedNoNotes.error, checkedUnflag.error,
        checkedAwaiting.error, checkedAwaiting.body.todo.status, checkedAwaiting.body.todo.check_notes,
      ],
      decision: [decision.error, decision.body.decision.options.map((option: { id: string }) => option.id)],
      open_count: open.body.decisions.length,
      resolved: [resolved.error, resolved.body.decision.status, resolved.body.decision.outcome.option_id],
      written: [written.error, written.body.success, written.body.reported_at === snapshot.report.reported_at],
      invalid: [invalid.error, invalid.body.error],
      assets: [assets.error, assets.body.error],
      memory: [memory.error, memory.body.entry?.title, search.body.entries?.length, forgot.error],
      unknown: [unknown.isError, (unknown.content as Array<{ text: string }>)[0]!.text],
    };
  } finally {
    await client.close();
    await server.close();
  }
}

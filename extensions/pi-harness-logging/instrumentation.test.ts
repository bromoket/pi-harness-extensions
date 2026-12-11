import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import clipboardRoute, { NATIVE_IMAGE_SHORTCUT } from "../pi-clipboard-route/index.ts";
import requiredTools from "../pi-required-tools/index.ts";
import processSafety from "../pi-process-safety/index.ts";
import { installContextPolicy } from "../pi-context-policy/index.ts";

const roots: string[] = [];
let saved: string | undefined;
afterEach(() => { if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = saved; for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true }); });
function harness() {
    const dir = mkdtempSync(join(tmpdir(), "log-boundaries-")); roots.push(dir);
    saved = process.env.PI_CODING_AGENT_DIR; process.env.PI_CODING_AGENT_DIR = dir;
    const handlers = new Map<string, Function[]>();
    // Dispatch to every handler for an event in registration order, as Pi does.
    const hooks = { get: (key: string) => handlers.has(key) ? (...args: unknown[]) => { let result: any; for (const fn of handlers.get(key)!) result = fn(...args) ?? result; return result; } : undefined };
    const pi: any = { on: (key: string, fn: Function) => handlers.set(key, [...handlers.get(key) ?? [], fn]), registerCommand() {}, appendEntry() {} };
    const ctx: any = { sessionManager: { getSessionId: () => "synthetic-session" }, ui: { notify() {} } };
    const records = () => existsSync(join(dir, "logs")) ? readdirSync(join(dir, "logs")).filter(name => name.endsWith(".jsonl")).flatMap(name => readFileSync(join(dir, "logs", name), "utf8").trim().split("\n").map(line => JSON.parse(line))) : [];
    return { dir, pi, ctx, hooks, records };
}

test("clipboard observation aggregates routes only at lifecycle boundary, with no key or image data", async () => {
    const h = harness(); let input: Function = () => {}; h.ctx.ui.onTerminalInput = (fn: Function) => { input = fn; return () => {}; };
    clipboardRoute(h.pi, { hasImage: () => true });
    await h.hooks.get("session_start")!({}, h.ctx);
    const before = h.records().length;
    for (let i = 0; i < 100; i++) expect(input("SENSITIVE-TYPED-TEXT")).toBeUndefined();
    expect(input("\x1b[118;5u")).toEqual({ data: NATIVE_IMAGE_SHORTCUT });
    expect(input("\x1b[118;5:3u")).toBeUndefined();
    expect(h.records().length).toBe(before);
    await h.hooks.get("session_shutdown")!({}, h.ctx);
    expect(h.records().find(r => r.event === "routes.summary")?.fields.routedImages).toBe(1);
    expect(JSON.stringify(h.records())).not.toContain("SENSITIVE-TYPED-TEXT");
});

test("required-tools logging observes reconciliation without changing exclusions", () => {
    const h = harness(); let active: string[] = ["read"];
    h.pi.getAllTools = () => [{ name: "read" }, { name: "subagent" }, { name: "bg_wait", exposure: "hidden" }];
    h.pi.getActiveTools = () => active; h.pi.setActiveTools = (next: string[]) => { active = next; };
    requiredTools(h.pi); h.hooks.get("session_start")!({}, h.ctx);
    expect(active).toEqual(["read", "subagent"]);
    expect(h.records().find(r => r.event === "tools.reconciled")?.fields.added).toEqual(["subagent"]);
});

test("process safety logs decision identity rather than raw shell command", () => {
    const h = harness(); processSafety(h.pi);
    const result = h.hooks.get("tool_call")!({ toolName: "bash", toolCallId: "call-one", input: { command: `kill -TERM ${process.pid} # PRIVATE-COMMAND-TEXT` } });
    expect(result.block).toBe(true);
    expect(h.records().some(r => r.event === "termination.blocked")).toBe(true);
    expect(JSON.stringify(h.records())).not.toContain("PRIVATE-COMMAND-TEXT");
});

test("context policy logs binds and Bad Request metadata without messages or credentials", async () => {
    const h = harness();
    h.ctx.model = { provider: "openai-codex", id: "model", contextWindow: 1000000, maxTokens: 1000 };
    h.ctx.modelRegistry = { find: () => ({ contextWindow: 1000000 }) };
    h.pi.setModel = async (model: unknown) => { h.ctx.model = model; return true; };
    await installContextPolicy(h.pi, h.dir);
    await h.hooks.get("session_start")!({}, h.ctx);
    h.hooks.get("before_provider_request")!({ payload: { input: [{ content: "PRIVATE-PROMPT" }] } }, h.ctx);
    h.hooks.get("message_end")!({ message: { role: "assistant", provider: "openai-codex", model: "model", stopReason: "error", errorMessage: "Bad Request PRIVATE-ERROR" } }, h.ctx);
    expect(h.records().some(r => r.event === "context.bound")).toBe(true);
    expect(h.records().some(r => r.event === "request.bad_request")).toBe(true);
    expect(JSON.stringify(h.records())).not.toContain("PRIVATE-");
});

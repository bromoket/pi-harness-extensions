import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { installContextPolicy } from "./index.ts";
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
test("Bad Request receipts keep bounded metadata, never request contents/credentials or transform results", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-request-receipt-")); roots.push(root);
    const handlers = new Map<string, Function[]>(), receipts: any[] = [];
    // Every handler for an event, in registration order, as Pi dispatches them.
    const hooks = { get: (name: string) => (handlers.get(name) ? (...args: unknown[]) => { let result: unknown; for (const fn of handlers.get(name)!) result = fn(...args) ?? result; return result; } : undefined) };
    const pi: any = { on: (name: string, fn: Function) => handlers.set(name, [...handlers.get(name) ?? [], fn]), registerCommand() {}, appendEntry: (type: string, data: any) => receipts.push({ type, data }) };
    await installContextPolicy(pi, root);
    expect(typeof hooks.get("before_provider_request")).toBe("function");
    const ctx: any = { model: { provider: "openai-codex", id: "gpt-6.1-sol" }, sessionManager: { getSessionId: () => "one" } };
    const payload = { model: "gpt-6.1-sol", stream: true, headers: { Authorization: "SECRET-BEARER" },
        input: [{ role: "user", content: [{ type: "input_text", text: "SECRET-PROMPT" }, { type: "input_image", image_url: "SECRET-IMAGE" }] }],
        tools: [{ type: "function", name: "read", parameters: { secret: "SECRET-SCHEMA" } }, { type: "function", name: "read" }] };
    const before = JSON.stringify(payload);
    expect(await hooks.get("before_provider_request")!({ payload }, ctx)).toBeUndefined();
    const message = { role: "assistant", provider: "openai-codex", model: "gpt-6.1-sol", stopReason: "error", errorMessage: '{"detail":"Bad Request"}' };
    expect(await hooks.get("message_end")!({ message }, ctx)).toBeUndefined();
    expect(JSON.stringify(payload)).toBe(before);
    expect(receipts).toHaveLength(1);
    expect(receipts[0].type).toBe("pi-request-failure");
    expect(receipts[0].data.latestObserved.summary).toMatchObject({ inputMessages: 1, images: 1, textChars: 13, toolDefinitions: 2, duplicateToolNames: ["read"] });
    expect(JSON.stringify(receipts)).not.toContain("SECRET");
    ctx.model = { provider: "openai-codex", id: "gpt-6.1-terra" };
    await hooks.get("message_end")!({ message: { ...message, model: "gpt-6.1-terra" } }, ctx);
    expect(receipts[1].data.latestObserved).toBeUndefined();
    expect(() => hooks.get("before_provider_request")!({ payload: { get input() { throw Error("unreadable payload"); } } }, ctx)).not.toThrow();
    pi.appendEntry = () => { throw Error("disk full"); };
    expect(() => hooks.get("message_end")!({ message }, ctx)).not.toThrow();
});

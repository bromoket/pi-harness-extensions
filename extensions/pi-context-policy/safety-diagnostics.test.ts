import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { installContextPolicy } from "./index.ts";
import { isProviderSafetyBlock, terminalSafetyBlock } from "./provider-failure.ts";
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

function harness() {
    const hooks = new Map<string, Function[]>(), receipts: any[] = [];
    const pi: any = { on: (name: string, fn: Function) => hooks.set(name, [...hooks.get(name) ?? [], fn]), registerCommand() {}, appendEntry: (type: string, data: unknown) => receipts.push({ type, data }) };
    // Pi's chained message_end: each handler sees the replacement returned so far.
    const messageEnd = async (message: any, ctx: any) => {
        let current = message;
        for (const fn of hooks.get("message_end") ?? []) current = (await fn({ message: current }, ctx))?.message ?? current;
        return current;
    };
    return { pi, hooks, receipts, messageEnd };
}

test("provider safety blocks keep allowlisted evidence, then become terminal with the original diagnostic retained", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-safety-receipt-")); roots.push(root);
    const { pi, hooks, receipts, messageEnd } = harness();
    await installContextPolicy(pi, root);
    const ctx: any = { model: { provider: "openai-codex", id: "gpt-6.1-sol" }, sessionManager: { getSessionId: () => "receipt-session" } };
    const message = { role: "assistant", provider: "openai-codex", model: "gpt-6.1-sol", stopReason: "error", responseId: "resp_safety_fixture",
        errorMessage: "Codex error: This request was blocked by our safety systems. Reason: Potentially unintended activity. PRIVATE-ERROR" };
    const original = JSON.stringify(message);
    expect(hooks.get("provider_stream_event")![0]!({ provider: message.provider, model: message.model, api: "openai-codex-responses", data: {
        type: "error", code: "safety_block", request_id: "req_fixture", message: message.errorMessage, headers: { Authorization: "SECRET" }, payload: "PRIVATE-PROMPT",
    } }, ctx)).toBeUndefined();
    const shown = await messageEnd(message, ctx);
    expect(receipts).toHaveLength(1);
    expect(receipts[0].data).toMatchObject({ category: "safety_block", provider: message.provider, model: message.model, responseId: "resp_safety_fixture",
        streamFailure: { type: "error", code: "safety_block", requestId: "req_fixture" } });
    expect(JSON.stringify(message)).toBe(original);
    expect(JSON.stringify(receipts)).not.toMatch(/PRIVATE|SECRET/);
    expect(shown.harnessOriginalErrorMessage).toBe(message.errorMessage);
    expect(isProviderSafetyBlock(shown.errorMessage)).toBe(true);
    expect(hooks.has("before_provider_headers")).toBe(false);
    // Idempotent: a replayed replacement is not wrapped twice.
    expect(terminalSafetyBlock(shown)).toBeUndefined();
});

test("non-denial failures pass through unchanged", () => {
    for (const errorMessage of ["HTTP 503 service unavailable", "HTTP 429 rate limit", "HTTP 401 unauthorized client"])
        expect(terminalSafetyBlock({ role: "assistant", stopReason: "error", errorMessage })).toBeUndefined();
    expect(terminalSafetyBlock({ role: "assistant", stopReason: "stop", errorMessage: "content-blocked" })).toBeUndefined();
});

/** The installed host, whatever its version; never a pinned dev copy. */
function installedPiAi(): string | undefined {
    const root = process.env.PI_RUNTIME_NODE_MODULES ?? join(process.env.BUN_INSTALL ?? join(homedir(), ".bun"), "install/global/node_modules");
    const path = join(root, "@earendil-works/pi-ai/dist/compat.js");
    return existsSync(path) ? path : undefined;
}

test.skipIf(!installedPiAi())("the installed Pi session retry classifier treats every replacement as terminal", async () => {
    const { isRetryableAssistantError } = await import(pathToFileURL(installedPiAi()!).href);
    for (const errorMessage of [
        'HTTP 400: {"code":"content-blocked","message":"content-blocked"}',
        "HTTP 429 token rate limit: content_blocked",
        "HTTP 503 upstream request failed: content-blocked",
        "HTTP 503: This request was blocked by our safety systems.",
    ]) {
        const replaced = terminalSafetyBlock({ role: "assistant", stopReason: "error", errorMessage })!;
        expect(replaced.harnessOriginalErrorMessage).toBe(errorMessage);
        expect(isRetryableAssistantError(replaced)).toBe(false);
    }
    // Control: the classifier still retries genuine transient failures.
    expect(isRetryableAssistantError({ stopReason: "error", errorMessage: "HTTP 503 service unavailable" })).toBe(true);
});

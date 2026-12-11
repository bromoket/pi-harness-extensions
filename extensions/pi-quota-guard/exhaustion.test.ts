import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRetryableAssistantError, retryAssistantCall } from "@earendil-works/pi-ai/compat";
import createQuotaGuard from "./index.ts";
import { loadSchedules } from "./panels.ts";
import type { s_provider_id, s_quota } from "./providers.ts";
const NOW = Date.parse("2026-11-16T21:00:00Z");
const disposals: Array<() => Promise<void>> = [];
afterEach(async () => { for (const fn of disposals.splice(0)) await fn(); });

async function harness() {
    const root = mkdtempSync(join(tmpdir(), "quota-exhaustion-"));
    const handlers = new Map<string, Function>();
    const commands = new Map<string, { handler: Function }>();
    let clock = NOW;
    let reset = NOW / 1000 + 3600;
    let used = 100;
    let unavailable: string | undefined;
    let observationAge = 0;
    const ctx = { model: { provider: "commandcode", id: "deepseek/deepseek-v4.1-flash" },
        isIdle: () => true, sessionManager: { getSessionId: () => "synthetic-session", getBranch: () => [] },
        ui: { setStatus() {}, notify() {} } };
    const log: string[] = [];
    createQuotaGuard({ on: (name: string, fn: Function) => handlers.set(name, fn), registerCommand: (name: string, command: { handler: Function }) => commands.set(name, command), appendEntry() {} }, {
        agentDir: root, env: {}, now: () => clock, log: (_level, event) => log.push(event),
        fetchQuotas: async () => Object.fromEntries((["commandcode", "claude", "chatgpt"] as const).map(provider => [provider, {
            provider, label: provider === "commandcode" ? "Command Code" : provider,
            fetchedAt: clock, observedAt: clock - observationAge, ...(unavailable ? { unavailable } : {}),
            windows: provider === "commandcode" ? [
                { id: "5h", label: "5h", usedPct: used, resetAt: reset },
                { id: "7d", label: "7d", usedPct: 20, resetAt: reset + 86400 },
                { id: "1mo", label: "1mo", usedPct: 30, resetAt: reset + 2 * 86400 },
            ] : [],
        }])) as Record<s_provider_id, s_quota>,
        setTimer: () => ({}), clearTimer() {},
    });
    const emit = (name: string, payload: unknown = {}) => handlers.get(name)?.(payload, ctx);
    await emit("session_start");
    disposals.push(async () => { await emit("session_shutdown"); rmSync(root, { recursive: true, force: true }); });
    const failure = (errorMessage = "HTTP 429: subscription credits exhausted; rate limit reached") => ({
        role: "assistant" as const, provider: ctx.model.provider, model: ctx.model.id,
        stopReason: "error" as const, errorMessage, content: [], timestamp: clock,
    });
    return { root, ctx, log, emit, failure, commands, async update(options: { used?: number; reset?: number; unavailable?: string; observationAge?: number }) {
        clock += 31000; if (options.used !== undefined) used = options.used;
        if (options.reset !== undefined) reset = options.reset;
        unavailable = options.unavailable;
        observationAge = options.observationAge ?? 0;
    } };
}

test("confirmed subscription exhaustion is terminal despite raw retryable HTTP429 wording", async () => {
    const h = await harness(); const original = h.failure();
    const result = await h.emit("message_end", { message: original });
    expect(isRetryableAssistantError(original as never)).toBe(true); // failing control in installed native classifier
    expect(isRetryableAssistantError(result.message as never)).toBe(false);
    expect(result.message.harnessOriginalQuotaErrorMessage).toBe(original.errorMessage);
    expect(result.message.errorMessage).toContain("subscription quota exhausted");
    expect(result.message.errorMessage).toContain("100.0% used");
    expect(result.message.content).toEqual(original.content);
});

test("installed native retry loop makes one guarded attempt, while the raw control consumes its retry budget", async () => {
    const h = await harness();
    const policy = { enabled: true, maxRetries: 3, baseDelayMs: 0 };
    let rawCalls = 0;
    await retryAssistantCall(async () => { rawCalls++; return h.failure() as never; }, policy, undefined);
    expect(rawCalls).toBe(4);
    let guardedCalls = 0;
    const result = await retryAssistantCall(async () => {
        guardedCalls++;
        const original = h.failure();
        return (await h.emit("message_end", { message: original })).message as never;
    }, policy, undefined);
    expect(guardedCalls).toBe(1);
    expect(result.stopReason).toBe("error");
    expect(loadSchedules(h.root).filter(s => s.automatic)).toHaveLength(1);
});

test("model switch cancels the old schedule and permits a new owned notice", async () => {
    const h = await harness(); await h.emit("message_end", { message: h.failure() });
    h.ctx.model.id = "another-model";
    await h.emit("model_select");
    expect(loadSchedules(h.root).filter(s => s.automatic)).toHaveLength(0);
    const result = await h.emit("message_end", { message: h.failure() });
    expect(result.message.errorMessage).toContain("✦ Command Code");
    expect(loadSchedules(h.root).filter(s => s.automatic)).toHaveLength(1);
});

test("duplicate exhaustion does not silently re-arm an automatic continuation after manual cancel", async () => {
    const h = await harness(); await h.emit("message_end", { message: h.failure() });
    await h.commands.get("quota")?.handler("cancel", h.ctx);
    expect(loadSchedules(h.root).filter(s => s.automatic)).toHaveLength(0);
    await h.emit("message_end", { message: h.failure() });
    expect(loadSchedules(h.root).filter(s => s.automatic)).toHaveLength(0);
    await h.update({ reset: NOW / 1000 + 7200 });
    await h.emit("message_end", { message: h.failure() });
    expect(loadSchedules(h.root).filter(s => s.automatic)).toHaveLength(1);
});

test("the same reset event gets one detailed banner and one stable automatic schedule", async () => {
    const h = await harness(); const first = await h.emit("message_end", { message: h.failure() });
    expect(first.message.errorMessage).toContain("Auto-continue armed");
    const schedule = loadSchedules(h.root).find(s => s.automatic);
    expect(schedule).toBeDefined();
    if (!schedule) throw new Error("missing expected automatic schedule");
    for (let i = 0; i < 4; i++) {
        const result = await h.emit("message_end", { message: h.failure() });
        expect(result.message.errorMessage).not.toContain("Auto-continue armed");
        expect(result.message.errorMessage).not.toContain("✦ Command Code");
        expect(result.message.harnessOriginalQuotaErrorMessage).toBe(h.failure().errorMessage);
        expect(isRetryableAssistantError(result.message as never)).toBe(false);
        expect(loadSchedules(h.root).filter(s => s.automatic)).toEqual([schedule]);
    }
});

test("processing an already owned quota diagnostic is idempotent", async () => {
    const h = await harness(); const first = await h.emit("message_end", { message: h.failure() });
    const again = await h.emit("message_end", { message: first.message });
    expect(again).toBeUndefined();
});

test("a later blocking reset gets a new detailed notice without recreating its schedule", async () => {
    const h = await harness(); await h.emit("message_end", { message: h.failure() });
    await h.update({ reset: NOW / 1000 + 7200 });
    const later = await h.emit("message_end", { message: h.failure() });
    expect(later.message.errorMessage).toContain("✦ Command Code");
    expect(loadSchedules(h.root).filter(s => s.automatic)).toHaveLength(1);
});

test("a stale exhausted observation does not turn a transient throttle into terminal subscription exhaustion", async () => {
    const h = await harness(); await h.update({ observationAge: 120000 });
    const result = await h.emit("message_end", { message: h.failure("HTTP 429 rate limit; please retry your request") });
    expect(isRetryableAssistantError(result.message as never)).toBe(true);
    expect(result.message.errorMessage).not.toContain("subscription quota exhausted");
    expect(loadSchedules(h.root).filter(s => s.automatic)).toHaveLength(0);
});

test("healthy quota with an ordinary transient throttle remains retryable", async () => {
    const h = await harness(); await h.update({ used: 20 });
    const original = h.failure("HTTP 429 rate limit; please retry your request");
    const result = await h.emit("message_end", { message: original });
    expect(isRetryableAssistantError(result.message as never)).toBe(true);
    expect(result.message.errorMessage).not.toContain("subscription quota exhausted");
    expect(loadSchedules(h.root).filter(s => s.automatic)).toHaveLength(0);
});

test("explicit exhaustion without a verified reset stops retries but does not invent a schedule", async () => {
    const h = await harness(); await h.update({ unavailable: "HTTP 503" });
    const first = await h.emit("message_end", { message: h.failure("HTTP 429: subscription quota exhausted") });
    expect(isRetryableAssistantError(first.message as never)).toBe(false);
    expect(first.message.errorMessage).toContain("No safe reset reported");
    expect(loadSchedules(h.root).filter(s => s.automatic)).toHaveLength(0);
});

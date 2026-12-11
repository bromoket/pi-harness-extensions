import { afterEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import createQuotaGuard from "./index.ts";
import { loadSchedules, saveSchedules, schedulesPath, type s_schedule } from "./panels.ts";
import { writeIdentity } from "./providers.ts";
import type { s_provider_id, s_quota } from "./providers.ts";
const NOW = Date.parse("2026-11-04T12:00:00Z");
const roots: string[] = [], cleanup: Function[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0)) await fn(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
// Canonical root: macOS temp dirs live under /var, a symlink to /private/var, and state paths are canonical.
function temporary() { const root = realpathSync(mkdtempSync(join(tmpdir(), "quota-followup-B-"))); roots.push(root); return root; }
function harness(root = temporary()) {
    let clock = NOW;
    const handlers: Record<string, Function> = {}, commands: Record<string, any> = {}, requests: string[][] = [];
    const timers: any[] = [], notifications: string[] = [], sent: string[] = [];
    const source = Object.fromEntries((["commandcode", "claude", "chatgpt"] as const).map(provider => [provider, {
        provider, label: provider === "chatgpt" ? "ChatGPT" : provider === "claude" ? "Claude" : "Command Code", fetchedAt: NOW,
        windows: provider === "chatgpt" ? [{ id: "5h", label: "5h", usedPct: 39, resetAt: NOW / 1000 + 60 }, { id: "7d", label: "7d", usedPct: 10, resetAt: NOW / 1000 + 120 }] : [],
        ...(provider === "claude" ? { unavailable: "HTTP 429" } : {}),
    }])) as Record<s_provider_id, s_quota>;
    const ctx: any = { model: { provider: "openai-codex", id: "gpt-6.1-sol" }, isIdle: () => true,
        sessionManager: { getSessionId: () => "one", getBranch: () => [] }, ui: { setStatus() {}, notify: (text: string) => notifications.push(text) } };
    createQuotaGuard({ on: (name: string, fn: Function) => handlers[name] = fn, registerCommand: (name: string, value: any) => commands[name] = value,
        appendEntry() {}, sendUserMessage: (text: string) => sent.push(text) }, {
        agentDir: root, env: {}, now: () => clock,
        fetchQuotas: async (ids?: readonly s_provider_id[]) => { requests.push(ids ? [...ids] : ["all"]); const fresh = structuredClone(source); for (const q of Object.values(fresh)) q.fetchedAt = clock; return fresh; },
        setTimer: (callback: () => any, ms: number) => { const timer = { callback, at: clock + ms, cleared: false }; timers.push(timer); return timer; },
        clearTimer: (timer: any) => timer.cleared = true,
    } as any);
    const emit = (name: string, event: any = {}) => handlers[name]?.(name === "message_end" && event.message?.role === "assistant"
        ? { ...event, message: { provider: ctx.model.provider, model: ctx.model.id, ...event.message } } : event, ctx);
    cleanup.push(() => emit("session_shutdown"));
    return { root, source, ctx, requests, commands, notifications, sent, emit,
        async advance(ms: number) { clock += ms; for (const timer of [...timers]) if (!timer.cleared && timer.at <= clock) { timer.cleared = true; await timer.callback(); } } };
}
const error = () => ({ message: { role: "assistant", stopReason: "error", errorMessage: "The ChatGPT user has reached their Subscription Sharing usage limit." } });
test("FIRST exhaustion refreshes only selected provider from old healthy cache and arms effective reset+60", async () => {
    const run = harness(); await run.emit("session_start");
    run.source.chatgpt.windows.forEach(w => w.usedPct = 100); run.source.chatgpt.resets = 1;
    const result = await run.emit("message_end", error());
    expect(result?.message.errorMessage).toContain("100.0% used");
    expect(result?.message.errorMessage).toContain("Auto-continue armed");
    expect(loadSchedules(run.root).find(x => x.automatic)?.at).toBe(NOW / 1000 + 180);
    expect(run.requests).toEqual([["commandcode", "claude", "chatgpt"], ["chatgpt"]]);
    await run.emit("message_end", error()); expect(run.requests).toHaveLength(2);
    expect(loadSchedules(run.root).filter(x => x.automatic)).toHaveLength(1);
});
test("cold no-window cache still yields owned informative FIRST exhaustion and safe live schedule", async () => {
    const run = harness(); run.source.chatgpt.windows = []; await run.emit("session_start");
    run.source.chatgpt.windows = [{ id: "5h", label: "5h", usedPct: 100, resetAt: NOW / 1000 + 60 }, { id: "7d", label: "7d", usedPct: 10 }];
    const result = await run.emit("message_end", error());
    expect(result?.message.errorMessage).toContain("ChatGPT — subscription quota exhausted");
    expect(result?.message.errorMessage).toContain("Original diagnostic");
    expect(loadSchedules(run.root).find(x => x.automatic)?.at).toBe(NOW / 1000 + 120);
});
test("known first error without any quota map still gets owned live diagnostic", async () => {
    const run = harness(); run.source.chatgpt.windows[0]!.usedPct = 100;
    const result = await run.emit("message_end", error());
    expect(result?.message.errorMessage).toContain("ChatGPT — subscription quota exhausted");
    expect(run.requests).toEqual([["chatgpt"]]); expect(loadSchedules(run.root).filter(x => x.automatic)).toHaveLength(1);
});
test("failed selected refresh respects backoff; next normal poll reevaluates pending exhaustion", async () => {
    const run = harness(); await run.emit("session_start");
    run.source.chatgpt.windows = []; run.source.chatgpt.unavailable = "HTTP 429";
    const result = await run.emit("message_end", error());
    expect(result?.message.errorMessage).toContain("HTTP 429");
    expect(result?.message.errorMessage).not.toContain("subscription quota exhausted"); expect(loadSchedules(run.root)).toHaveLength(0);
    await run.emit("message_end", error()); expect(run.requests).toHaveLength(2);
    delete run.source.chatgpt.unavailable;
    run.source.chatgpt.windows = [{ id: "5h", label: "5h", usedPct: 100, resetAt: NOW / 1000 + 180 }, { id: "7d", label: "7d", usedPct: 1 }];
    await run.advance(30_001); expect(loadSchedules(run.root).find(x => x.automatic)?.at).toBe(NOW / 1000 + 240);
});
test("transient rate-limit error with healthy fresh windows is reported, not confirmed exhausted", async () => {
    const run = harness(); await run.emit("session_start");
    const result = await run.emit("message_end", { message: { role: "assistant", stopReason: "error", errorMessage: "rate limit: retry this request" } });
    expect(result?.message.errorMessage).toContain("provider limit reported");
    expect(result?.message.errorMessage).not.toContain("subscription quota exhausted");
    expect(result?.message.errorMessage).toContain("Original diagnostic: rate limit: retry this request");
    expect(loadSchedules(run.root)).toHaveLength(0);
    run.source.chatgpt.windows[0]!.usedPct = 100; await run.advance(30_001);
    expect(loadSchedules(run.root)).toHaveLength(0);
});
test("manual model switch clears pending exhaustion before a later successful quota poll", async () => {
    const run = harness(); await run.emit("session_start");
    run.source.chatgpt.windows = []; run.source.chatgpt.unavailable = "HTTP 429";
    await run.emit("message_end", error()); run.ctx.model.id = "another"; await run.emit("model_select");
    delete run.source.chatgpt.unavailable; run.source.chatgpt.windows = [{ id: "5h", label: "5h", usedPct: 100, resetAt: NOW / 1000 + 180 }];
    await run.advance(30_001); expect(loadSchedules(run.root).filter(x => x.automatic)).toHaveLength(0);
});
function instances() {
    const base = temporary(), canonical = join(base, "agent"), first = join(base, "instance-a"), second = join(base, "instance-b");
    mkdirSync(canonical);
    writeFileSync(join(canonical, "quota-schedules.json"), JSON.stringify({ version: 2, schedules: [] }));
    for (const root of [first, second]) {
        mkdirSync(root); writeFileSync(join(root, "pi-profile.json"), JSON.stringify({ profile: "general", source: "global", agentDir: canonical }));
        symlinkSync(join(canonical, "quota-schedules.json"), join(root, "quota-schedules.json"));
    }
    return { base, canonical, first, second };
}
test("two distinct instance projections share canonical schedule file/lock and preserve aliases", () => {
    const { canonical, first, second } = instances();
    expect(schedulesPath(first)).toBe(join(canonical, "quota-schedules.json")); expect(schedulesPath(second)).toBe(schedulesPath(first));
    const a: s_schedule = { id: "a", provider: "any", kind: "message", at: NOW / 1000 + 60, sessionId: "a", note: "hello" };
    const b: s_schedule = { ...a, id: "b", sessionId: "b" };
    expect(saveSchedules(first, [a], "a")).toBe(true); expect(saveSchedules(second, [b], "b")).toBe(true);
    expect(loadSchedules(first).map(x => x.id).sort()).toEqual(["a", "b"]);
    expect(lstatSync(join(first, "quota-schedules.json")).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(second, "quota-schedules.json")).isSymbolicLink()).toBe(true);
    writeFileSync(`${schedulesPath(first)}.lock`, String(process.pid));
    expect(saveSchedules(second, [], "b")).toBe(false); rmSync(`${schedulesPath(first)}.lock`);
    expect(saveSchedules(first, [], "a", a)).toBe(true); expect(saveSchedules(second, [], "a", a)).toBe(false);
    rmSync(first, { recursive: true }); mkdirSync(first);
    writeFileSync(join(first, "pi-profile.json"), JSON.stringify({ profile: "general", source: "global", agentDir: canonical }));
    symlinkSync(join(canonical, "quota-schedules.json"), join(first, "quota-schedules.json"));
    expect(loadSchedules(first).map(x => x.id)).toEqual(["b"]);
});
test("production guard advisories/identities persist in declared agentDir, not disposable resources", async () => {
    const { canonical, first, second } = instances();
    const run = harness(first); await run.emit("session_start");
    await run.emit("after_provider_response", { headers: { "anthropic-ratelimit-unified-5h-utilization": "0.4" } });
    // Switch only the header provider context for the actual response hook.
    run.ctx.model.provider = "claude-bridge"; await run.emit("after_provider_response", { headers: { "anthropic-ratelimit-unified-5h-utilization": "0.4" } });
    writeIdentity(first, { chatgpt: { accountId: "fixture-account" } });
    for (const name of ["quota-live.json", "quota-snapshots.json", "quota-identities.json"]) {
        expect(existsSync(join(canonical, name))).toBe(true); expect(existsSync(join(first, name))).toBe(false);
    }
    expect(JSON.parse(readFileSync(join(canonical, "quota-snapshots.json"), "utf8")).snapshots.claude.windows[0].usedPct).toBe(40);
    await run.commands.schedule.handler("message 1m durable", run.ctx);
    expect(lstatSync(join(first, "quota-schedules.json")).isSymbolicLink()).toBe(true);
    await run.emit("session_shutdown"); rmSync(first, { recursive: true });
    const resumed = harness(second); await resumed.emit("session_start");
    expect(loadSchedules(second).some(x => x.note === "durable")).toBe(true);
    await resumed.advance(61_000); expect(resumed.sent).toEqual(["durable"]);
});
test("active guard retains canonical persistence after resource instance removal", async () => {
    const { first, second } = instances(); const run = harness(first); await run.emit("session_start");
    await run.commands.schedule.handler("message 1m retained", run.ctx); rmSync(first, { recursive: true });
    await run.advance(61_000); expect(run.sent).toEqual(["retained"]); expect(loadSchedules(second)).toHaveLength(0);
});
test("native startup binding emits session_start only; same-model selection is suppressed", async () => {
    const { AgentSession } = await import("@earendil-works/pi-coding-agent");
    const events: any[] = [], methods = AgentSession.prototype as any;
    const receiver = { _sessionStartEvent: { type: "session_start", reason: "startup" },
        _extensionRunner: { emit: async (event: any) => events.push(event), reportUnhandledMcpServers() {} },
        _applyExtensionBindings() {}, async extendResourcesFromExtensions() {} };
    await methods.bindExtensions.call(receiver, {}); expect(events.map(event => event.type)).toEqual(["session_start"]);
    const previous = { provider: "openai-codex", id: "same" };
    await methods._emitModelSelect.call(receiver, { ...previous }, previous, "set"); expect(events).toHaveLength(1);
    await methods._emitModelSelect.call(receiver, { ...previous, id: "different" }, previous, "set");
    expect(events.map(event => event.type)).toEqual(["session_start", "model_select"]);
});
test("metadata must be regular/validated; normal direct-Pi directories retain local state", () => {
    const root = temporary(), other = temporary();
    for (const metadata of [{ agentDir: other }, { profile: "general", source: "global", agentDir: "relative" }, { profile: "general", source: "unexpected", agentDir: other }]) {
        writeFileSync(join(root, "pi-profile.json"), JSON.stringify(metadata)); expect(schedulesPath(root)).toBe(join(root, "quota-schedules.json"));
    }
    rmSync(join(root, "pi-profile.json")); expect(schedulesPath(root)).toBe(join(root, "quota-schedules.json"));
});

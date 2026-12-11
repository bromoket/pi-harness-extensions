import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import createQuotaGuard from "./index";
import { loadSchedules, mutateSchedules, parseScheduleArgs } from "./panels";
import type { s_provider_id, s_quota } from "./providers";

const NOW = Date.parse("2026-11-03T00:00:00Z");
const roots: string[] = [], cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0)) await close(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function rig(root?: string, session = "human", extra: Record<string, unknown> = {}) {
    root ??= mkdtempSync(join(tmpdir(), "quota-reset-flood-")); roots.push(root);
    let clock = NOW, reads = 0, used = 0, weeklyUsed = 90, reset = NOW / 1000 + 18000, failed = false;
    let wait: Promise<void> | undefined;
    const handlers: Record<string, Function> = {}, commands: Record<string, any> = {}, entries: any[] = [], notices: string[] = [], sent: string[] = [];
    const timers: Array<{ callback: () => any; at: number; cleared: boolean }> = [];
    const source = () => Object.fromEntries((["commandcode", "claude", "chatgpt"] as const).map(provider => [provider, {
        provider, label: provider, windows: provider === "chatgpt" ? [{ id: "5h", label: "5h", usedPct: used, resetAt: reset }, { id: "7d", label: "7d", usedPct: weeklyUsed, resetAt: NOW / 1000 + 7 * 86400 }] : [],
        fetchedAt: clock, ...(failed ? { unavailable: "HTTP 429" } : {}),
    }])) as Record<s_provider_id, s_quota>;
    const ctx: any = { model: { provider: "openai-codex", id: "test" }, hasUI: true, isIdle: () => true,
        sessionManager: { getSessionId: () => session, getBranch: () => entries, getEntries: () => entries }, ui: { notify: (s: string) => notices.push(s), setStatus() {} } };
    createQuotaGuard({ on: (name: string, fn: Function) => { handlers[name] = fn; }, registerCommand: (name: string, cmd: any) => { commands[name] = cmd; },
        appendEntry: (customType: string, data: any) => entries.push({ type: "custom", customType, data }), sendUserMessage: (s: string) => sent.push(s) }, {
        agentDir: root, env: {}, now: () => clock, fetchQuotas: async () => { reads++; if (wait) await wait; return source(); },
        setTimer: (callback, ms) => { const t = { callback, at: clock + ms, cleared: false }; timers.push(t); return t; }, clearTimer: t => { t.cleared = true; }, ...extra,
    });
    const emit = async (name: string, payload: unknown = {}) => handlers[name]?.(payload, ctx);
    cleanups.push(async () => { await emit("session_shutdown"); });
    return { root, ctx, entries, notices, sent, timers, commands, emit, source, reads: () => reads,
        hold: () => { let release!: () => void; wait = new Promise<void>(done => { release = done; }); return () => { wait = undefined; release(); }; },
        set: (v: { used?: number; weeklyUsed?: number; reset?: number; failed?: boolean; clock?: number }) => { used = v.used ?? used; weeklyUsed = v.weeklyUsed ?? weeklyUsed; reset = v.reset ?? reset; failed = v.failed ?? failed; clock = v.clock ?? clock; },
        refresh: async () => commands.quota.handler("refresh", ctx),
        pending: () => timers.filter(t => !t.cleared && t.at > clock + 30000),
        async fire(at: number) { clock = at; for (const t of [...timers]) if (!t.cleared && t.at <= at) { t.cleared = true; await t.callback(); } },
    };
}

test("moving idle five-hour forecasts never accumulate or publish a delayed reset backlog", async () => {
    const r = rig(); await r.emit("session_start");
    for (let i = 1; i <= 10; i++) { const clock = NOW + i * 31000; r.set({ clock, reset: clock / 1000 + 18000 }); await r.refresh(); }
    expect(r.entries.filter(e => e.data.kind === "notice-schedule" && e.data.window === "5h")).toHaveLength(0);
    await r.fire(NOW + 18000_000 + 310_000);
    expect(r.notices.filter(s => /window reset|reset not confirmed/i.test(s))).toHaveLength(0);
    expect(r.sent).toHaveLength(0);
});
test("active deadline revisions replace one timer and superseded callbacks stay inert", async () => {
    const r = rig(); r.set({ used: 0.1 }); await r.emit("session_start");
    const old = r.pending().find(t => t.at === NOW + 18000_000)!;
    for (let i = 1; i <= 10; i++) { const clock = NOW + i * 31000; r.set({ clock, reset: clock / 1000 + 18000 }); await r.refresh(); }
    expect(r.pending()).toHaveLength(2); // current 5h plus independent active 7d
    const before = r.entries.length; await old.callback();
    expect(r.entries).toHaveLength(before); expect(r.sent).toHaveLength(0);
});
test("polluted transcript reminders are hints, not restart or tree authority", async () => {
    const r = rig();
    for (let i = 0; i < 20; i++) r.entries.push({ type: "custom", customType: "quota-guard", data: { kind: "notice-schedule", key: `chatgpt:5h:${NOW / 1000 + 60 + i}`, provider: "ChatGPT", window: "5h", resetAt: NOW / 1000 + 60 + i } });
    await r.emit("session_start"); expect(r.pending()).toHaveLength(1);
    await r.fire(NOW + 120000); expect(r.notices.filter(s => /window reset|reset not confirmed/i.test(s))).toHaveLength(0);
    expect(typeof r.ctx).toBe("object"); await r.emit("session_tree");
    expect(r.sent).toHaveLength(0);
});
test("due reset fetches real values and does not imply a still-blocked weekly gate recovered", async () => {
    const r = rig(); r.set({ used: 25, weeklyUsed: 100, reset: NOW / 1000 + 60 }); await r.emit("session_start");
    r.set({ used: 0, reset: NOW / 1000 + 18000 }); const reads = r.reads();
    await r.fire(NOW + 60000);
    expect(r.reads()).toBeGreaterThan(reads);
    expect(r.notices.some(s => /5h\s+0% used/.test(s))).toBe(true);
    expect(r.notices.some(s => /7d\s+100% used/.test(s))).toBe(true);
    expect(r.sent).toHaveLength(0);
});
test("background child polling never reads unrelated providers or steals reset delivery", async () => {
    const r = rig(undefined, "background", { env: { PI_SUBAGENT_CHILD: "1" } });
    r.set({ used: 20, reset: NOW / 1000 + 60 }); await r.emit("session_start");
    await r.fire(NOW + 60000); expect(r.reads()).toBe(0); expect(r.sent).toHaveLength(0); expect(r.notices).toHaveLength(0);
});

test("partial native refresh preserves old window timestamps and blocks automatic continuation", async () => {
    let r!: ReturnType<typeof rig>;
    r = rig(undefined, "partial", { fetchQuotas: async () => {
        const q = r.source();
        if (q.chatgpt.fetchedAt > NOW) (q.chatgpt.windows[1] as any).observedAt = NOW;
        return q;
    } });
    r.set({ used: 100, reset: NOW / 1000 + 60 }); await r.emit("session_start");
    await r.emit("message_end", { message: { role: "assistant", provider: "openai-codex", model: "test", stopReason: "error", errorMessage: "quota exceeded" } });
    expect(loadSchedules(r.root).some(s => s.automatic)).toBe(true);
    r.set({ used: 0 }); await r.fire(NOW + 120000);
    expect(r.sent).toHaveLength(0); expect(loadSchedules(r.root).some(s => s.automatic)).toBe(true);
});

test("legacy quota never authorizes the separate native OpenAI plan/API-key continuation", async () => {
    for (const provider of ["openai", "openai-codex"]) {
        const r = rig(undefined, `scope-${provider}`); r.ctx.model.provider = provider;
        if (provider === "openai") mutateSchedules(r.root, { action: "add", owner: "scope-openai", schedules: [{
            id: "stale-openai-auto", sessionId: "scope-openai", model: "openai/test", provider: "chatgpt", kind: "message", at: NOW / 1000 + 60, automatic: true, note: "continue",
        }] });
        r.set({ used: 100 }); await r.emit("session_start");
        const result = await r.emit("message_end", { message: { role: "assistant", provider, model: "test", stopReason: "error", errorMessage: "subscription_sharing_usage_limit_exceeded" } });
        if (provider === "openai") {
            expect(result).toBeUndefined(); expect(loadSchedules(r.root).some(s => s.automatic)).toBe(false);
        } else expect(loadSchedules(r.root).some(s => s.automatic)).toBe(true);
        expect(r.sent).toEqual([]);
    }
});

test("explicit and recurring refresh schedules persist without creating a model message", async () => {
    const a = parseScheduleArgs("refresh claude 2h", NOW); expect(a).toHaveProperty("schedule.kind", "check");
    const b = parseScheduleArgs("every 60m refresh all", NOW); expect(b).toHaveProperty("schedule.interval", 3600);
    const r = rig(); await r.emit("session_start"); await r.commands.schedule.handler("refresh chatgpt 1m", r.ctx);
    expect(loadSchedules(r.root)).toHaveLength(1); const reads = r.reads(); await r.fire(NOW + 60000);
    expect(r.reads()).toBeGreaterThan(reads); expect(loadSchedules(r.root)).toHaveLength(0); expect(r.sent).toHaveLength(0);
});

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CombinedAutocompleteProvider } from "@earendil-works/pi-tui";
import createQuotaGuard from "./index.ts";
import { parseScheduleArgs, quotaPanel } from "./panels.ts";
import type { s_quota, s_provider_id } from "./providers.ts";
const NOW = Date.parse("2026-11-04T12:00:00Z");
const roots: string[] = [];
const cleanups: Function[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));
function harness(root = mkdtempSync(join(tmpdir(), "quota-regression-"))) {
    if (!roots.includes(root)) roots.push(root);
    let clock = NOW;
    const handlers: Record<string, Function> = {}, commands: Record<string, any> = {};
    const timers: any[] = [], messages: string[] = [], notifications: string[] = [], entries: any[] = [];
    const all = Object.fromEntries(["commandcode", "claude", "chatgpt"].map(provider => [provider, {
        provider, label: provider === "commandcode" ? "Command Code" : provider === "claude" ? "Claude" : "ChatGPT",
        fetchedAt: NOW, windows: [{ id: "5h", label: "5h", usedPct: 100, resetAt: NOW / 1000 + 60 }], resets: provider === "chatgpt" ? 1 : 0,
    }])) as Record<s_provider_id, s_quota>;
    let fetches = 0;
    const ctx: any = { model: { provider: "openai-codex", id: "gpt-6.1-sol" }, isIdle: () => true,
        ui: { notify: (text: string) => notifications.push(text), setStatus() {} },
        sessionManager: { getSessionId: () => "session-one", getBranch: () => entries }, };
    createQuotaGuard({ on: (name: string, fn: Function) => handlers[name] = fn,
        registerCommand: (name: string, command: any) => commands[name] = command,
        sendUserMessage: (text: string) => messages.push(text), appendEntry: (customType: string, data: any) => entries.push({ type: "custom", customType, data }),
    }, { root, agentDir: root, env: {}, now: () => clock,
        fetchCommandCode: async () => undefined,
        fetchQuotas: async () => { fetches++; for (const quota of Object.values(all)) quota.fetchedAt = clock; return all; },
        setTimer: (callback: () => any, ms: number) => { const timer = { callback, at: clock + ms, cleared: false }; timers.push(timer); return timer; },
        clearTimer: (timer: any) => timer.cleared = true,
    } as any);
    const emit = (name: string, event: any = {}) => handlers[name]?.(name === "message_end" && event.message?.role === "assistant"
        ? { ...event, message: { provider: ctx.model.provider, model: ctx.model.id, ...event.message } } : event, ctx);
    cleanups.push(() => emit("session_shutdown"));
    return { root, ctx, commands, messages, notifications, all, emit, fetches: () => fetches,
        async advance(ms: number) { clock += ms; for (const timer of [...timers]) if (!timer.cleared && timer.at <= clock) { timer.cleared = true; await timer.callback(); } },
        flush: async () => { for (let i = 0; i < 15; i++) await Promise.resolve(); }, };
}
test("guard publishes no process-wide marker for another package to read", async () => {
    const before = process.env.PI_HARNESS_QUOTA_GUARD_OWNS_EXHAUSTION;
    const run = harness();
    await run.emit("session_start");
    expect(process.env.PI_HARNESS_QUOTA_GUARD_OWNS_EXHAUSTION).toBe(before);
    await run.emit("session_shutdown");
});
test("authoritative Claude response headers arm exhaustion when advisory poll is not exhausted", async () => {
    const run = harness(); run.ctx.model = { provider: "claude-bridge", id: "claude-sonnet-5-5" };
    run.all.claude.windows[0]!.usedPct = 1;
    await run.emit("session_start");
    await run.emit("after_provider_response", { headers: { "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-representative-claim": "five_hour", "anthropic-ratelimit-unified-5h-utilization": "1", "anthropic-ratelimit-unified-5h-reset": String(NOW / 1000 + 60) } });
    const result = await run.emit("message_end", { message: { role: "assistant", stopReason: "error", errorMessage: "Claude quota exceeded — rate limit" } });
    expect(result?.message.errorMessage).toContain("100.0% used");
    expect(result?.message.errorMessage).toContain("Auto-continue armed");
    await run.emit("session_shutdown");
});
test("multiword schedule completions preserve full argument prefix in Pi's real autocomplete", async () => {
    const run = harness();
    const provider = new CombinedAutocompleteProvider([{ name: "schedule", ...run.commands.schedule }], run.root);
    const line = "/schedule add commandcode 1";
    const result = await provider.getSuggestions([line], 0, line.length, { signal: new AbortController().signal });
    expect(result?.items.find(item => item.label === "1mo")?.value).toBe("add commandcode 1mo");
    const applied = provider.applyCompletion([line], 0, line.length, result!.items.find(item => item.label === "1mo")!, result!.prefix);
    expect(applied.lines[0]).toBe("/schedule add commandcode 1mo");
    expect(run.commands.schedule.getArgumentCompletions("").some((item: any) => item.value === "every")).toBe(true);
});
test("no-args schedule UI creates recurring arbitrary messages through native keyboard dialogs", async () => {
    const run = harness(); await run.emit("session_start");
    const choices = ["every", "message"], values = ["30m", "remember to stretch"];
    run.ctx.ui.select = async (_title: string, options: string[]) => {
        const selected = choices.shift()!;
        expect(options.some(option => option.includes(selected))).toBe(true);
        return options.find(option => option.includes(selected));
    };
    run.ctx.ui.input = async () => values.shift();
    await run.commands.schedule.handler("", run.ctx);
    await run.advance(1800_000); expect(run.messages).toEqual(["remember to stretch"]);
    await run.emit("session_shutdown");
});
test("live refresh runs once for all three providers, including when credentials are absent", async () => {
    const run = harness(); await run.emit("session_start"); await run.flush();
    await run.commands.quota.handler("refresh", run.ctx);
    expect(run.notifications.join("\n")).toContain("Command Code");
    expect(run.notifications.join("\n")).toContain("Claude");
    expect(run.fetches()).toBe(2);
    await run.emit("session_shutdown");
});
test("successful quota polling is bounded to 30s; explicit refresh runs one fetch, not two", async () => {
    const run = harness(); await run.emit("session_start");
    await run.emit("before_agent_start"); await run.flush();
    await run.emit("before_agent_start"); await run.flush();
    expect(run.fetches()).toBe(1);
    await run.commands.quota.handler("refresh", run.ctx); expect(run.fetches()).toBe(2);
    await run.advance(30_001); expect(run.fetches()).toBe(3);
    await run.emit("session_shutdown");
});
test("persisted arbitrary message schedule fires once; recurrence remains after fire and restart", async () => {
    const run = harness(); await run.emit("session_start"); await run.flush();
    await run.commands.schedule.handler("message 1m review the result", run.ctx);
    await run.commands.schedule.handler("every 30m message stretch", run.ctx);
    await run.advance(61_000); expect(run.messages).toEqual(["review the result"]);
    await run.advance(30 * 60_000); expect(run.messages).toEqual(["review the result", "stretch"]);
    await run.emit("session_shutdown");
    const resumed = harness(run.root); await resumed.emit("session_start"); await resumed.flush();
    expect(JSON.parse(readFileSync(join(run.root, "quota-schedules.json"), "utf8")).schedules.some((s: any) => s.interval === 1800)).toBe(true);
    expect(resumed.messages).toEqual([]); await resumed.emit("session_shutdown");
});
test("parallel sessions preserve each other's schedules and stale restart state cannot replay a claimed fire", async () => {
    const first = harness(); first.ctx.sessionManager.getSessionId = () => "session-first";
    await first.emit("session_start");
    await first.commands.schedule.handler("message 1m first", first.ctx);
    const second = harness(first.root); second.ctx.sessionManager.getSessionId = () => "session-second";
    await second.emit("session_start");
    await second.commands.schedule.handler("message 1m second", second.ctx);
    await first.commands.schedule.handler("remind 2m third", first.ctx);
    const storeAfterCreation = JSON.parse(readFileSync(join(first.root, "quota-schedules.json"), "utf8"));
    // strict visibility: each row keeps its owning session; no one purges another live session's rows
    expect(storeAfterCreation.schedules).toHaveLength(3);
    // Strict session scope: each session fires its own rows. A restart of session-first still
    // finds "first" in the shared store; it must not touch sessions-second's row, and a resident
    // timer of the same session id cannot double-fire what was already claimed.
    const restarted = harness(first.root); restarted.ctx.sessionManager.getSessionId = () => "session-first";
    await restarted.emit("session_start");
    console.error("STORE", readFileSync(join(first.root, "quota-schedules.json"), "utf8"));
    await first.advance(61_000); await restarted.advance(61_000);
    expect([...first.messages, ...restarted.messages]).toEqual(["first"]);
    await first.emit("session_shutdown"); await second.emit("session_shutdown"); await restarted.emit("session_shutdown");
    expect(second.messages).toEqual([]);
});
test("known quota error becomes one informative message and one persisted effective-reset+60 continuation", async () => {
    const run = harness(); run.all.chatgpt.windows.push({ id: "7d", label: "7d", usedPct: 100, resetAt: NOW / 1000 + 120 });
    await run.emit("session_start"); await run.flush();
    const event = { message: { role: "assistant", stopReason: "error", errorMessage: "The ChatGPT user has reached their Subscription Sharing usage limit." } };
    const result = await run.emit("message_end", event);
    expect(result?.message.errorMessage).toContain("LIMIT RESET");
    expect(result?.message.errorMessage).toContain("/quota cancel");
    expect(result?.message.errorMessage).toContain("Original diagnostic");
    await run.emit("message_end", event);
    await run.advance(121_000); expect(run.messages).toEqual([]);
    run.all.chatgpt.windows = [{ id: "5h", label: "5h", usedPct: 0, resetAt: NOW / 1000 + 500 }, { id: "7d", label: "7d", usedPct: 10, resetAt: NOW / 1000 + 800 }];
    await run.advance(60_000); expect(run.messages).toEqual(["continue"]);
    await run.advance(60_000); expect(run.messages).toEqual(["continue"]);
    await run.emit("session_shutdown");
});
test("monthly gate controls Command Code continuation and incomplete live gates never send", async () => {
    const run = harness(); run.ctx.model = { provider: "commandcode", id: "deepseek/deepseek-v4.1-flash" };
    run.all.commandcode.windows.push({ id: "7d", label: "7d", usedPct: 2 }, { id: "1mo", label: "1mo", usedPct: 100, resetAt: NOW / 1000 + 240 });
    await run.emit("session_start");
    const result = await run.emit("message_end", { message: { role: "assistant", stopReason: "error", errorMessage: "quota exceeded" } });
    expect(result?.message.errorMessage).toContain("1mo: 100.0% used");
    run.all.commandcode.windows = [{ id: "5h", label: "5h", usedPct: 0 }, { id: "7d", label: "7d", usedPct: 0 }];
    await run.advance(301_000); expect(run.messages).toEqual([]);
    run.all.commandcode.windows.push({ id: "1mo", label: "1mo", usedPct: 0 });
    await run.advance(31_000); expect(run.messages).toEqual(["continue"]);
    await run.emit("session_shutdown");
});
test("quota rail never hides unreported monthly window or rounds away over-cap usage", () => {
    const panel = quotaPanel([{ provider: "commandcode", label: "Command Code", fetchedAt: NOW, windows: [{ id: "5h", label: "5h", usedPct: 110 }] }], NOW);
    const text = panel.rows.map(row => typeof row === "string" ? row : row.text).join("\n");
    expect(text).toContain("110% used"); expect(text).toContain("1mo"); expect(text).toContain("not reported");
});
test("any model switch cancels automatic continue, not other-provider reset notices", async () => {
    const run = harness(); await run.emit("session_start"); await run.flush();
    await run.emit("message_end", { message: { role: "assistant", stopReason: "error", errorMessage: "usage limit reached" } });
    run.ctx.model.id = "another-model"; await run.emit("model_select", {});
    run.all.chatgpt.windows[0]!.usedPct = 0;
    await run.advance(121_000); expect(run.messages).toEqual([]);
    expect(run.notifications.join("\n")).toContain("Command Code 5h");
    await run.emit("session_shutdown");
});
test("schedule rejects bad provider, nonfuture/overflow times and unsupported windows", () => {
    for (const args of ["add evil 5h 1m", "add claude 9h 1m", "add claude 5h 0m", "message 999999999999999999999d hi", "list ignored"]) expect(parseScheduleArgs(args, NOW)).toHaveProperty("error");
});
test("quota rows explicitly say used and fit the actual narrow rail without blank separators", () => {
    const panel = quotaPanel([{ provider: "commandcode", label: "Command Code", fetchedAt: NOW, windows: [{ id: "5h", label: "5h", usedPct: 90, resetAt: NOW / 1000 + 3600 }] }], NOW);
    const rows = panel.rows.map(row => typeof row === "string" ? row : row.text);
    expect(rows.join("\n")).toContain("90% used");
    expect(rows.every(row => row.length <= 38 && row.trim() !== "")).toBe(true);
});

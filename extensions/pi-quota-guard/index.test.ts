import { ZONE } from "./zone.ts";
import { afterEach, expect, test } from "bun:test";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe } from "bun:test";
import createQuotaGuard, { parseClaudeHeaders, nextNote, commandCodeSnapshot } from "./index";
import { quotaPanel, schedulesPanel } from "./panels.ts";
import { quotaReportText } from "./quota-report.ts";
import * as guard from "./index";
const formatReset = (epoch: number) => (guard as any).formatReset(epoch);

const NOW = Date.parse("2026-10-25T05:30:00Z");
const RESET = Date.parse("2026-10-25T07:00:00Z") / 1000;
const cleanups: Function[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });
const headers = (fraction = "1.011") => ({
    "anthropic-ratelimit-unified-status": Number(fraction) >= 1 ? "rejected" : "allowed",
    "anthropic-ratelimit-unified-representative-claim": "five_hour",
    "anthropic-ratelimit-unified-reset": String(RESET),
    "anthropic-ratelimit-unified-5h-utilization": fraction,
    "anthropic-ratelimit-unified-5h-reset": String(RESET),
});

function harness() {
    const handlers: Record<string, any> = {};
    const entries: any[] = [];
    const notices: string[] = [];
    const prompts: any[] = [];
    const timers: Array<{ callback: () => any; ms: number; cleared?: boolean }> = [];
    let clock = NOW;
    const context: any = {
        model: { provider: "claude-bridge", id: "claude-sonnet-5-5" },
        ui: { notify: (text: string) => notices.push(text), setStatus: () => {} },
        sessionManager: { getBranch: () => entries, getEntries: () => entries, getHeader: () => ({ timestamp: new Date(NOW).toISOString() }) },
    };
    const pi: any = {
        on: (name: string, handler: any) => { handlers[name] = handler; },
        registerCommand: () => {},
        appendEntry: (customType: string, data: any) => entries.push({ type: "custom", customType, data }),
        sendUserMessage: (...args: any[]) => prompts.push(args),
        sendMessage: (...args: any[]) => prompts.push(args),
    };
    const root = mkdtempSync(join(tmpdir(), "quota-index-test-"));
    createQuotaGuard(pi, {
        env: {}, agentDir: root, now: () => clock,
        fetchQuotas: async () => Object.fromEntries(["commandcode", "claude", "chatgpt"].map(provider => [provider, { provider, label: provider, windows: [], fetchedAt: clock, unavailable: "test" }])) as any,
        setTimer: (callback: () => any, ms: number) => { const timer = { callback, ms }; timers.push(timer); return timer; },
        clearTimer: (timer: any) => { timer.cleared = true; },
    });
    const emit = async (event: string, payload: any = {}) => handlers[event]?.(event === "message_end" && payload.message?.role === "assistant"
        ? { ...payload, message: { provider: context.model.provider, model: context.model.id, ...payload.message } } : payload, context);
    cleanups.push(async () => { await emit("session_shutdown"); rmSync(root, { recursive: true, force: true }); });
    return { emit, entries, notices, prompts, timers, context, advance: () => { clock = (RESET + 1) * 1000; } };
}

test("Claude utilization is always a fraction, including beyond 100 percent", () => {
    expect(parseClaudeHeaders(headers())?.windows[0]?.usedPct).toBe(101.1);
    expect(parseClaudeHeaders(headers("0.96"))?.windows[0]?.usedPct).toBe(96);
});
test("representative rejected claim supplies reset even without unified windows", () => {
    const h = headers();
    delete (h as any)["anthropic-ratelimit-unified-5h-utilization"];
    delete (h as any)["anthropic-ratelimit-unified-5h-reset"];
    expect(parseClaudeHeaders(h)?.windows[0]).toEqual({ id: "5h", usedPct: 100, resetAt: RESET });
});
test("timestamp formatting uses the configured zone (Budapest in tests) and is DST aware", () => {
    expect(formatReset(RESET)).toContain("08:00");
    expect(formatReset(RESET)).toContain(ZONE);
    expect(formatReset(Date.parse("2026-10-24T07:00:00Z") / 1000)).toContain("09:00");
});
test("invalid utilization does not become a real reading", () => {
    expect(parseClaudeHeaders({ "anthropic-ratelimit-unified-5h-utilization": "bad" })).toBeUndefined();
});
test("Command Code credit caps become percentages", () => {
    expect(commandCodeSnapshot([{ window: "fiveHour", used: 7, cap: 14, resetAt: RESET }])?.windows[0]?.usedPct).toBe(50);
});
test("50/25/10 percent remaining warnings are deduplicated per reset", () => {
    const seen = new Set<string>();
    for (const [fraction, remaining] of [["0.5", "50%"], ["0.75", "25%"], ["0.9", "10%"]]) {
        const snapshot = parseClaudeHeaders(headers(fraction))!;
        expect(nextNote(snapshot, seen, NOW, NOW)).toContain(`${remaining} remaining`);
        expect(nextNote(snapshot, seen, NOW, NOW)).toBeUndefined();
    }
});
test("ChatGPT warning names its actual 62%-used window, not Command Code", () => {
    const snapshot = { family: "chatgpt", fetchedAt: NOW, windows: [{ id: "7d" as const, usedPct: 62, resetAt: RESET }] };
    const note = nextNote(snapshot, new Set(), NOW, NOW)!;
    expect(note).toContain("ChatGPT subscription:");
    expect(note).toContain("7d window 38% remaining");
    expect(note).not.toContain("Command Code");
    expect(guard.statusLine(snapshot, NOW, NOW)).toStartWith("ChatGPT ");
});
test("Claude and Command Code warning/status labels remain correct", () => {
    for (const [family, warningName, statusName] of [["claude", "Claude Code", "Claude"], ["commandcode", "Command Code", "Command Code"]]) {
        const snapshot = { family, fetchedAt: NOW, windows: [{ id: "7d" as const, usedPct: 62, resetAt: RESET }] };
        expect(nextNote(snapshot, new Set(), NOW, NOW)).toContain(`${warningName} subscription:`);
        expect(guard.statusLine(snapshot, NOW, NOW)).toStartWith(`${statusName} `);
    }
});
test("no usage note promises an auto-prompt", () => {
    expect(nextNote(parseClaudeHeaders(headers("0.75"))!, new Set(), NOW, NOW)).not.toContain("automatically");
});
test("an exhausted response schedules the actual reset, never a guessed 30 minutes", async () => {
    const run = harness(); await run.emit("session_start");
    await run.emit("after_provider_response", { status: 200, headers: headers() });
    await run.emit("message_end", { message: { role: "assistant", stopReason: "error", errorMessage: "quota exceeded" } });
    expect(run.timers.some(t => t.ms === RESET * 1000 - NOW)).toBe(true);
    expect(run.entries.some(e => e.data.kind === "schedule")).toBe(false);
});
test("reset delivers a notification, without starting ANY model turn after a provider switch", async () => {
    const run = harness(); await run.emit("session_start");
    await run.emit("after_provider_response", { status: 200, headers: headers() });
    await run.emit("message_end", { message: { role: "assistant", stopReason: "error", errorMessage: "usage limit reached" } });
    run.context.model.provider = "agentrouter";
    run.advance();
    const timer = run.timers.find(t => t.ms === RESET * 1000 - NOW)!;
    expect(timer).toBeDefined(); await timer.callback();
    expect(run.notices.at(-1)).toContain("reset not confirmed yet");
    expect(run.notices.at(-1)).toContain("No fresh confirmation");
    expect(run.prompts).toHaveLength(0);
});
test("repeated exhausted events do not duplicate reset notifications", async () => {
    const run = harness(); await run.emit("session_start");
    await run.emit("after_provider_response", { status: 200, headers: headers() });
    await run.emit("after_provider_response", { status: 200, headers: headers() });
    expect(run.timers.filter(t => t.ms === RESET * 1000 - NOW && !t.cleared)).toHaveLength(1);
});
test("unknown reset never creates a fabricated schedule", async () => {
    const run = harness(); await run.emit("session_start");
    await run.emit("message_end", { message: { role: "assistant", stopReason: "error", errorMessage: "usage limit reached" } });
    expect(run.entries.filter(e => /schedule/.test(e.data.kind))).toHaveLength(0);
});
test("legacy auto-resume schedules are cancelled, not rearmed on startup", async () => {
    const run = harness(); run.entries.push({ type: "custom", customType: "quota-guard", data: { kind: "schedule", provider: "claude-bridge", resetAt: RESET } });
    await run.emit("session_start");
    expect(run.entries.some(e => e.data.kind === "cancel")).toBe(true);
    expect(run.prompts).toHaveLength(0);
});
test("threshold notices are visible notifications, not hidden model messages", async () => {
    const run=harness();await run.emit("session_start");
    await run.emit("after_provider_response",{headers:headers("0.75")});
    expect(await run.emit("before_agent_start")).toBeUndefined();
    expect(run.notices.at(-1)).toContain("25% remaining");
    expect(run.prompts).toHaveLength(0);
});
test("session replacement cancels the old poll before starting another",async()=>{
    const run=harness();await run.emit("session_start");await run.emit("session_start");
    expect(run.timers.filter(t=>!t.cleared)).toHaveLength(1);
});

test("warnings are only for the currently selected provider", async () => {
    const run = harness(); await run.emit("session_start");
    await run.emit("after_provider_response", { status: 200, headers: headers("0.9") });
    run.context.model.provider = "agentrouter";
    expect(await run.emit("before_agent_start")).toBeUndefined();
});
test("production code never switches providers and persists before scheduled dispatch", () => {
    const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/setModel|FALLBACK_RETRY_MS/);
    expect(source).toContain("Persist before dispatch");
});

describe("quota panels", () => {
    const now = Date.parse("2026-11-02T12:00:00Z");
    const texts = (rows: Array<string | { text: string }>) => rows.map(row => (typeof row === "string" ? row : row.text));

    const commandCode = {
        provider: "commandcode" as const, label: "Command Code", fetchedAt: now, status: "ok",
        windows: [
            { id: "5h", label: "5h", usedPct: 42.5, resetAt: now / 1000 + 3600 },
            { id: "7d", label: "7d", usedPct: 91, resetAt: now / 1000 + 86_400 },
            { id: "1mo", label: "1mo", usedPct: 12 },
        ],
    };

    test("renders used %, left %, a reset clock and a countdown for every window", () => {
        const panel = quotaPanel([commandCode], now);
        const rows = texts(panel.rows);
        expect(panel.id).toBe("quota:all");
        expect(panel.title).toBe("Quota");
        expect(rows[0]).toContain("COMMAND CODE");
        expect(rows[1]).toContain("43%");
        expect(rows[2]).toContain("57% left");
        expect(rows[2]).toContain("1h0m");
        expect(rows[2]).toMatch(/\d\d:\d\d/);
        expect(rows[6]).toContain("no reset"); // used monthly window with no reported reset is not idle
    });

    test("shows every provider in one panel, Command Code first", () => {
        const panel = quotaPanel([
            commandCode,
            { provider: "claude", label: "Claude", fetchedAt: now, status: "idle", windows: [{ id: "5h", label: "5h", usedPct: 0 }] },
            { provider: "chatgpt", label: "ChatGPT", fetchedAt: now, status: "ok", windows: [{ id: "5h", label: "5h", usedPct: 5 }] },
        ], now);
        const rows = texts(panel.rows);
        expect(rows.findIndex(r => r.includes("COMMAND CODE"))).toBeLessThan(rows.findIndex(r => r.includes("CLAUDE")));
        expect(rows.findIndex(r => r.includes("CLAUDE"))).toBeLessThan(rows.findIndex(r => r.includes("CHATGPT")));
    });

    test("says a provider is unavailable instead of inventing a value", () => {
        const quota = { provider: "chatgpt" as const, label: "ChatGPT", windows: [], fetchedAt: now, unavailable: "no ChatGPT session token" };
        const panel = quotaPanel([quota], now);
        const text = texts(panel.rows).join(" ");
        expect(text).toContain("no data");
        expect(text).toContain("not reported");
        expect(text).toContain("/quota");
        expect(text).not.toContain("%");
        expect(quotaReportText({ quotas: [quota], schedules: [], nowMs: now })).toContain(quota.unavailable);
    });

    test("hides the reset line when the provider reports none", () => {
        const panel = quotaPanel([{ ...commandCode, resets: 0 }], now);
        const text = texts(panel.rows).join("\n");
        expect(text).not.toContain("LIMIT RESET");
        expect(text).not.toContain("limit resets");
    });

    test("shouts about reset credits in the divided provider header", () => {
        const panel = quotaPanel([{ ...commandCode, resets: 1 }], now);
        expect(panel.rows[0]).toEqual({ text: "── COMMAND CODE ⚡1", role: "success" });
        expect(panel.rows).toHaveLength(7); // one header, three unchanged two-line windows
    });

    test("marks a stale reading with its age", () => {
        const panel = quotaPanel([{ ...commandCode, fetchedAt: now - 6 * 60_000 }], now);
        expect(texts(panel.rows).join(" ")).toContain("6m ago");
    });
});

test("footer status is compact: rounded usage and time to reset, no arrow glyphs", () => {
    const at = Date.parse("2026-11-18T20:00:00Z");
    const line = guard.statusLine({ family: "chatgpt", windows: [{ id: "5h", usedPct: 9.04, resetAt: at / 1000 + 2 * 3600 + 57 * 60 }, { id: "7d", usedPct: 97, resetAt: at / 1000 + 2 * 86_400 + 6 * 3600 }], fetchedAt: at }, at, at);
    expect(line).toBe("ChatGPT 5h 9% (2h57m) · 7d 97% (2d6h) · session 0m");
    expect(line).not.toMatch(/[↻↺⟳]/);
});

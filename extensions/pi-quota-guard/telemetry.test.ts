import { expect, test } from "bun:test";
import { quotaPanel } from "./panels.ts";
import { createRemoteQuotaReader } from "./remote-reader.ts";
import { classifyError, createTelemetryReporter, telemetryEvent } from "./telemetry.ts";

const NOW = 1_800_000_000_000;
const assistant = (extra: Record<string, unknown> = {}) => ({ role: "assistant", provider: "openai-codex", model: "gpt-6.1-sol", stopReason: "stop", timestamp: NOW - 4000,
    usage: { input: 1200, output: 80, cacheRead: 900, cost: { total: 0.0123 } }, content: [], ...extra });

test("error classes: the common provider wordings, including the hub's Chinese messages", () => {
    expect([
        "HTTP 429 Too Many Requests", "Your requests have exceeded token rate limit", "当前分组上游负载已饱和",
        "HTTP 503 service unavailable", "bad_response: 上游服务暂时不可用", "agentrouter API error (402): Budget pool quota has been exhausted",
        "HTTP 401 unauthorized client", "fetch failed", "Provider safety block: content-blocked", "something odd",
    ].map(classifyError)).toEqual(["rate-limit", "rate-limit", "rate-limit", "server", "server", "quota", "auth", "network", "safety", "other"]);
});

test("event: provider, model, outcome, tokens, cost, duration; only finished assistant messages", () => {
    expect(telemetryEvent(assistant(), NOW, "mainpc")).toEqual({ provider: "openai-codex", model: "gpt-6.1-sol", at: NOW, outcome: "ok", client: "mainpc",
        inputTokens: 1200, outputTokens: 80, cacheReadTokens: 900, costUsd: 0.0123, durationMs: 4000 });
    expect(telemetryEvent(assistant({ stopReason: "error", errorMessage: "Transient upstream failure…", harnessOriginalErrorMessage: "HTTP 429" }), NOW)?.errorKind).toBe("rate-limit");
    expect(telemetryEvent(assistant({ stopReason: "aborted" }), NOW)?.outcome).toBe("aborted");
    expect(telemetryEvent({ role: "user", content: "hi" }, NOW)).toBeUndefined();
    expect(telemetryEvent(assistant({ provider: "bad provider!" }), NOW)).toBeUndefined();
    expect(telemetryEvent(assistant({ timestamp: NOW + 5 }), NOW)?.durationMs).toBeUndefined();
});

test("reporter: batches, deduplicates repeated lifecycle passes, keeps the batch while the checker is down", async () => {
    const sent: unknown[][] = [];
    let up = false;
    const timers: Array<() => void> = [];
    const reporter = createTelemetryReporter({ now: () => NOW, client: "t", setTimer: callback => { timers.push(callback); return timers.length; }, clearTimer: () => {},
        send: async events => { if (!up) throw new Error("down"); sent.push(events); } });
    const message = assistant();
    reporter.record(message); reporter.record(message);                 // the same message twice
    reporter.record(assistant({ timestamp: NOW - 3000 }));
    reporter.record({ role: "toolResult" });
    expect(reporter.pending()).toBe(2);
    await reporter.flush();
    expect(sent).toHaveLength(0); expect(reporter.pending()).toBe(2);   // kept for the next flush
    up = true; await reporter.flush();
    expect(sent).toHaveLength(1); expect(sent[0]).toHaveLength(2); expect(reporter.pending()).toBe(0);
});

test("reporter: bounded queue", () => {
    const reporter = createTelemetryReporter({ now: () => NOW, maxQueue: 3, setTimer: () => 1, clearTimer: () => {}, send: async () => {} });
    for (let i = 0; i < 10; i++) reporter.record(assistant({ timestamp: NOW - 1000 - i }));
    expect(reporter.pending()).toBe(3);
});

const key = (name: string, extra: Record<string, unknown> = {}) => ({ name, todayUsd: 8.47, last24h: { requests: 201, usd: 82.5, errors: 1, timeouts: 8 },
    lastHour: { requests: 4, usd: 0, errors: 0, timeouts: 0 }, ...extra });

test("AgentRouter section: heading with today's total, a row per key, ▲ chip when the last hour fails ≥ 25 %", () => {
    const panel = quotaPanel([], NOW, { agentrouter: [key("primary"), key("secondary", { todayUsd: 24.24, last24h: { requests: 147, usd: 24, errors: 2, timeouts: 19 },
        lastHour: { requests: 22, usd: 2, errors: 0, timeouts: 15 } })] });
    const rows = panel.keyValues!;
    expect(rows[0]).toMatchObject({ label: "AgentRouter", heading: true, valueSegments: [{ text: "▲68% fail", color: "#ff8700" }, { text: "$32.71" }] });
    expect(rows[1]).toMatchObject({ label: "primary", valueSegments: [{ text: "$8.47" }, { text: "201 req" }, { text: "4% fail", color: "#5f9a6a" }] });
    expect(rows[2]).toMatchObject({ label: "secondary", valueRole: "muted", valueSegments: [{ text: "$24.24" }, { text: "147 req" }, { text: "14% fail", color: "#ffd75f" }] });
    expect(panel.rows.some(row => typeof row !== "string" && row.text.includes("68% failing (1h)"))).toBe(true);
    // A quiet hour gets no chip; a failed key shows its status instead of numbers.
    const quiet = quotaPanel([], NOW, { agentrouter: [key("primary"), { name: "broken", failure: { kind: "auth", status: 401, message: "HTTP 401" } }] });
    expect(quiet.keyValues![0]!.valueSegments).toEqual([{ text: "$8.47", color: "#7f8590" }]);
    expect(quiet.keyValues![2]).toMatchObject({ label: "broken", value: "!401" });
    expect(quotaPanel([], NOW).keyValues).toBeUndefined();
});

test("remote reader: accounts and telemetry summary are cached; telemetry POST rejects on failure", async () => {
    const calls: string[] = [];
    let up = true;
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input)); calls.push(`${init?.method ?? "GET"} ${url.pathname}`);
        if (!up) throw new TypeError("fetch failed");
        if (url.pathname === "/v1/accounts") return Response.json({ version: 1, agentrouter: [{ name: "primary", todayUsd: 1 }] });
        if (url.pathname === "/v1/telemetry" && init?.method === "POST") return Response.json({ accepted: 1, rejected: 0 });
        return Response.json({ version: 1, hours: 24, providers: { "openai-codex": { requests: 3 } } });
    }) as typeof fetch;
    let clock = NOW;
    const reader = createRemoteQuotaReader({ url: "http://svc", fetchImpl, now: () => clock });
    expect((await reader.accounts())?.agentrouter[0]?.name).toBe("primary");
    await reader.accounts();
    expect((await reader.telemetrySummary(24))?.["openai-codex"]?.requests).toBe(3);
    expect(calls).toEqual(["GET /v1/accounts", "GET /v1/telemetry"]);
    await reader.telemetry([{ provider: "p", model: "m", at: NOW, outcome: "ok" }]);
    up = false; clock += 61_000;
    expect((await reader.accounts())?.agentrouter[0]?.name).toBe("primary");   // last good kept
    await expect(reader.telemetry([{ provider: "p", model: "m", at: NOW, outcome: "ok" }])).rejects.toThrow();
});

test("AgentRouter section hides idle keys and appears once a key is used or failing", async () => {
    const { quotaPanel } = await import("./panels.ts");
    const quotas = [{ provider: "claude", label: "Claude", fetchedAt: 1, windows: [{ id: "5h", label: "5h", usedPct: 10 }] }] as any;
    const idle = { name: "primary", todayUsd: 0, last24h: { requests: 0, usd: 0, errors: 0, timeouts: 0, models: [] } };
    const has = (panel: any) => JSON.stringify(panel).includes("AgentRouter");
    expect(has(quotaPanel(quotas, 2, { agentrouter: [idle, { ...idle, name: "secondary" }] as any }))).toBe(false);
    expect(has(quotaPanel(quotas, 2, { agentrouter: [idle, { ...idle, name: "secondary", todayUsd: 1.5, last24h: { ...idle.last24h, requests: 3 } }] as any }))).toBe(true);
    expect(has(quotaPanel(quotas, 2, { agentrouter: [{ name: "primary", failure: { kind: "auth", status: 401 } }] as any }))).toBe(true);
});

test("AgentRouter section shows account balances even when idle, and labels a WAF block", async () => {
    const { quotaPanel } = await import("./panels.ts");
    const quotas = [{ provider: "claude", label: "Claude", fetchedAt: 1, windows: [{ id: "5h", label: "5h", usedPct: 10 }] }] as any;
    const idle = { last24h: { requests: 0, usd: 0, errors: 0, timeouts: 0, models: [] }, todayUsd: 0 };
    const panel = JSON.stringify(quotaPanel(quotas, 2, { agentrouter: [
        { name: "primary", ...idle, account: { balanceUsd: 167.45, usedUsd: 2507.97, at: 1 } },
        { name: "secondary", ...idle, accountFailure: { kind: "waf", message: "x" } },
    ] as any }));
    expect(panel).toContain("$167 left");              // heading: total balance
    expect(panel).toContain("$167");                   // primary row: balance only (idle)
    expect(panel).not.toContain("$0.00");             // idle spend is noise next to a balance
    expect(panel).toContain("WAF");
});

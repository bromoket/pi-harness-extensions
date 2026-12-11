import { ZONE } from "./zone.ts";
import { expect, test } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import * as report from "./quota-report.ts";

const now = Date.parse("2026-11-03T06:00:00Z");
const theme = { fg: (role: string, text: string) => `\x1b[${role === "warning" ? 33 : role === "dim" ? 2 : 36}m${text}\x1b[0m` };
const quotas = [
    { provider: "commandcode" as const, label: "Command Code", source: "commandcode-cli", fetchedAt: now, windows: [
        { id: "5h", label: "5h", usedPct: 0, used: 0, cap: 14, unit: "credits" },
        { id: "7d", label: "7d", usedPct: 11, resetAt: now / 1000 + 86400, used: 2.554618066, cap: 35, unit: "credits" },
        { id: "1mo", label: "1mo", usedPct: 93, resetAt: now / 1000 + 864000, used: 67.57942014449999, cap: 70.01035049789999, unit: "credits" },
    ] },
    { provider: "claude" as const, label: "Claude", source: "claude-code", fetchedAt: now - 9_000_000, unavailable: "HTTP 429", nextRetryAt: now + 60000,
        failure: { kind: "throttled", status: 429, requestId: "req_example" }, windows: [
            { id: "5h", label: "5h", usedPct: 10, resetAt: now / 1000 - 60 },
            { id: "7d", label: "7d", usedPct: 10, resetAt: now / 1000 + 518400 },
        ] },
    { provider: "chatgpt" as const, label: "ChatGPT (openai-codex)", plan: "plus", source: "openai-codex", fetchedAt: now, resets: 1, windows: [
        { id: "5h", label: "5h", usedPct: 19, resetAt: now / 1000 + 7200 },
        { id: "7d", label: "7d", usedPct: 90, resetAt: now / 1000 + 345600 },
    ] },
];
const snapshot = { quotas, schedules: [], nowMs: now };
const content = (lines: readonly string[]) => lines.map(stripVTControlCharacters).join("\n");

test("expanded report preserves seven windows, actual quantities and provenance at every width", () => {
    const component = report.quotaReportComponent(snapshot, theme, { expanded: true });
    for (const width of [28, 39, 44, 80, 120]) {
        const rows = component.render(width), text = content(rows);
        expect(rows.every(row => visibleWidth(row) <= width)).toBe(true);
        for (const name of ["COMMAND CODE", "CLAUDE", "CHATGPT"]) expect(text).toContain(name);
        expect(text).toContain("0% used"); expect(text).toContain("93% used");
        const unframed = text.split("\n").map(line => line.replace(/^│ ?| ?│$/g, "").trim()).join(" ").replace(/\s+/g, " ");
        expect(unframed).toContain("2.55 / 35 credits"); expect(unframed).toContain("7% left");
        expect(unframed).toContain("67.58 / 70.01 credits"); expect(text).toContain("Reset credits: 1");
        expect(text).toContain(ZONE); expect(text).toContain("claude-code");
        expect(text).toContain("150m ago"); expect(text).toContain("429"); expect(text).toContain("passed");
        expect(text).not.toContain("No prompt sent; live availability has not been rechecked");
    }
});

test("unknown source, auth, cooldown and expired deadline are described without invented recovery", () => {
    const text = report.quotaReportText({ quotas: [{ provider: "claude", label: "Claude", fetchedAt: now, windows: [], unavailable: "HTTP 401", failure: { kind: "auth", status: 401 }, nextRetryAt: now + 120000 }], schedules: [], nowMs: now });
    expect(text).toContain("Source: unknown"); expect(text).toContain("Authentication");
    expect(text).toContain("claude auth status"); expect(text).toContain("Retry");
    expect(text).toContain("2m"); expect(text).not.toContain("quota exhausted");
    expect(text).toContain("not reported: 5h, 7d");
});

test("partial native updates do not relabel unrelated older or unobserved windows as fresh", () => {
    const quota = { ...quotas[1]!, unavailable: undefined, fetchedAt: now, observedAt: now, windows: [
        { id: "5h", label: "5h", usedPct: 2, observedAt: now },
        { id: "7d", label: "7d", usedPct: 10, observedAt: now - 9_000_000 },
        { id: "other", label: "other", usedPct: 4 },
    ] };
    expect(report.quotaWindowObservedAt(quota, quota.windows[0]!)).toBe(now);
    expect(report.quotaWindowObservedAt(quota, quota.windows[1]!)).toBe(now - 9_000_000);
    expect(report.quotaWindowObservedAt(quota, quota.windows[2]!)).toBeUndefined();
    const text = report.quotaReportText({ quotas: [quota], schedules: [], nowMs: now });
    expect(text).toContain("150m ago"); expect(text).toContain("Observation time unknown");
});

test("publication uses only durable TUI entries and snapshots data rather than retaining mutable input", () => {
    let renderer: Function | undefined;
    const entries: any[] = [], notifications: string[] = [];
    const pi = { registerEntryRenderer: (type: string, fn: Function) => { expect(type).toBe("pi-quota-report"); renderer = fn; }, appendEntry: (type: string, data: unknown) => entries.push({ type, data }), sendMessage: () => { throw Error("must not add model context"); }, sendUserMessage: () => { throw Error("must not prompt"); } };
    const publish = report.createQuotaReportPublisher(pi);
    const input = structuredClone(snapshot);
    publish({ hasUI: true, ui: { notify: (text: string) => notifications.push(text) } }, input);
    input.quotas[0]!.windows[0]!.usedPct = 99;
    expect(entries).toHaveLength(1); expect(notifications).toHaveLength(0);
    const lines = renderer!(entries[0], {}, theme).render(80);
    expect(content(lines)).toContain("0% used"); expect(content(lines)).not.toContain("99% used");
});

test("plain fallback survives persistence and diagnostics failures without fetching or throwing", () => {
    const notices: string[] = [];
    const publish = report.createQuotaReportPublisher({ registerEntryRenderer() {}, appendEntry() { throw Error("read-only disk"); } }, { log() { throw Error("logger offline"); } });
    expect(() => publish({ ui: { notify: (text: string) => notices.push(text) } }, snapshot)).not.toThrow();
    expect(notices).toHaveLength(1); expect(notices[0]).toContain("Command Code");
    publish({ hasUI: false, ui: { notify: (text: string) => notices.push(text) } }, snapshot);
    expect(notices).toHaveLength(2);
});

test("report strips terminal controls and unknown entry data fails into a readable unavailable report", () => {
    const polluted = { ...snapshot, title: "Quota\x1b[2J", quotas: [{ ...quotas[0]!, label: "Command\x1b]52;c;payload\x07 Code" }] };
    const text = report.quotaReportText(polluted);
    expect(text).not.toContain("\x1b"); expect(text).not.toContain("payload");
    let renderer: Function | undefined;
    report.createQuotaReportPublisher({ registerEntryRenderer: (_type: string, fn: Function) => { renderer = fn; }, appendEntry() {} });
    for (const malformed of [
        { version: 999, quotas: null },
        { version: 1, nowMs: now, quotas: [], schedules: [null] },
        { version: 1, nowMs: now, title: {}, quotas: [], schedules: [] },
        { version: 1, nowMs: now, quotas: [{ provider: "claude", label: "Claude", fetchedAt: now, source: {}, windows: [] }], schedules: [] },
    ]) expect(() => renderer!({ data: malformed }, {}, theme).render(28)).not.toThrow();
});

test("report cache retains snapshot age and invalidates presentation only, including tiny widths", () => {
    const component = report.quotaReportComponent(snapshot, theme);
    const first = component.render(80);
    expect(component.render(80)).toBe(first);
    component.invalidate(); expect(component.render(80)).not.toBe(first);
    expect(content(component.render(80))).toBe(content(first));
    for (const width of [1, 3, 5, 7]) expect(component.render(width).every(line => visibleWidth(line) <= width)).toBe(true);
});

test("schedule summary explains due, recurrence and turn side effects without executing work", () => {
    const text = report.quotaReportText({ ...snapshot, schedules: [{ id: "message-1", provider: "any", kind: "message", note: "Review remaining work", at: now / 1000 - 1, interval: 3600 }, { id: "refresh-1", provider: "claude", kind: "refresh", at: now / 1000 + 60 }] });
    expect(text).toContain("due"); expect(text).toContain("every 60m");
    expect(text).toContain("normal agent turn"); expect(text).toContain("no model turn");
});

test("reset credits name what they refill and the soonest expiry when the source reports grants", async () => {
    const { describeResetGrants } = await import("./providers.ts");
    expect(describeResetGrants([{ kind: "weekly", count: 2 }, { kind: "fable", count: 1 }, { kind: "session", count: 1 }, { kind: "weekly", count: 1 }]))
        .toBe("1 session (5h), 3 weekly (7d), 1 Fable");
    expect(describeResetGrants([])).toBeUndefined();
    expect(describeResetGrants(undefined)).toBeUndefined();
});

test("compact card: provider headline, one bar row per window, short failure line, no provenance noise", () => {
    const lines = report.quotaReportComponent({ ...snapshot, title: "Claude 5h window reset", tone: "success", reason: "Fresh reading after the 07:00 reset." }, theme).render(100);
    const text = content(lines);
    expect(content([lines[0]!])).toMatch(/^╭─ ✓ Claude 5h window reset ─+ quota · \d\d:\d\d ─╮$/);
    expect(content([lines.at(-1)!])).toMatch(/^╰─+ ctrl\+o details ─╯$/);
    expect(text).toContain("Fresh reading after the 07:00 reset.");
    expect(text).toMatch(/1mo\s+━+─+\s+93% used · 67.58 \/ 70.01 credits · resets in 10d 0h/);
    expect(text).toContain("Usage fetch throttled, not model exhaustion (HTTP 429) · retry in 1m");
    expect(text).toContain("last seen 150m ago");
    expect(text).toContain("CHATGPT · plus · ⚡ 1 reset credit");
    for (const noise of ["Source:", "observed ", ZONE, "Request:", "/schedule"]) expect(text).not.toContain(noise);
    expect(lines.length).toBeLessThan(20);
    expect(lines.every(line => visibleWidth(line) <= 100)).toBe(true);
});

test("expanded view keeps the expand hint off and the renderer honours the host's expanded flag and key", () => {
    let renderer: Function | undefined;
    report.createQuotaReportPublisher({ registerEntryRenderer: (_type: string, fn: Function) => { renderer = fn; }, appendEntry() {} });
    const data = { version: 1, ...snapshot };
    const collapsed = content(renderer!({ data }, { expanded: false, keyText: () => "ctrl+x" }, theme).render(90));
    const expanded = content(renderer!({ data }, { expanded: true }, theme).render(90));
    expect(collapsed).toContain("ctrl+x details"); expect(collapsed).not.toContain("Source:");
    expect(expanded).not.toContain("details ─╯"); expect(expanded).toContain("Source: claude-code");
    expect(content(renderer!({ data: { ...data, tone: "rainbow" } }, {}, theme).render(140))).toContain("unsupported version");
});

test("bars line up across providers even when one window label is longer", () => {
    const wide = { ...snapshot, quotas: [quotas[0]!, { ...quotas[2]!, windows: [...quotas[2]!.windows, { id: "7d-fable", label: "7d Fable", usedPct: 9, resetAt: now / 1000 + 7200 }] }] };
    const rows = content(report.quotaReportComponent(wide, theme).render(110)).split("\n").filter(line => /[━─]{6,}\s+\d+% used/.test(line));
    expect(rows.length).toBe(6);
    expect(new Set(rows.map(line => line.search(/[━─]{6,}/))).size).toBe(1);
});

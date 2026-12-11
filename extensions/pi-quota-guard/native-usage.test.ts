import { expect, test } from "bun:test";
import { readClaudeNativeUsage } from "./native-usage.ts";
const now = Date.parse("2026-11-03T14:00:00Z");
const report = (limits: unknown) => ({ session: { total_cost_usd: 0, model_usage: {} }, rate_limits: { limits } });
const limits = [
    { kind: "session", percent: 36, resets_at: "2026-11-03T18:00:00Z" },
    { kind: "weekly_all", percent: 20, resets_at: "2026-11-09T01:00:00Z" },
];
function fixture(body: unknown, version = "0.3.310") {
    let params: any, closed = false, calls = 0;
    return { get params() { return params; }, get closed() { return closed; }, get calls() { return calls; },
        loadSdk: async () => ({ version, query(p: any) {
            params = p; calls++;
            return Object.assign((async function* () {
                yield { type: "assistant", usage_report: body };
                yield { type: "result", subtype: "success", total_cost_usd: 0 };
            })(), { close() { closed = true; } });
        } }),
    };
}
test("native /usage reports fresh aggregate percentages with guarded no-model isolated options", async () => {
    const sdk = fixture(report(limits));
    const env = Object.freeze({ CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" });
    const q = await readClaudeNativeUsage({ agentDir: "/unused", env, now: () => now, loadSdk: sdk.loadSdk });
    expect(q.unavailable).toBeUndefined(); expect(q.source).toBe("claude-code:usage");
    expect(q.windows.map(w => [w.id, w.usedPct])).toEqual([["5h", 36], ["7d", 20]]);
    expect(q.windows.every(w => w.observedAt === now)).toBe(true);
    expect(sdk.params.prompt).toBe("/usage");
    expect(sdk.params.options.settingSources).toEqual([]); expect(sdk.params.options.persistSession).toBe(false);
    expect(sdk.params.options.tools).toEqual([]); expect(sdk.params.options.skills).toEqual([]); expect(sdk.params.options.plugins).toEqual([]); expect(sdk.params.options.strictMcpConfig).toBe(true);
    expect(sdk.params.options.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe("");
    for (const name of ["DISABLE_TELEMETRY", "DISABLE_ERROR_REPORTING", "DISABLE_AUTOUPDATER"]) expect(sdk.params.options.env[name]).toBe("1");
    expect(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe("1");
    expect((await sdk.params.options.hooks.UserPromptSubmit[0].hooks[0]()).decision).toBe("block");
    expect(sdk.closed).toBe(true);
});
test("native /usage null, missing, invalid and unrepresented scoped meters never invent availability", async () => {
    for (const body of [null, { ...report(null), rate_limits: null }, report([]), report([{ kind: "session", percent: "36" }]),
        report([...limits, { kind: "weekly_scoped", percent: 100, resets_at: null }]), report([limits[0], limits[0]]),
        {...report(limits), session:{total_cost_usd:1,model_usage:{}}}]) {
        const sdk = fixture(body);
        const q = await readClaudeNativeUsage({ agentDir: "/unused", env: {}, now: () => now, loadSdk: sdk.loadSdk });
        expect(q.unavailable).toBeDefined(); expect(q.windows).toEqual([]); expect(sdk.closed).toBe(true);
    }
});
test("native usage keeps partial windows missing and idle resets ineligible", async () => {
    const sdk = fixture(report([{ kind: "session", percent: 0, resets_at: null }]));
    const q = await readClaudeNativeUsage({ agentDir: "/unused", env: {}, now: () => now, loadSdk: sdk.loadSdk });
    expect(q.windows).toHaveLength(1); expect(q.windows[0]?.usedPct).toBe(0);
    expect(q.windows[0]?.resetAt).toBeUndefined(); expect(q.windows[0]?.resetEligible).toBe(false);
});
test("native command timeout closes the query without fallback or diagnostic-body disclosure", async () => {
    let closed = false, controller: AbortController | undefined;
    const q = await readClaudeNativeUsage({ agentDir: "/unused", env: {}, now: () => now, timeoutMs: 10,
        loadSdk: async () => ({ version:"0.3.310", query(params) {
            controller = params.options.abortController as AbortController;
            return Object.assign((async function* () { await new Promise(() => {}); })(), {close() { closed = true; }});
        } }) });
    expect(q.unavailable).toContain("timed out"); expect(q.windows).toEqual([]);
    expect(closed).toBe(true); expect(controller?.signal.aborted).toBe(true);
});

test("a supported structured usage contract is accepted across SDK releases", async () => {
    for (const version of ["0.3.308", "0.3.310", "0.3.311"]) {
        const sdk = fixture(report(limits), version);
        const q = await readClaudeNativeUsage({ agentDir: "/unused", env: {}, now: () => now, loadSdk: sdk.loadSdk });
        expect(q.unavailable).toBeUndefined(); expect(sdk.calls).toBe(1);
        expect(q.windows.map(w => w.usedPct)).toEqual([36, 20]);
    }
});
test("native usage retains known scoped weekly meters and rejects ambiguous scopes", async () => {
    const sdk = fixture(report([...limits, { kind: "weekly_scoped", percent: 0, resets_at: "2026-11-09T01:00:00Z",
        scope: { model: { display_name: "Sonnet" } } }]));
    const q = await readClaudeNativeUsage({ agentDir: "/unused", env: {}, now: () => now, loadSdk: sdk.loadSdk });
    expect(q.unavailable).toBeUndefined(); expect(q.windows).toHaveLength(3);
    expect(q.windows[2]).toMatchObject({ id: "7d-model-sonnet", label: "7d Sonnet", usedPct: 0, resetEligible: false });
    const blocked = fixture(report([...limits, { kind: "weekly_scoped", percent: 100, resets_at: "2026-11-09T01:00:00Z",
        scope: { model: { display_name: "Fable" } } }]));
    const limited = await readClaudeNativeUsage({ agentDir: "/unused", env: {}, now: () => now, loadSdk: blocked.loadSdk });
    expect(limited.status).toBe("limit reached");
    expect(limited.windows[2]).toMatchObject({ id: "7d-model-fable", usedPct: 100 });
});
test("missing query capability and explicit API-auth override do not start a native query", async () => {
    const unsupported = await readClaudeNativeUsage({ agentDir: "/unused", env: {}, now: () => now,
        loadSdk: async () => ({ version: "0.3.308" }) });
    expect(unsupported.unavailable).toContain("query");
    const sdk = fixture(report(limits));
    const q = await readClaudeNativeUsage({ agentDir: "/unused", env: { ANTHROPIC_API_KEY: "synthetic" }, now: () => now, loadSdk: sdk.loadSdk });
    expect(q.unavailable).toBeDefined(); expect(sdk.calls).toBe(0);
});

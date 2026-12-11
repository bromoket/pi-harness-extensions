import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import createQuotaGuard from "./index.ts";
const cleanup: Array<() => void> = [];
afterEach(() => { for (const f of cleanup.splice(0)) f(); });

test("production defaults wire shared reader, native Claude, structured report and file logger without old-account data", async () => {
    const root = mkdtempSync(join(tmpdir(), "quota-production-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const now = Date.now(), direct = `h.${Buffer.from(JSON.stringify({ aud: "https://api.openai.com/v1", scope: "chatgpt.tokens.use.direct" })).toString("base64url")}.s`;
    mkdirSync(join(root, "claude"));
    writeFileSync(join(root, "claude/.credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "synthetic-claude", expiresAt: now + 3600000 } }));
    writeFileSync(join(root, "auth.json"), JSON.stringify({ commandcode: { key: "synthetic-cc" }, openai: { access: direct, scopes: ["chatgpt.tokens.use.direct"] } }));
    writeFileSync(join(root, "quota-live.json"), JSON.stringify({ quotas: { chatgpt: { provider: "chatgpt", label: "Old account", fetchedAt: now - 60000, windows: [{ id: "5h", label: "5h", usedPct: 99 }] } } }));
    const handlers = new Map<string, Function>(), commands = new Map<string, any>(), entries: any[] = [], renderers: string[] = [], urls: string[] = [];
    const ctx: any = { hasUI: true, mode: "tui", model: { provider: "openai", id: "test" }, sessionManager: { getSessionId: () => "production", getEntries: () => [] }, ui: { setStatus() {}, notify() {} } };
    const pi: any = { on: (n: string, fn: Function) => handlers.set(n, fn), registerCommand: (n: string, c: unknown) => commands.set(n, c),
        registerEntryRenderer: (n: string) => renderers.push(n), appendEntry: (type: string, data: any) => entries.push({ type, data }) };
    const fetchImpl = (async (url: string | URL | Request) => {
        urls.push(String(url));
        if (String(url).includes("billing/credits")) return Response.json({ windowLimits: { fiveHour: { used: 1, cap: 10, resetAt: Math.floor(now / 1000) + 3600 }, weekly: { used: 2, cap: 10, resetAt: Math.floor(now / 1000) + 86400 } } });
        return Response.json({});
    }) as typeof fetch;
    createQuotaGuard(pi, { agentDir: root, env: { CLAUDE_CONFIG_DIR: join(root, "claude"), CODEX_HOME: join(root, "codex") }, now: () => now, fetchImpl,
        setTimer: () => 0, clearTimer() {} } as any);
    cleanup.unshift(() => handlers.get("session_shutdown")?.());
    // Fail before startup on the old implementation; it does not honor the new injected transport.
    expect(renderers).toContain("pi-quota-report");
    await handlers.get("session_start")!({}, ctx);
    await commands.get("quota").handler("", ctx);
    const report = entries.filter(e => e.type === "pi-quota-report").at(-1);
    expect(report).toBeDefined();
    expect(report.data.quotas.find((q: any) => q.provider === "chatgpt").windows).toEqual([]);
    expect(report.data.quotas.find((q: any) => q.provider === "chatgpt").unavailable).toContain("documented OpenAI plan API");
    expect(report.data.quotas.find((q: any) => q.provider === "chatgpt").source).toBe("openai-plan");
    expect(report.data.quotas.find((q: any) => q.provider === "claude").unavailable).toContain("native");
    expect(urls.every(url => url.startsWith("https://api.commandcode.ai/"))).toBe(true);
    expect(urls.length).toBeGreaterThan(0);
    const logs = readdirSync(join(root, "logs")).filter(f => f.endsWith(".jsonl")).map(f => readFileSync(join(root, "logs", f), "utf8")).join("");
    expect(logs).toContain("quota.refresh");
    expect(logs).not.toContain("synthetic-cc"); expect(logs).not.toContain("synthetic-claude");
});

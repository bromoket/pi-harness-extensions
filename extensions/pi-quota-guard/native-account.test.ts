import { afterEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import createQuotaGuard from "./index.ts";
import { createQuotaReader } from "./quota-reader.ts";
import type { s_quota } from "./providers.ts";
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const f of cleanup.splice(0)) await f(); });

test("native account switch drops the old account's unobserved windows in shared state and local reports", async () => {
    const root = await mkdtemp(join(tmpdir(), "quota-native-account-"));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, "claude")); await mkdir(join(root, "codex"));
    let clock = Date.now(), observed: Promise<unknown> | undefined;
    const hooks = new Map<string, Function>(), commands = new Map<string, any>(), entries: any[] = [];
    const env: NodeJS.ProcessEnv = { CLAUDE_CONFIG_DIR: join(root, "claude"), CODEX_HOME: join(root, "codex") };
    const credential = (accessToken: string) => writeFile(join(root, "claude/.credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken, expiresAt: clock + 3600000 } }));
    await writeFile(join(root, "auth.json"), JSON.stringify({ commandcode: { key: "synthetic" }, "openai-codex": { access: `h.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "synthetic" } })).toString("base64url")}.s` } }));
    await credential("synthetic-A");
    const fetchImpl = (async () => Response.json({})) as unknown as typeof fetch; // no external transport
    const reader = createQuotaReader({ agentDir: root, env, now: () => clock, fetchImpl });
    const ctx: any = { hasUI: true, mode: "tui", model: { provider: "claude-bridge", id: "test" }, sessionManager: { getSessionId: () => "same-session", getEntries: () => [] }, ui: { setStatus() {}, notify() {} } };
    createQuotaGuard({ on: (n: string, f: Function) => hooks.set(n, f), registerCommand: (n: string, c: unknown) => commands.set(n, c),
        registerEntryRenderer() {}, appendEntry: (type: string, data: unknown) => entries.push({ type, data }) }, {
        agentDir: root, env, now: () => clock, fetchImpl, setTimer: () => 0, clearTimer() {},
        quotaReader: { read: reader.read, observe: (provider, quota) => { observed = reader.observe(provider, quota); return observed as Promise<s_quota | void>; } },
    });
    cleanup.unshift(() => hooks.get("session_shutdown")?.());
    async function barrier() {
        expect(observed).toBeDefined();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try { await Promise.race([observed, new Promise((_, reject) => { timer = setTimeout(() => reject(Error("observation deadline")), 3000); })]); }
        finally { if (timer) clearTimeout(timer); }
    }
    const headers = (weekly: boolean) => ({ "anthropic-ratelimit-unified-5h-utilization": weekly ? "0.2" : "0.1",
        "anthropic-ratelimit-unified-5h-reset": String(clock / 1000 + 3600),
        ...(weekly ? { "anthropic-ratelimit-unified-7d-utilization": "0.5", "anthropic-ratelimit-unified-7d-reset": String(clock / 1000 + 604800) } : {}) });
    await hooks.get("session_start")!({}, ctx);
    await hooks.get("after_provider_response")!({ headers: headers(true) }, ctx); await barrier();
    const a = JSON.parse(await readFile(join(root, "quota-reader-claude.json"), "utf8"));
    // Same-identity partial updates legitimately retain the original weekly observation.
    clock += 1000; await hooks.get("after_provider_response")!({ headers: headers(false) }, ctx); await barrier();
    const same = JSON.parse(await readFile(join(root, "quota-reader-claude.json"), "utf8"));
    expect(same.quota.windows.find((w: any) => w.id === "7d").observedAt).toBe(a.quota.windows.find((w: any) => w.id === "7d").observedAt);
    clock += 1000; await credential("synthetic-B");
    await hooks.get("after_provider_response")!({ headers: headers(false) }, ctx); await barrier();
    const b = JSON.parse(await readFile(join(root, "quota-reader-claude.json"), "utf8"));
    expect(b.identity).not.toBe(a.identity);
    expect(b.quota.windows.map((w: any) => w.id)).toEqual(["5h"]);
    await commands.get("quota").handler("", ctx);
    const report = entries.filter(e => e.type === "pi-quota-report").at(-1);
    expect(report.data.quotas.find((q: any) => q.provider === "claude").windows.map((w: any) => w.id)).toEqual(["5h"]);
    // API-mode response metadata must not be ingested as this CLI subscription's observations.
    const snapshots = await readFile(join(root, "quota-snapshots.json"), "utf8");
    env.ANTHROPIC_API_KEY = "synthetic-api"; observed = undefined;
    await hooks.get("after_provider_response")!({ headers: headers(true) }, ctx);
    expect(observed).toBeUndefined();
    expect(await readFile(join(root, "quota-snapshots.json"), "utf8")).toBe(snapshots);
    await commands.get("quota").handler("", ctx);
    expect(entries.filter(e => e.type === "pi-quota-report").at(-1).data.quotas.find((q: any) => q.provider === "claude").windows).toEqual([]);
});

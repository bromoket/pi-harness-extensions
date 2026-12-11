import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { s_provider_id, s_quota } from "./providers.ts";
import { createRemoteQuotaReader, quotaServiceUrl } from "./remote-reader.ts";

const NOW = 1_800_000_000_000;
const quota = (provider: s_provider_id, usedPct = 10): s_quota => ({ provider, label: provider, fetchedAt: NOW, observedAt: NOW, source: "service-test", windows: [{ id: "5h", label: "5h", usedPct, observedAt: NOW }] });
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

function service(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
    const calls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input); calls.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`);
        return handler(url, init);
    }) as typeof fetch;
    return { calls, fetchImpl };
}
const snapshot = (quotas: Partial<Record<s_provider_id, s_quota>>) => Response.json({ version: 1, generatedAt: NOW, quotas });

test("one snapshot request serves every provider within the TTL; no provider endpoints are called", async () => {
    let clock = NOW;
    const { calls, fetchImpl } = service(() => snapshot({ claude: quota("claude"), chatgpt: quota("chatgpt", 95), commandcode: quota("commandcode") }));
    const reader = createRemoteQuotaReader({ url: "http://svc:8795/", fetchImpl, now: () => clock, snapshotTtlMs: 20000 });
    const [claude, chatgpt] = await Promise.all([reader.read("claude"), reader.read("chatgpt"), reader.read("commandcode")]);
    expect(claude.windows[0]?.usedPct).toBe(10);
    expect(chatgpt.windows[0]?.usedPct).toBe(95);
    expect(calls).toEqual(["GET /v1/quota"]);
    clock += 20001; await reader.read("claude");
    expect(calls).toEqual(["GET /v1/quota", "GET /v1/quota"]);
});

test("forced read goes through the service's refresh (which keeps provider cooldowns)", async () => {
    const { calls, fetchImpl } = service(url => url.includes("/refresh/") ? Response.json({ quota: quota("claude", 40) }) : snapshot({}));
    const reader = createRemoteQuotaReader({ url: "http://svc:8795", fetchImpl, now: () => NOW });
    expect((await reader.read("claude", { force: true, reason: "manual" })).windows[0]?.usedPct).toBe(40);
    expect(calls).toEqual(["POST /v1/refresh/claude"]);
});

test("unreachable service keeps the last real reading (aging honestly), else reports unavailable", async () => {
    let up = true;
    const events: string[] = [];
    const { fetchImpl } = service(() => { if (!up) throw new TypeError("fetch failed"); return snapshot({ claude: quota("claude", 33) }); });
    const reader = createRemoteQuotaReader({ url: "http://svc:8795", fetchImpl, now: () => NOW, snapshotTtlMs: 0, log: (_level, event) => { events.push(event); } });
    await reader.read("claude");
    up = false;
    const kept = await reader.read("claude");
    expect(kept.windows[0]).toMatchObject({ usedPct: 33, observedAt: NOW });
    expect(kept.fromCache).toBe(true);
    const none = await reader.read("chatgpt");
    expect(none.windows).toEqual([]);
    expect(none.unavailable).toBe("quota service unreachable");
    expect(none.failure?.kind).toBe("network");
    expect(events).toContain("quota.service-unreachable");
});

test("a provider the service has not read yet is unavailable, not silently empty", async () => {
    const { fetchImpl } = service(() => snapshot({ claude: quota("claude") }));
    const result = await createRemoteQuotaReader({ url: "http://svc", fetchImpl, now: () => NOW }).read("commandcode");
    expect(result.unavailable).toContain("no reading");
});

test("an unsupported snapshot version is rejected", async () => {
    const { fetchImpl } = service(() => Response.json({ version: 2, quotas: { claude: quota("claude") } }));
    expect((await createRemoteQuotaReader({ url: "http://svc", fetchImpl, now: () => NOW }).read("claude")).unavailable).toBe("quota service unreachable");
});

test("local observations: newer windows win per window and clear a failed state; the checker catching up drops them", async () => {
    let clock = NOW, serviceQuota: s_quota = { ...quota("claude", 10), unavailable: "HTTP 429", failure: { kind: "throttled" } };
    const { calls, fetchImpl } = service(() => snapshot({ claude: serviceQuota }));
    const reader = createRemoteQuotaReader({ url: "http://svc", fetchImpl, now: () => clock, snapshotTtlMs: 0 });
    await reader.read("claude");
    clock = NOW + 60_000;
    const local: s_quota = { provider: "claude", label: "Claude", fetchedAt: clock, source: "native-response", windows: [{ id: "5h", label: "5h", usedPct: 61, observedAt: clock }] };
    const merged = await reader.observe("claude", local);
    expect(merged?.windows[0]).toMatchObject({ usedPct: 61, observedAt: clock });
    expect(merged?.failure).toBeUndefined();
    await Bun.sleep(5);
    expect(calls.filter(call => call.startsWith("POST"))).toEqual(["POST /v1/observe/claude"]); // shared with the checker
    expect((await reader.read("claude")).windows[0]?.usedPct).toBe(61);
    serviceQuota = { ...quota("claude", 70), fetchedAt: clock + 1, observedAt: clock + 1, windows: [{ id: "5h", label: "5h", usedPct: 70, observedAt: clock + 1 }] };
    expect((await reader.read("claude")).windows[0]?.usedPct).toBe(70);
    expect(await reader.observe("claude", { ...local, windows: [] })).toBeUndefined();
});

// The checker lives beside this extension in pi-harness-config; exported copies without it skip this test.
// Loaded through computed paths so type-checking an exported copy does not resolve the absent service.
const CHECKER = join(import.meta.dir, "../../services/quota-checker/src");
const checkerModule = (name: string): Promise<any> => import(join(CHECKER, name));
test.skipIf(!existsSync(join(CHECKER, "server.ts")))("end to end over HTTP with the real standalone checker server", async () => {
    const { createChecker } = await checkerModule("checker.ts");
    const { createHandler } = await checkerModule("server.ts");
    const { createMemoryStore } = await checkerModule("store.ts");
    const store = createMemoryStore();
    store.credentials.set("claude", { type: "account-key", key: "synthetic", obtainedAt: NOW });
    const checker = createChecker({ store, providers: [{ id: "claude", label: "Claude", observableWindows: ["5h", "7d"], renew: async (c: unknown) => c,
        fetchQuota: async () => ({ provider: "claude", label: "Claude", fetchedAt: Date.now(), observedAt: Date.now(), windows: [{ id: "7d", label: "7d", usedPct: 23, observedAt: Date.now() }] }) }] });
    await checker.tick();
    const handle = createHandler(checker, async () => true);
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request, srv) => handle(request, srv.requestIP(request)?.address ?? "") });
    try {
        const reader = createRemoteQuotaReader({ url: `http://127.0.0.1:${server.port}` });
        expect((await reader.read("claude")).windows[0]).toMatchObject({ id: "7d", usedPct: 23 });
        expect((await reader.read("chatgpt")).unavailable).toContain("no reading");
        expect((await reader.read("claude", { force: true, reason: "manual" })).windows[0]?.usedPct).toBe(23);
        // An observation reaches the checker and becomes part of what every instance reads.
        const fresh = Date.now();
        await reader.observe("claude", { provider: "claude", label: "Claude", fetchedAt: fresh, windows: [{ id: "5h", label: "5h", usedPct: 64, observedAt: fresh }] });
        await Bun.sleep(50);
        expect(checker.snapshot().quotas.claude?.windows.find((w: { id: string }) => w.id === "5h")?.usedPct).toBe(64);
    } finally { server.stop(true); }
});

test("service URL: env overrides config; config can be disabled; absent means local readers", async () => {
    const dir = await mkdtemp(join(tmpdir(), "quota-service-config-")); roots.push(dir);
    expect(quotaServiceUrl(dir, {})).toBeUndefined();
    await writeFile(join(dir, "quota-service.json"), JSON.stringify({ url: "http://quota.example.test:8795" }));
    expect(quotaServiceUrl(dir, {})).toBe("http://quota.example.test:8795");
    expect(quotaServiceUrl(dir, { PI_QUOTA_SERVICE_URL: "http://other" })).toBe("http://other");
    expect(quotaServiceUrl(dir, { PI_QUOTA_SERVICE_URL: "" })).toBeUndefined();
    await writeFile(join(dir, "quota-service.json"), JSON.stringify({ url: "http://quota.example.test:8795", enabled: false }));
    expect(quotaServiceUrl(dir, {})).toBeUndefined();
});

test("history: fetched with the requested points, cached for 2 min, last good kept while unreachable", async () => {
    let clock = NOW, up = true;
    const body = { version: 1, history: { claude: { "5h": { span: 18000, points: [1, 2] } } } };
    const { calls, fetchImpl } = service(url => { if (!up) throw new TypeError("fetch failed"); return url.includes("/v1/history") ? Response.json(body) : snapshot({}); });
    const reader = createRemoteQuotaReader({ url: "http://svc", fetchImpl, now: () => clock });
    expect(await reader.history(32)).toEqual(body.history);
    expect(await reader.history(32)).toEqual(body.history);
    expect(calls).toEqual(["GET /v1/history"]);
    clock += 120_001; up = false;
    expect(await reader.history(32)).toEqual(body.history);   // unreachable: last good
    expect(calls).toHaveLength(2);
});

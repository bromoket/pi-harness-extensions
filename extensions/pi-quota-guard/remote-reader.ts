// Reads quota from a standalone quota checker service (quota-checker) instead of polling
// providers from this instance. No local provider requests are made in this mode. Fresh observations from
// this instance's own model responses (e.g. Claude's anthropic-ratelimit-unified-* headers) are merged
// locally per window, newer wins, and reported to the checker so every instance shares them.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { s_accounts, s_health, s_history, s_provider_id, s_quota } from "./providers.ts";
import type { TelemetryEvent } from "./telemetry.ts";
import type { QuotaReadReason, QuotaReaderLog } from "./quota-reader.ts";
import type { SharedCache } from "./shared-cache.ts";

export const QUOTA_SERVICE_CONFIG = "quota-service.json";
const PROVIDERS: readonly s_provider_id[] = ["claude", "chatgpt", "commandcode"];
const LABEL: Record<s_provider_id, string> = { claude: "Claude", chatgpt: "ChatGPT (openai-codex)", commandcode: "Command Code" };

export type RemoteQuotaReaderOptions = {
    url: string; fetchImpl?: typeof fetch; now?: () => number; log?: QuotaReaderLog;
    /** One snapshot serves every provider read within this window. */
    snapshotTtlMs?: number; timeoutMs?: number;
    /** Host-wide cache: every session on this machine shares one fetch per TTL per path. */
    shared?: SharedCache;
};

/** `PI_QUOTA_SERVICE_URL`, else `<agentDir>/quota-service.json` `{ "url": … , "enabled": true }`. */
export function quotaServiceUrl(agentDir: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
    if (env.PI_QUOTA_SERVICE_URL !== undefined) return env.PI_QUOTA_SERVICE_URL.trim() || undefined;
    const path = join(agentDir, QUOTA_SERVICE_CONFIG);
    if (!existsSync(path)) return undefined;
    const config = JSON.parse(readFileSync(path, "utf8")) as { url?: unknown; enabled?: unknown };
    return config.enabled !== false && typeof config.url === "string" && config.url ? config.url : undefined;
}

export function createRemoteQuotaReader(options: RemoteQuotaReaderOptions) {
    const fetchImpl = options.fetchImpl ?? fetch, now = options.now ?? Date.now;
    const shared = options.shared;
    // With a host-wide cache the checker is read ~once per second for the whole machine; the
    // in-process memo only collapses the three per-provider reads of one tick.
    const ttl = options.snapshotTtlMs ?? (shared ? 1000 : 20000), localTtl = shared ? Math.min(ttl, 500) : ttl, timeout = options.timeoutMs ?? 8000, base = options.url.replace(/\/+$/, "");
    const log: QuotaReaderLog = (level, event, fields) => { try { options.log?.(level, event, fields); } catch { /* observers cannot break reads */ } };
    const lastGood = new Map<s_provider_id, s_quota>();
    const observed = new Map<s_provider_id, s_quota>();
    let snapshot: { at: number; quotas: Partial<Record<s_provider_id, s_quota>> } | undefined;
    let pending: Promise<Partial<Record<s_provider_id, s_quota>>> | undefined;
    let historyCache: { at: number; points: number; value: s_history } | undefined;
    /** Small cached GETs (accounts, telemetry summary): the last good value survives an outage. */
    const cached = new Map<string, { at: number; value: unknown; pending?: Promise<unknown> }>();
    function cachedGet<T>(path: string, ttlMs: number, pick: (body: any) => T | undefined): Promise<T | undefined> {
        if (shared) return shared.get(path, ttlMs, async () => (await call(path)).json())
            .then(entry => entry === undefined ? undefined : pick(entry.body))
            .catch(error => { log("debug", "quota.service-get-failed", { path: path.split("?")[0], error: error instanceof Error ? error.message : String(error) }); return undefined; });
        const entry = cached.get(path);
        if (entry && entry.value !== undefined && now() - entry.at < ttlMs) return Promise.resolve(entry.value as T);
        if (entry?.pending) return entry.pending as Promise<T | undefined>;
        const pending = (async () => {
            try {
                const value = pick(await (await call(path)).json());
                if (value === undefined) throw new Error("unsupported payload");
                cached.set(path, { at: now(), value });
                return value;
            } catch (error) {
                log("debug", "quota.service-get-failed", { path: path.split("?")[0], error: error instanceof Error ? error.message : String(error) });
                const old = cached.get(path);
                if (old) delete old.pending;
                return old?.value as T | undefined;
            }
        })();
        cached.set(path, { at: entry?.at ?? 0, value: entry?.value, pending });
        return pending;
    }
    let historyPending: Promise<s_history | undefined> | undefined;

    async function call(path: string, init?: RequestInit): Promise<Response> {
        const response = await fetchImpl(`${base}${path}`, { ...init, signal: AbortSignal.timeout(timeout) });
        if (!response.ok) throw new Error(`quota service HTTP ${response.status}`);
        return response;
    }
    function remember(quota: s_quota | undefined, provider: s_provider_id): s_quota | undefined {
        if (!quota || quota.provider !== provider || !Array.isArray(quota.windows)) return undefined;
        if (quota.windows.length) lastGood.set(provider, quota);
        return withObservations(quota, provider);
    }
    /** Per window, a newer local observation wins over the checker's reading; never the reverse. */
    function withObservations(quota: s_quota, provider: s_provider_id): s_quota {
        const local = observed.get(provider);
        if (!local) return quota;
        const age = (window: s_quota["windows"][number], owner: s_quota) => window.observedAt ?? owner.observedAt ?? owner.fetchedAt;
        const windows = new Map(quota.windows.map(window => [window.id, window]));
        let newer = false;
        for (const window of local.windows) {
            const remote = windows.get(window.id);
            if (!remote || age(window, local) > age(remote, quota)) { windows.set(window.id, { ...window, observedAt: age(window, local) }); newer = true; }
        }
        if (!newer) { observed.delete(provider); return quota; } // the checker has caught up
        const merged = [...windows.values()];
        const observedAt = Math.min(...merged.map(window => window.observedAt ?? quota.fetchedAt));
        // Fresh local data is real data: it clears an unavailable/failed checker state for display.
        return { ...quota, windows: merged, observedAt, unavailable: undefined, failure: undefined, fromCache: false };
    }
    /** Unreachable service: keep the last real reading (its windows age honestly), never invent data. */
    function unreachable(provider: s_provider_id, error: unknown): s_quota {
        log("warn", "quota.service-unreachable", { provider, error: error instanceof Error ? error.message : String(error) });
        const at = now(), old = lastGood.get(provider);
        if (old) return { ...withObservations(old, provider), fromCache: true };
        return { provider, label: LABEL[provider], windows: [], fetchedAt: at, attemptedAt: at,
            unavailable: "quota service unreachable", failure: { kind: "network" }, source: "quota-service" };
    }
    async function quotas(): Promise<Partial<Record<s_provider_id, s_quota>>> {
        if (snapshot && now() - snapshot.at < localTtl) return snapshot.quotas;
        pending ??= (async () => {
            try {
                const raw = shared ? (await shared.get("/v1/quota", ttl, async () => (await call("/v1/quota")).json()))?.body
                    : await (await call("/v1/quota")).json();
                const body = (raw ?? {}) as { version?: unknown; quotas?: Partial<Record<s_provider_id, s_quota>> };
                if (body.version !== 1 || !body.quotas || typeof body.quotas !== "object") throw new Error("unsupported quota service snapshot");
                snapshot = { at: now(), quotas: body.quotas };
                return body.quotas;
            } finally { pending = undefined; }
        })();
        return pending;
    }
    return {
        /** True: reads are cheap host-shared cache hits, so callers may tick every second. */
        live: Boolean(shared),
        /** AgentRouter per-key spend/usage/health; cached 60 s. */
        accounts(): Promise<s_accounts | undefined> {
            return cachedGet("/v1/accounts", shared ? 15_000 : 60_000, body => body?.version === 1 && Array.isArray(body.agentrouter) ? { agentrouter: body.agentrouter } : undefined);
        },
        /** Shared provider health from every harness over `hours`; cached 60 s. */
        telemetrySummary(hours = 24): Promise<s_health | undefined> {
            return cachedGet(`/v1/telemetry?hours=${hours}`, shared ? 15_000 : 60_000, body => body?.version === 1 && body.providers && typeof body.providers === "object" ? body.providers : undefined);
        },
        /** Sends a telemetry batch; rejects on failure so the reporter keeps the batch for the next flush. */
        async telemetry(events: TelemetryEvent[]): Promise<void> {
            await call("/v1/telemetry", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ events }) });
        },
        /** Usage history for trend sparklines; cached 2 min; undefined while unreachable. */
        history(points = 32): Promise<s_history | undefined> {
            if (shared) return cachedGet(`/v1/history?points=${points}`, 30_000, body => body?.version === 1 && body.history && typeof body.history === "object" ? body.history as s_history : undefined);
            if (historyCache && historyCache.points === points && now() - historyCache.at < 120_000) return Promise.resolve(historyCache.value);
            historyPending ??= (async () => {
                try {
                    const body = await (await call(`/v1/history?points=${points}`)).json() as { version?: unknown; history?: s_history };
                    if (body.version !== 1 || !body.history || typeof body.history !== "object") throw new Error("unsupported history payload");
                    historyCache = { at: now(), points, value: body.history };
                    return body.history;
                } catch (error) {
                    log("debug", "quota.service-history-failed", { error: error instanceof Error ? error.message : String(error) });
                    return historyCache?.value;
                } finally { historyPending = undefined; }
            })();
            return historyPending;
        },
        async read(provider: s_provider_id, request: { force?: boolean; reason?: QuotaReadReason } = {}): Promise<s_quota> {
            try {
                if (request.force) {
                    const body = await (await call(`/v1/refresh/${provider}`, { method: "POST" })).json() as { quota?: s_quota };
                    snapshot = undefined; shared?.invalidate("/v1/quota");
                    return remember(body.quota, provider) ?? unreachable(provider, new Error("invalid refresh response"));
                }
                const quota = remember((await quotas())[provider], provider);
                if (quota) return quota;
                const at = now();
                return { provider, label: LABEL[provider], windows: [], fetchedAt: at, attemptedAt: at,
                    unavailable: "quota service has no reading for this provider yet", failure: { kind: "unavailable" }, source: "quota-service" };
            } catch (error) { return unreachable(provider, error); }
        },
        async observe(provider: s_provider_id, quota: s_quota): Promise<s_quota | undefined> {
            if (!PROVIDERS.includes(provider) || quota.provider !== provider || !Array.isArray(quota.windows) || !quota.windows.length || quota.fetchedAt > now()) return undefined;
            const at = quota.observedAt ?? quota.fetchedAt;
            const previous = observed.get(provider);
            const windows = new Map(previous?.windows.map(window => [window.id, window]));
            for (const window of quota.windows) windows.set(window.id, { ...window, observedAt: window.observedAt ?? at });
            observed.set(provider, { ...quota, windows: [...windows.values()] });
            // Share it: the checker merges client observations so every instance sees live data.
            const report = quota.windows.filter(window => window.id === "5h" || window.id === "7d")
                .map(window => ({ id: window.id, usedPct: window.usedPct, observedAt: window.observedAt ?? at, ...(window.resetAt === undefined ? {} : { resetAt: window.resetAt }) }));
            if (report.length) void call(`/v1/observe/${provider}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ windows: report }) })
                .then(() => { snapshot = undefined; shared?.invalidate("/v1/quota"); })
                .catch(error => log("debug", "quota.service-observe-failed", { provider, error: error instanceof Error ? error.message : String(error) }));
            const base = lastGood.get(provider) ?? { provider, label: LABEL[provider], windows: [], fetchedAt: at, source: "native-response" };
            return withObservations(base, provider);
        },
    };
}

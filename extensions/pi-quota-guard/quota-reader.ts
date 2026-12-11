import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFile, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { quotaStateRoot } from "./state.ts";
import { QUOTA_FETCH_INTERVAL_MS } from "./cadence.ts";
import { nativeClaudeUsageEligible, readClaudeNativeUsage } from "./native-usage.ts";
import { fetchChatGpt, fetchClaude, fetchCommandCode, readCredentials, type s_credentials, type s_provider_id, type s_quota } from "./providers.ts";

export type QuotaReadReason = "poll" | "manual" | "scheduled-reset" | "exhaustion";
export type QuotaReaderLog = (level: "debug" | "info" | "warn" | "error", event: string, fields?: Record<string, unknown>) => void;
export type QuotaReaderOptions = {
    agentDir: string; env?: NodeJS.ProcessEnv; now?: () => number; fetchImpl?: typeof fetch; log?: QuotaReaderLog;
    /** Injectable boundaries; production callers normally need only the fields above. */
    home?: string; loadCredentials?: () => Record<s_provider_id, s_credentials>;
    runClaudeAuthStatus?: () => Promise<void>; readNativeUsage?: () => Promise<s_quota>; random?: () => number;
    healthyTtlMs?: Partial<Record<s_provider_id, number>>; waitMs?: number; leaseMs?: number;
};

type ReaderState = { version: 1; identity: string; revision: string; quota: s_quota; failures: number;
    nextAt: number; cooldownUntil: number; cooldownFailure?: s_quota["failure"]; authRetryAt?: number; authCredential?: string };
type LockOwner = { pid: number; id: string; at: number; start?: string };
const TTL = { claude: QUOTA_FETCH_INTERVAL_MS, chatgpt: QUOTA_FETCH_INTERVAL_MS, commandcode: QUOTA_FETCH_INTERVAL_MS };
const LABEL = { claude: "Claude", chatgpt: "ChatGPT", commandcode: "Command Code" };
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
function validQuota(value: unknown, provider: s_provider_id): value is s_quota {
    if (!value || typeof value !== "object") return false;
    const q = value as s_quota;
    return q.provider === provider && typeof q.label === "string" && finite(q.fetchedAt)
        && (q.observedAt === undefined || finite(q.observedAt)) && Array.isArray(q.windows)
        && q.windows.length <= 32 && q.windows.every(w => w && typeof w.id === "string" && typeof w.label === "string"
            && finite(w.usedPct) && (w.observedAt === undefined || finite(w.observedAt))
            && (w.resetAt === undefined || finite(w.resetAt)));
}
function identity(credential: s_credentials): string {
    // Account scope survives token renewal where the provider supplies an id; otherwise opaque
    // tokens intentionally cannot inherit another credential's quota cache. Never persist the token.
    return hash(`${credential.source}\0${credential.accountId ?? credential.accessToken ?? "none"}`);
}
function blank(provider: s_provider_id, at: number, message: string, kind: NonNullable<s_quota["failure"]>["kind"] = "unavailable"): s_quota {
    return { provider, label: LABEL[provider], windows: [], fetchedAt: at, attemptedAt: at, unavailable: message, failure: { kind } };
}
async function stateRead(path: string, provider: s_provider_id): Promise<ReaderState | undefined> {
    try {
        const metadata = await lstat(path);
        if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > 262144) throw Error("invalid quota cache file");
        const s = JSON.parse(await readFile(path, "utf8")) as ReaderState;
        if (s.version !== 1 || !/^[a-f0-9]{64}$/.test(s.identity) || typeof s.revision !== "string"
            || !finite(s.nextAt) || !finite(s.cooldownUntil) || !finite(s.failures) || !validQuota(s.quota, provider)) throw Error("invalid quota cache schema");
        return s;
    } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}
async function stateWrite(path: string, state: ReaderState): Promise<void> {
    const temp = `${path}.${randomUUID()}.tmp`;
    try { await writeFile(temp, JSON.stringify(state) + "\n", { flag: "wx", mode: 0o600 }); await rename(temp, path); }
    finally { await rm(temp, { force: true }); }
}
function alive(pid: number): boolean {
    try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}
let ownStart: { value: string | undefined } | undefined;
/**
 * A process's start time, which distinguishes a reused PID from the original lock owner. Linux reads
 * /proc (clock ticks since boot); macOS and the BSDs ask `ps`; Windows asks PowerShell for StartTime.
 * Owner and checker use the same source, so the strings compare. Undefined when it cannot be read.
 */
export function processStart(pid: number): string | undefined {
    if (pid === process.pid && ownStart) return ownStart.value;
    const value = readProcessStart(pid);
    if (pid === process.pid) ownStart = { value };
    return value;
}
function readProcessStart(pid: number): string | undefined {
    if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
    try {
        if (process.platform === "linux") {
            const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
            return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
        }
        const run = process.platform === "win32"
            ? spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
                `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`], { encoding: "utf8", timeout: 10_000, windowsHide: true })
            : spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 5_000, env: { ...process.env, LC_ALL: "C" } });
        const text = run.status === 0 ? run.stdout.trim().replace(/\s+/g, " ") : "";
        return text || undefined;
    } catch { return undefined; }
}
function ownerGone(owner: LockOwner | undefined): boolean {
    if (!owner || !alive(owner.pid)) return true;
    const start = owner.start === undefined ? undefined : processStart(owner.pid);
    return start !== undefined && start !== owner.start;
}
async function ownerRead(path: string): Promise<LockOwner | undefined> {
    try {
        const m = await lstat(join(path, "owner.json"));
        if (!m.isFile() || m.size > 4096 || m.isSymbolicLink()) return undefined;
        const o = JSON.parse(await readFile(join(path, "owner.json"), "utf8")) as LockOwner;
        return Number.isSafeInteger(o.pid) && o.pid > 0 && typeof o.id === "string" && finite(o.at)
            && (o.start === undefined || typeof o.start === "string") ? o : undefined;
    } catch { return undefined; }
}
/** Expired coordination leftovers next to a lock: pre-2026-11-18 `.reap` dirs and orphaned reap tombs. */
async function sweepLeftovers(path: string, leaseMs: number): Promise<void> {
    const parent = dirname(path), base = basename(path);
    for (const name of await readdir(parent).catch(() => [] as string[])) {
        if (name !== `${base}.reap` && !name.startsWith(`${base}.dead-`)) continue;
        const metadata = await lstat(join(parent, name)).catch(() => undefined);
        if (metadata?.isDirectory() && !metadata.isSymbolicLink() && Date.now() - metadata.mtimeMs > leaseMs)
            await rm(join(parent, name), { recursive: true, force: true });
    }
}
async function acquire(path: string, waitMs: number, leaseMs: number, log: QuotaReaderLog): Promise<(() => Promise<void>) | undefined> {
    const deadline = performance.now() + waitMs;
    let swept = false;
    do {
        try {
            await mkdir(path, { mode: 0o700 });
            const owner: LockOwner = { pid: process.pid, id: randomUUID(), at: Date.now(), start: processStart(process.pid) };
            try { await writeFile(join(path, "owner.json"), JSON.stringify(owner), { flag: "wx", mode: 0o600 }); }
            catch (error) { await rm(path, { recursive: true, force: true }); throw error; }
            return async () => { if ((await ownerRead(path))?.id === owner.id) await rm(path, { recursive: true, force: true }); };
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
        const metadata = await lstat(path).catch(() => undefined);
        if (metadata && (!metadata.isDirectory() || metadata.isSymbolicLink())) throw Error("invalid quota lock path");
        if (metadata && Date.now() - metadata.mtimeMs > leaseMs) {
            if (!swept) { swept = true; await sweepLeftovers(path, leaseMs); }
            // Only a dead/unknown expired owner can be removed; never steal an active process's lock
            // based on elapsed wall time or a slow endpoint. The atomic rename leaves no shared reaper
            // state behind if this process dies mid-reap (a stranded `.reap` dir once blocked quota
            // reads for every instance until it was removed by hand).
            const owner = await ownerRead(path);
            if (ownerGone(owner)) {
                const tomb = `${path}.dead-${randomUUID().slice(0, 8)}`;
                let moved = false;
                try { await rename(path, tomb); moved = true; }
                catch (error) { if (!["ENOENT", "EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error; }
                if (moved) {
                    const taken = await ownerRead(tomb), age = await lstat(tomb).then(m => Date.now() - m.mtimeMs, () => Infinity);
                    if (taken?.id === owner?.id && age > leaseMs) {
                        await rm(tomb, { recursive: true, force: true });
                        log("info", "quota.lock-reaped", { lock: basename(path), ownerPid: owner?.pid });
                    } else {
                        // Lost a race: another reaper freed it and a live process re-acquired it. Hand it back.
                        await rename(tomb, path).catch(() => undefined);
                    }
                }
            }
        }
        if (performance.now() < deadline) await sleep(25);
    } while (performance.now() < deadline);
    return undefined;
}
function nativeAuthStatus(env: NodeJS.ProcessEnv): Promise<void> {
    return new Promise((resolve, reject) => {
        // Auth/status only: no prompt, login, refresh-token implementation, or output disclosure.
        execFile("claude", ["auth", "status"], { env, timeout: 10000, killSignal: "SIGKILL", maxBuffer: 16384, windowsHide: true }, error => {
            if (error) reject(new Error("Claude CLI authentication status failed")); else resolve();
        });
    });
}

export function createQuotaReader(options: QuotaReaderOptions): {
    read(provider: s_provider_id, options?: { force?: boolean; reason?: QuotaReadReason }): Promise<s_quota>;
    observe(provider: s_provider_id, quota: s_quota): Promise<s_quota | undefined>;
} {
    const now = options.now ?? Date.now, random = options.random ?? Math.random;
    const env = options.env ?? process.env, root = quotaStateRoot(options.agentDir);
    const load = options.loadCredentials ?? (() => readCredentials(root, options.home ?? homedir(), env));
    const log: QuotaReaderLog = (level, event, fields) => { try { options.log?.(level, event, fields); } catch { /* observers cannot break IO */ } };
    const inflight = new Map<s_provider_id, Promise<s_quota>>();
    const paths = (provider: s_provider_id) => ({ state: join(root, `quota-reader-${provider}.json`), lock: join(root, `quota-reader-${provider}.lock`) });
    const ttl = (provider: s_provider_id) => Math.max(1000, options.healthyTtlMs?.[provider] ?? TTL[provider]);
    async function locked<T>(provider: s_provider_id, action: (path: string) => Promise<T>, waitMs = options.waitMs ?? 2000): Promise<T | undefined> {
        // Do not create arbitrary nonexistent agent directories; an unavailable shared gate means
        // no HTTP request, rather than an uncoordinated process-local fallback storm.
        if (!(await stat(root)).isDirectory()) throw Error("agent directory unavailable");
        const p = paths(provider), leaseMs = options.leaseMs ?? 90000, release = await acquire(p.lock, waitMs, leaseMs, log);
        if (!release) {
            const owner = await ownerRead(p.lock), age = await lstat(p.lock).then(m => Date.now() - m.mtimeMs, () => undefined);
            const stuck = age !== undefined && age > leaseMs;
            log(stuck ? "warn" : "debug", "quota.lock-busy", { provider, ownerPid: owner?.pid, ownerAlive: owner ? !ownerGone(owner) : false, ageMs: age, stuck });
            return undefined;
        }
        try { return await action(p.state); } finally { await release(); }
    }
    function failureState(provider: s_provider_id, credential: s_credentials, q: s_quota, old?: ReaderState): ReaderState {
        const at = now(), failures = Math.min(20, (old?.failures ?? 0) + 1);
        const delay = Math.min(1800000, 30000 * 2 ** (failures - 1));
        // Native /usage does not expose HTTP status/Retry-After on a null report. Stay sparse;
        // never turn that opaque failure into a fresh observation or a rapid subprocess loop.
        const nativeFloor = provider === "claude" && env.PI_QUOTA_CLAUDE_SOURCE !== "compat" ? TTL.claude : 0;
        const floor = Math.max(nativeFloor, q.failure?.kind === "auth" ? 300000 : q.failure?.kind === "throttled" ? 60000 : delay);
        const jitter = Math.floor(delay * 0.1 * Math.max(0, Math.min(1, random())));
        const nextAt = at + Math.max(q.retryAfterMs ?? 0, floor, delay + jitter);
        const good = old?.quota.windows.length ? old.quota : undefined;
        return { version: 1, identity: identity(credential), revision: randomUUID(), failures, nextAt, cooldownUntil: nextAt,
            cooldownFailure: { kind: q.failure?.kind ?? "unavailable", ...q.failure, nextRetryAt: nextAt },
            quota: { ...good, ...q, windows: good?.windows ?? [], fetchedAt: good?.fetchedAt ?? q.fetchedAt,
                observedAt: good?.observedAt, source: good?.source ?? q.source ?? credential.source, attemptedAt: at,
                nextRetryAt: nextAt, failure: { kind: q.failure?.kind ?? "unavailable", ...q.failure, nextRetryAt: nextAt } },
            ...(old?.authRetryAt ? { authRetryAt: old.authRetryAt, authCredential: old.authCredential } : {}) };
    }
    async function performRead(provider: s_provider_id, request: { force?: boolean; reason?: QuotaReadReason }): Promise<s_quota> {
        const p = paths(provider);
        const eligible = () => provider !== "claude" || nativeClaudeUsageEligible(env);
        const unavailableScope = () => blank(provider, now(), "Claude subscription quota unavailable for an explicit authentication/provider override");
        if (!eligible()) return unavailableScope();
        try {
            const initial = await stateRead(p.state, provider);
            const revisionAtStart = initial?.revision;
            const nativeClaude = provider === "claude" && env.PI_QUOTA_CLAUDE_SOURCE !== "compat";
            const result = await locked(provider, async path => {
                if (!eligible()) return unavailableScope();
                let credential = load()[provider], old = await stateRead(path, provider);
                const at = now();
                if (old?.identity !== identity(credential)) {
                    // A different token/account cannot inherit old values, but the endpoint's active
                    // throttle is not permission to probe again. Keep only the non-account failure.
                    if (old && old.cooldownUntil > at && (old.cooldownFailure ?? old.quota.failure)?.kind === "throttled") {
                        return { ...blank(provider, old.quota.attemptedAt ?? at, "HTTP 429", "throttled"),
                            failure: old.cooldownFailure ?? old.quota.failure, nextRetryAt: old.cooldownUntil, fromCache: true };
                    }
                    old = undefined;
                }
                if (old && (at < old.cooldownUntil || (!request.force && at < old.nextAt)
                    || (old.revision !== revisionAtStart && at < old.nextAt))) {
                    log("debug", "quota.cache", { provider, reason: request.reason ?? "poll", cooldown: at < old.cooldownUntil });
                    return { ...old.quota, fromCache: true };
                }
                if (provider === "claude" && !nativeClaude && credential.source === "claude-code" && credential.accessToken
                    && finite(credential.expiresAt) && credential.expiresAt <= at + 60000) {
                    const tokenId = hash(credential.accessToken);
                    if (!old?.authRetryAt || old.authCredential !== tokenId || old.authRetryAt <= at) {
                        log("info", "quota.auth-status", { provider, expired: credential.expiresAt <= at });
                        try { await (options.runClaudeAuthStatus ?? (() => nativeAuthStatus(env)))(); }
                        catch { log("warn", "quota.auth-status-failed", { provider }); }
                        credential = load()[provider];
                    }
                    if (!credential.accessToken || !finite(credential.expiresAt) || credential.expiresAt <= now() + 60000) {
                        const failed = failureState(provider, credential, blank(provider, now(), "Claude credential expired; open Claude Code to renew authentication", "auth"), old);
                        failed.authCredential = hash(credential.accessToken ?? ""); failed.authRetryAt = now() + 300000;
                        await stateWrite(path, failed); return failed.quota;
                    }
                    // CLI owns all credential writes. Preserve no quota across opaque token identity changes.
                    if (old?.identity !== identity(credential)) old = undefined;
                }
                let q: s_quota;
                try {
                    if (!credential.accessToken) q = blank(provider, now(), "no native credentials");
                    else if (nativeClaude) q = await (options.readNativeUsage ?? (() => readClaudeNativeUsage({ agentDir: root, env, now })))();
                    else if (provider === "claude") q = await fetchClaude(credential.accessToken, options.fetchImpl, now);
                    else if (provider === "chatgpt") q = await fetchChatGpt(credential, options.fetchImpl, now);
                    else q = await fetchCommandCode(credential.accessToken, options.fetchImpl, now);
                } catch { q = blank(provider, now(), "quota request failed or timed out", "network"); }
                if (!validQuota(q, provider)) q = blank(provider, now(), "invalid provider payload", "invalid-payload");
                // A login/account or provider-scope switch during IO cannot publish this response.
                if (!eligible()) return unavailableScope();
                if (identity(load()[provider]) !== identity(credential)) return blank(provider, now(), "credentials changed during quota request; retry");
                let next: ReaderState;
                if (q.unavailable) next = failureState(provider, credential, q, old);
                else {
                    const source = nativeClaude ? "claude-code:usage" : `${credential.source}:api`;
                    q = { ...q, source, observedAt: q.fetchedAt,
                        windows: q.windows.map(w => ({ ...w, source, observedAt: w.observedAt ?? q.fetchedAt })) };
                    next = { version: 1, identity: identity(credential), revision: randomUUID(), quota: q, failures: 0,
                        nextAt: now() + ttl(provider), cooldownUntil: 0 };
                }
                await stateWrite(path, next);
                log(q.unavailable ? "warn" : "info", "quota.read", { provider, reason: request.reason ?? "poll", kind: q.failure?.kind,
                    status: q.failure?.status, requestId: q.failure?.requestId, nextRetryAt: next.quota.nextRetryAt, windows: q.windows.length });
                return next.quota;
            });
            if (!eligible()) return unavailableScope();
            return result ?? blank(provider, now(), "quota refresh already in progress; retry shortly");
        } catch (error) {
            const code = (error as NodeJS.ErrnoException)?.code;
            log("warn", "quota.coordination-failed", { provider, code: typeof code === "string" && /^[A-Z_0-9]{1,40}$/.test(code) ? code : "STATE_INVALID" });
            return blank(provider, now(), "shared quota state unavailable; result not accepted");
        }
    }
    return {
        read(provider, request = {}) {
            const existing = inflight.get(provider); if (existing) return existing;
            const work = performRead(provider, request).finally(() => { inflight.delete(provider); });
            inflight.set(provider, work); return work;
        },
        async observe(provider, quota) {
            const eligible = () => provider !== "claude" || nativeClaudeUsageEligible(env);
            if (!eligible()) return;
            if (!validQuota(quota, provider) || quota.unavailable || !quota.windows.length || quota.fetchedAt > now()) return;
            try {
                // Capture scope before waiting for IO ownership; a credential switch while queued
                // cannot relabel this earlier observation as data from the new account.
                const observationIdentity = identity(load()[provider]);
                const stored = await locked(provider, async path => {
                    if (!eligible()) return;
                    const credential = load()[provider];
                    if (!credential.accessToken || identity(credential) !== observationIdentity) return;
                    let old = await stateRead(path, provider);
                    const cooldown = old && old.cooldownUntil > now() && (old.cooldownFailure ?? old.quota.failure)?.kind === "throttled" ? old : undefined;
                    if (old?.identity !== identity(credential)) old = undefined;
                    const gate = cooldown ?? old;
                    const windows = new Map(old?.quota.windows.map(w => [w.id, w]));
                    for (const window of quota.windows) {
                        const observedAt = window.observedAt ?? quota.observedAt ?? quota.fetchedAt;
                        if (observedAt > now() || observedAt < (windows.get(window.id)?.observedAt ?? 0)) continue;
                        windows.set(window.id, { ...window, observedAt, source: window.source ?? quota.source ?? "native" });
                    }
                    if (!windows.size) return;
                    // Old fields are retained for display but keep THEIR age; top-level freshness is
                    // the conservative minimum, never the last changed window's timestamp.
                    const observedAt = Math.min(...[...windows.values()].map(w => w.observedAt ?? old?.quota.fetchedAt ?? quota.fetchedAt));
                    const q: s_quota = { ...old?.quota, ...quota, windows: [...windows.values()], source: quota.source ?? "native",
                        fetchedAt: observedAt, observedAt, unavailable: undefined, failure: undefined, fromCache: false,
                        nextRetryAt: gate && gate.cooldownUntil > now() ? gate.cooldownUntil : undefined };
                    const next: ReaderState = { version: 1, identity: identity(credential), revision: randomUUID(), quota: q,
                        failures: gate?.failures ?? 0, nextAt: observedAt + ttl(provider), cooldownUntil: gate?.cooldownUntil ?? 0,
                        cooldownFailure: gate?.cooldownFailure ?? gate?.quota.failure };
                    await stateWrite(path, next); log("debug", "quota.observe", { provider, windows: quota.windows.length, observedAt });
                    return eligible() && identity(load()[provider]) === observationIdentity ? q : undefined;
                }, options.waitMs ?? 45000);
                if (!stored) log("debug", "quota.observation-not-stored", { provider });
                return stored;
            } catch { log("warn", "quota.observation-store-failed", { provider }); }
        },
    };
}

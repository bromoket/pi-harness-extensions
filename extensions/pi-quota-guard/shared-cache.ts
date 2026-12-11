// Host-wide cache for quota-checker GETs, shared by every Pi session on this machine.
//
// Operator requirement (2026-12-04): many Pi sessions are open at once; all of them must show the
// same, ~1 s fresh data while the machine as a whole asks the checker at most once per TTL per path,
// no matter how many sessions run. One file holds the latest response body per path; a lock file
// elects the single fetcher; everyone else reads the file. A crashed fetcher's lock goes stale after
// LOCK_STALE_MS and is reaped atomically (rename to a unique tomb, so two reapers cannot both win).
import { randomUUID } from "node:crypto";
import { closeSync, lstatSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";

export type SharedEntry = { at: number; body: unknown; stale?: true };
type Store = { version: 1; entries: Record<string, SharedEntry> };
export type SharedCacheLog = (level: "debug" | "info" | "warn" | "error", event: string, fields?: Record<string, unknown>) => void;
export type SharedCache = {
    /** Fresh body for `key` (age < ttlMs), fetching it here only if this process wins the lock. */
    get(key: string, ttlMs: number, fetcher: () => Promise<unknown>): Promise<SharedEntry | undefined>;
    /** Mark `key` stale for every session (after a POST that changes it). */
    invalidate(key: string): void;
};

const LOCK_STALE_MS = 10_000;
const MAX_BYTES = 4 * 1024 * 1024;

export function createSharedCache(options: { path: string; now?: () => number; log?: SharedCacheLog }): SharedCache {
    const { path } = options, now = options.now ?? Date.now;
    const lock = `${path}.lock`;
    const log: SharedCacheLog = (level, event, fields) => { try { options.log?.(level, event, fields); } catch { /* observers never break reads */ } };
    const pending = new Map<string, Promise<SharedEntry | undefined>>();
    let memo: { mtimeMs: number; size: number; store: Store } | undefined;

    function read(): Store {
        try {
            const stat = lstatSync(path);
            if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_BYTES) return { version: 1, entries: {} };
            if (memo && memo.mtimeMs === stat.mtimeMs && memo.size === stat.size) return memo.store;
            const parsed = JSON.parse(readFileSync(path, "utf8"));
            const store: Store = parsed?.version === 1 && parsed.entries && typeof parsed.entries === "object" && !Array.isArray(parsed.entries)
                ? parsed : { version: 1, entries: {} };
            memo = { mtimeMs: stat.mtimeMs, size: stat.size, store };
            return store;
        } catch { return { version: 1, entries: {} }; }
    }
    function write(mutate: (store: Store) => void): void {
        const store = read();
        const next: Store = { version: 1, entries: { ...store.entries } };
        mutate(next);
        const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
        try {
            writeFileSync(temp, JSON.stringify(next), { mode: 0o600, flag: "wx" });
            renameSync(temp, path);
            memo = undefined;
        } catch (error) {
            try { rmSync(temp, { force: true }); } catch { /* best effort */ }
            log("debug", "quota.shared-cache-write-failed", { error: error instanceof Error ? error.message : String(error) });
        }
    }
    /** Single-holder lock; reaps a lock older than LOCK_STALE_MS (its owner died mid-fetch). */
    function acquire(): number | undefined {
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                const fd = openSync(lock, "wx", 0o600);
                writeFileSync(fd, String(process.pid));
                return fd;
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "EEXIST") return undefined;
                try {
                    if (now() - statSync(lock).mtimeMs < LOCK_STALE_MS) return undefined; // someone is fetching
                    const tomb = `${lock}.stale-${randomUUID()}`;
                    renameSync(lock, tomb); // only one reaper's rename succeeds
                    rmSync(tomb, { force: true });
                    log("info", "quota.shared-cache-lock-reaped");
                } catch { return undefined; }
            }
        }
        return undefined;
    }
    function release(fd: number): void {
        try { closeSync(fd); } catch { /* already closed */ }
        try { rmSync(lock, { force: true }); } catch { /* gone */ }
    }

    async function load(key: string, ttlMs: number, fetcher: () => Promise<unknown>): Promise<SharedEntry | undefined> {
        const cached = read().entries[key];
        const fresh = (entry: SharedEntry | undefined): entry is SharedEntry => Boolean(entry && !entry.stale && now() - entry.at < ttlMs);
        if (fresh(cached)) return cached;
        const fd = acquire();
        if (fd === undefined) {
            // Another session is fetching right now (or the lock is unusable): show what we have.
            // With nothing cached yet (first start), fetch directly once rather than show nothing.
            if (cached) return cached;
            // Cold start: wait briefly for the holder's write instead of every session fetching.
            for (let waited = 0; waited < 2000; waited += 100) {
                await new Promise(resolve => setTimeout(resolve, 100));
                const written = read().entries[key];
                if (written) return written;
            }
            try { return { at: now(), body: await fetcher() }; } catch { return undefined; }
        }
        try {
            const again = read().entries[key]; // the previous holder may have just written it
            if (fresh(again)) return again;
            const body = await fetcher();
            const entry = { at: now(), body };
            write(store => { store.entries[key] = entry; });
            return entry;
        } catch (error) {
            log("debug", "quota.shared-cache-fetch-failed", { key: key.split("?")[0], error: error instanceof Error ? error.message : String(error) });
            if (cached) return cached;
            throw error;
        } finally { release(fd); }
    }

    return {
        get(key, ttlMs, fetcher) {
            const existing = pending.get(key);
            if (existing) return existing;
            const promise = load(key, ttlMs, fetcher).finally(() => pending.delete(key));
            pending.set(key, promise);
            return promise;
        },
        invalidate(key) {
            write(store => { const entry = store.entries[key]; if (entry) store.entries[key] = { ...entry, stale: true }; });
        },
    };
}

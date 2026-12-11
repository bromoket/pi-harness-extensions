import { createHash, randomUUID } from "node:crypto";
import { closeSync, fstatSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { quotaStatePath } from "./state";
import type { s_provider_id, s_quota } from "./providers";

export type ResetLog = (level: "debug" | "info" | "warn" | "error", event: string, fields?: Record<string, unknown>) => void;
export type ResetCandidate = { key: string; slot: string; provider: s_provider_id; label: string; window: string; resetAt: number; observedAt: number };
type Row = { key: string; resetAt: number; observedAt: number; touchedAt: number; publishedReset?: number; publishedAt?: number };
type Store = { rows: Record<string, Row> };
const MAX_TIMER = 2 ** 31 - 1;
const KEEP_MS = 30 * 86400_000;
const WINDOW_JITTER_SECONDS = 2;
export function quotaWindowObservedAt(quota: s_quota, window: s_quota["windows"][number]): number {
    if (window.observedAt !== undefined) return Number.isFinite(window.observedAt) && window.observedAt > 0 ? window.observedAt : 0;
    if (quota.windows.some(item => item.observedAt !== undefined)) return 0;
    const at = quota.observedAt ?? quota.fetchedAt;
    return Number.isFinite(at) && at > 0 ? at : 0;
}
export function freshQuota(quota: s_quota | undefined, startedAt: number, now: number): quota is s_quota {
    const observedAt = (quota as (s_quota & { observedAt?: number }) | undefined)?.observedAt ?? quota?.fetchedAt;
    return Boolean(quota && !quota.unavailable && Number.isFinite(observedAt) && observedAt! >= startedAt
        && observedAt! <= now && observedAt! >= now - 60_000);
}
/** Canonical session occurrence state, not a transcript replay or account-global notification claim. */
function transact<T>(root: string, now: number, action: (store: Store) => T, log?: ResetLog): T | undefined {
    let fd: number | undefined, reaperFd: number | undefined, lock = "", temp = "", reaper = "";
    const release = (path: string, owned: number | undefined) => {
        if (owned === undefined) return;
        try {
            const own = fstatSync(owned), current = lstatSync(path);
            if (own.ino === current.ino && own.dev === current.dev && !current.isSymbolicLink()) rmSync(path);
        } catch { /* Missing/replaced locks are not ours to remove. */ }
        finally { try { closeSync(owned); } catch { /* fail-open diagnostics */ } }
    };
    try {
        const path = quotaStatePath(root, "quota-reset-notices.json");
        lock = `${path}.lock`; reaper = `${lock}.reap`; temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
        try { fd = openSync(lock, "wx", 0o600); } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
            // Reapers serialize before checking the current owner. No unlink based on a stale PID
            // read made before another process acquired a replacement lock.
            try { reaperFd = openSync(reaper, "wx", 0o600); } catch { return; }
            const owner = Number(readFileSync(lock, "utf8"));
            if (!Number.isSafeInteger(owner) || owner <= 0) return;
            try { process.kill(owner, 0); return; } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") return; }
            rmSync(lock); fd = openSync(lock, "wx", 0o600);
        }
        writeFileSync(fd, String(process.pid));
        release(reaper, reaperFd); reaperFd = undefined;
        const rows = Object.create(null) as Store["rows"];
        let parsed: { version?: unknown; rows?: unknown } | undefined;
        try {
            const metadata = lstatSync(path);
            if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > 1048576) throw Error("invalid ledger file");
            parsed = JSON.parse(readFileSync(path, "utf8"));
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        if (parsed !== undefined) {
            if (!parsed || parsed.version !== 1 || !parsed.rows || typeof parsed.rows !== "object" || Array.isArray(parsed.rows)) throw Error("invalid ledger schema");
            const entries = Object.entries(parsed.rows);
            if (entries.length > 4096) throw Error("ledger size exceeded");
            for (const [slot, value] of entries) {
                const row = value as Row;
                if (!/^[a-f0-9]{64}$/.test(slot) || !row || typeof row.key !== "string" || row.key.length > 160
                    || !Number.isFinite(row.resetAt) || !Number.isFinite(row.observedAt) || !Number.isFinite(row.touchedAt)
                    || (row.publishedAt !== undefined && !Number.isFinite(row.publishedAt))
                    || (row.publishedReset !== undefined && !Number.isFinite(row.publishedReset))) throw Error("invalid ledger row");
                if (row.touchedAt >= now - KEEP_MS) rows[slot] = row;
            }
        }
        const store = { rows }, result = action(store);
        writeFileSync(temp, `${JSON.stringify({ version: 1, rows: store.rows })}\n`, { flag: "wx", mode: 0o600 });
        renameSync(temp, path); return result;
    } catch (error) { try { log?.("warn", "reset.ledger_failed", { error }); } catch { /* diagnostic observer only */ } return; }
    finally {
        try { if (temp) rmSync(temp, { force: true }); } catch { /* no effect on input/inference */ }
        release(lock, fd); release(reaper, reaperFd);
    }
}

/** Reconciles one current pending reset per provider/window; every callback proves its current identity. */
export function createResetNotifications(options: {
    root: string; now: () => number; sessionId: () => string; canDeliver: () => boolean;
    setTimer: (callback: () => any, ms: number) => unknown; clearTimer: (timer: any) => void;
    readFresh: (provider: s_provider_id) => Promise<s_quota | undefined>;
    report: (candidate: ResetCandidate, quota: s_quota | undefined, verified: boolean) => void;
    log?: ResetLog;
}) {
    const pending = new Map<string, { candidate: ResetCandidate; timer: unknown; generation: number }>();
    let generation = 0;
    const log: ResetLog = (level, event, fields) => { try { options.log?.(level, event, fields); } catch { /* observation only */ } };
    const slotFor = (provider: s_provider_id, window: string) => createHash("sha256").update(`${options.sessionId()}\0${provider}\0${window}`).digest("hex");
    const clear = (slot: string, why: string) => {
        const item = pending.get(slot); if (!item) return;
        options.clearTimer(item.timer); pending.delete(slot); log("debug", "reset.cancel", { provider: item.candidate.provider, window: item.candidate.window, reason: why });
    };
    function reconcile(quota: s_quota, onlyWindows?: readonly string[]) {
        if (!options.canDeliver()) return;
        const now = options.now(), provider = quota.provider;
        const windows = onlyWindows ?? ["5h", "7d"];
        for (const id of windows) {
            const slot = slotFor(provider, id), window = quota.windows.find(w => w.id === id);
            const due = pending.get(slot);
            // A due occurrence is being verified, not a new forecast. A poll racing its callback
            // must not erase the legitimate rollover before the callback can re-read and report it.
            if (due && due.candidate.resetAt * 1000 <= now) continue;
            const observedAt = window ? quotaWindowObservedAt(quota, window) : quota.fetchedAt;
            const eligible = !quota.unavailable && window && window.resetEligible !== false && !window.idle && window.usedPct > 0 && Number.isFinite(window.resetAt)
                && window.resetAt! * 1000 > now && observedAt >= now - 60_000 && observedAt <= now;
            if (!eligible) {
                clear(slot, quota.unavailable ? "unavailable" : "idle/missing/expired");
                // Fresh successful idle/disappearance invalidates a sibling process's older callback too.
                // Failure data never advance shared authority over a newer native observation.
                if (!quota.unavailable && observedAt >= now - 60_000 && observedAt <= now) transact(options.root, now, store => {
                    const old = store.rows[slot];
                    if (old && old.observedAt <= observedAt) store.rows[slot] = { ...old, key: randomUUID(), resetAt: 0, observedAt, touchedAt: now };
                }, log);
                continue;
            }
            const next = transact(options.root, now, store => {
                const old = store.rows[slot];
                if (old && old.observedAt > observedAt) return undefined;
                if (old?.publishedReset !== undefined && window.resetAt! <= old.publishedReset + WINDOW_JITTER_SECONDS) return undefined;
                const row: Row = { key: old && !old.publishedAt ? old.key : randomUUID(), resetAt: window.resetAt!, observedAt,
                    touchedAt: now, ...(old?.publishedReset === undefined ? {} : { publishedReset: old.publishedReset }) };
                store.rows[slot] = row;
                return { key: row.key, slot, provider, label: quota.label, window: id, resetAt: row.resetAt, observedAt } as ResetCandidate;
            }, log);
            if (!next) { clear(slot, "ledger stale/claimed/unavailable"); continue; }
            const existing = pending.get(slot);
            if (existing?.candidate.key === next.key && existing.candidate.resetAt === next.resetAt) { existing.candidate = next; continue; }
            clear(slot, "superseded");
            const mine = generation;
            const current = () => generation === mine && pending.get(slot)?.candidate.key === next.key
                && pending.get(slot)?.candidate.resetAt === next.resetAt && options.canDeliver();
            const fire = async () => {
                if (!current()) return;
                if (options.now() < next.resetAt * 1000) {
                    const item = pending.get(slot)!; item.timer = options.setTimer(fire, Math.min(MAX_TIMER, next.resetAt * 1000 - options.now())); return;
                }
                const permitted = transact(options.root, options.now(), store => {
                    const row = store.rows[slot]; return row?.key === next.key && row.resetAt === next.resetAt && !row.publishedAt;
                }, log);
                if (!permitted || !current()) { clear(slot, "shared supersession"); return; }
                const started = options.now(); log("info", "reset.recheck", { provider, window: id, resetAt: next.resetAt });
                let quota: s_quota | undefined;
                try { quota = await options.readFresh(provider); } catch { /* report uncertainty, not recovery */ }
                if (!current()) return;
                const claimed = transact(options.root, options.now(), store => {
                    const row = store.rows[slot];
                    if (!row || row.key !== next.key || row.resetAt !== next.resetAt || row.publishedAt) return false;
                    row.publishedAt = options.now(); row.publishedReset = next.resetAt; row.touchedAt = options.now(); return true;
                }, log);
                clear(slot, claimed ? "completed" : "already-claimed");
                if (!claimed) return;
                const verified = freshQuota(quota, started, options.now()) && Boolean(quota.windows.find(w => w.id === id
                    && quotaWindowObservedAt(quota!, w) >= started));
                log(verified ? "info" : "warn", "reset.result", { provider, window: id, verified, unavailable: quota?.unavailable });
                options.report(next, quota, verified);
                if (quota && freshQuota(quota, started, options.now())) reconcile(quota);
            };
            pending.set(slot, { candidate: next, generation: mine, timer: options.setTimer(fire, Math.min(MAX_TIMER, next.resetAt * 1000 - now)) });
            log("debug", "reset.arm", { provider, window: id, resetAt: next.resetAt, occurrence: next.key });
        }
    }
    return { reconcile, dispose() { generation++; for (const slot of pending.keys()) clear(slot, "lifecycle"); },
        /** Legacy completed exact deadlines seed denial only; pending transcript forecasts never authorize timers. */
        completed(provider: s_provider_id, window: string, resetAt: number) {
            if (!Number.isFinite(resetAt)) return;
            const now = options.now(), slot = slotFor(provider, window);
            transact(options.root, now, store => {
                const old = store.rows[slot];
                if (!old || old.resetAt <= resetAt) store.rows[slot] = { key: randomUUID(), resetAt, observedAt: 0, touchedAt: now, publishedAt: now, publishedReset: resetAt };
            }, log);
        },
    };
}

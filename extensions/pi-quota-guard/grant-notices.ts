import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { quotaStatePath } from "./state";
import type { s_provider_id } from "./providers";

/**
 * Account-level memory of how many LIMIT RESET grants each provider last reported.
 *
 * Operator rule (2026-12-04): announce a grant only when it is NEW — the count rose above the
 * last count any session saw. Session starts, reloads and other sessions re-reading the same
 * grant stay silent. Running out of quota while using a provider is announced separately by the
 * exhaustion message, which already names available grants.
 */
type Store = { version: 1; seen: Partial<Record<s_provider_id, { count: number; at: number }>> };
const FILE = "quota-reset-grants-seen.json";

function load(path: string): Store {
    try {
        const stat = lstatSync(path);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 65_536) return { version: 1, seen: {} };
        const parsed = JSON.parse(readFileSync(path, "utf8"));
        if (parsed?.version === 1 && parsed.seen && typeof parsed.seen === "object" && !Array.isArray(parsed.seen)) return parsed;
    } catch { /* missing or unreadable: start empty */ }
    return { version: 1, seen: {} };
}

/**
 * Record the current grant count and say whether it is newly available.
 * The first observation ever is recorded silently (it is not news, just unknown history).
 * A drop (grant spent or expired) is recorded so a later re-grant is announced again.
 */
export function observeGrants(root: string, provider: s_provider_id, count: number, now: number): { announce: boolean; added: number } {
    if (!Number.isSafeInteger(count) || count < 0) return { announce: false, added: 0 };
    let path: string;
    try { path = quotaStatePath(root, FILE); } catch { return { announce: false, added: 0 }; }
    const store = load(path);
    const previous = store.seen[provider]?.count;
    if (previous === count) return { announce: false, added: 0 };
    store.seen[provider] = { count, at: now };
    const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
        writeFileSync(temp, JSON.stringify(store, null, 2) + "\n", { mode: 0o600, flag: "wx" });
        renameSync(temp, path);
    } catch {
        try { rmSync(temp, { force: true }); } catch { /* best effort */ }
        // Fail quiet: never spam because the ledger could not be written.
        return { announce: false, added: 0 };
    }
    const added = previous === undefined ? 0 : count - previous;
    return { announce: added > 0, added };
}

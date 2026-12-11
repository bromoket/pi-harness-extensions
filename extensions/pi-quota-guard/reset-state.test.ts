import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createResetNotifications, freshQuota, type ResetCandidate } from "./reset-notifications";
import type { s_quota } from "./providers";

const NOW = Date.parse("2026-11-03T00:00:00Z"), RESET = NOW / 1000 + 60;
const roots: string[] = [], dispose: Array<() => void> = [];
afterEach(() => { for (const close of dispose.splice(0)) close(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function root() { const r = mkdtempSync(join(tmpdir(), "reset-shared-")); roots.push(r); return r; }
function rig(path = root(), session = "same", interactive = true) {
    let clock = NOW, readCount = 0, used = 25, reset: number | undefined = RESET, failed = false, observedAt: number | undefined, wait: Promise<void> | undefined;
    const timers: Array<{ callback: () => any; at: number; cleared: boolean }> = [], reports: Array<{ candidate: ResetCandidate; quota?: s_quota; verified: boolean }> = [];
    const quota = (): s_quota => ({ provider: "chatgpt", label: "ChatGPT", fetchedAt: clock, ...(failed ? { unavailable: "HTTP 429" } : {}), windows: [
        { id: "5h", label: "5h", usedPct: used, resetAt: reset, ...(observedAt === undefined ? {} : { observedAt }) },
    ] });
    const manager = createResetNotifications({ root: path, now: () => clock, sessionId: () => session, canDeliver: () => interactive,
        setTimer: (callback, ms) => { const t = { callback, at: clock + ms, cleared: false }; timers.push(t); return t; }, clearTimer: t => { t.cleared = true; },
        readFresh: async () => { readCount++; if (wait) await wait; return quota(); }, report: (candidate, q, verified) => reports.push({ candidate, quota: q, verified }),
    });
    dispose.push(manager.dispose);
    return { manager, timers, reports, quota, reads: () => readCount,
        update: (value: { clock?: number; used?: number; reset?: number; failed?: boolean; observedAt?: number }) => { clock = value.clock ?? clock; used = value.used ?? used; reset = value.reset ?? reset; failed = value.failed ?? failed; observedAt = value.observedAt; },
        hold: () => { let release!: () => void; wait = new Promise<void>(done => { release = done; }); return () => { wait = undefined; release(); }; },
        async fire(at = NOW + 60000) { clock = at; for (const t of [...timers]) if (!t.cleared && t.at <= at) { t.cleared = true; await t.callback(); } },
    };
}
test("poll at the exact deadline cannot erase the rollover before its fresh recheck", async () => {
    const r = rig(); r.manager.reconcile(r.quota());
    r.update({ clock: NOW + 60000, used: 0, reset: RESET + 18000 }); r.manager.reconcile(r.quota());
    await r.fire(); expect(r.reports).toHaveLength(1); expect(r.reports[0]!.verified).toBe(true);
});

test("same canonical session delivers once; distinct interactive sessions each deliver once", async () => {
    const path = root(), a = rig(path), b = rig(path), c = rig(path, "other");
    for (const r of [a, b, c]) r.manager.reconcile(r.quota());
    await a.fire(); await b.fire(); await c.fire();
    expect(a.reports.length + b.reports.length).toBe(1); expect(c.reports).toHaveLength(1);
    const restarted = rig(path); restarted.update({ reset: RESET + 1 }); restarted.manager.reconcile(restarted.quota());
    expect(restarted.timers).toHaveLength(0);
});
test("a sibling fresh idle reading revokes an old callback before it can fetch or report", async () => {
    const path = root(), a = rig(path), b = rig(path);
    a.manager.reconcile(a.quota()); b.update({ clock: NOW + 1000, used: 0 }); b.manager.reconcile(b.quota());
    await a.fire(); expect(a.reads()).toBe(0); expect(a.reports).toHaveLength(0);
});
test("changed deadline reconciles exact second revisions, rather than accumulating timers", async () => {
    const r = rig(); r.manager.reconcile(r.quota()); const first = r.timers[0]!;
    for (const i of [1, -1, 2, 0]) { r.update({ clock: NOW + 1000, reset: RESET + i }); r.manager.reconcile(r.quota()); }
    expect(r.timers.filter(t => !t.cleared)).toHaveLength(1);
    expect(first.cleared).toBe(true); const reports = r.reports.length; await first.callback(); expect(r.reports).toHaveLength(reports);
});
test.each([0, -1, -299, -300])("elapsed candidate at now%+ds is never newly armed", delta => {
    const r = rig(); r.update({ reset: NOW / 1000 + delta }); r.manager.reconcile(r.quota()); expect(r.timers).toHaveLength(0);
});
test("early timer/clock rollback reschedules; shutdown during recheck cannot claim or notify", async () => {
    const r = rig(); r.manager.reconcile(r.quota()); await r.timers[0]!.callback();
    expect(r.reports).toHaveLength(0); expect(r.reads()).toBe(0);
    const release = r.hold(), firing = r.fire(); await Promise.resolve(); r.manager.dispose(); release(); await firing;
    expect(r.reports).toHaveLength(0);
    const resumed = rig(); resumed.manager.reconcile(resumed.quota()); await resumed.fire(); expect(resumed.reports).toHaveLength(1);
});
test("429 at due reports uncertainty once; missing/old per-window data never becomes fresh", async () => {
    const r = rig(); r.manager.reconcile(r.quota()); r.update({ failed: true }); await r.fire();
    expect(r.reports).toHaveLength(1); expect(r.reports[0]!.verified).toBe(false); expect(r.reports[0]!.quota?.unavailable).toBe("HTTP 429");
    await r.timers[0]!.callback(); expect(r.reports).toHaveLength(1);
    const stale = rig(); stale.manager.reconcile(stale.quota()); stale.update({ observedAt: NOW }); await stale.fire();
    expect(stale.reports[0]!.verified).toBe(false);
});
test("background observer cannot arm or consume the human session occurrence", async () => {
    const path = root(), background = rig(path, "same", false), human = rig(path);
    background.manager.reconcile(background.quota()); expect(background.timers).toHaveLength(0);
    human.manager.reconcile(human.quota()); await human.fire(); expect(human.reports).toHaveLength(1);
});
test("denial-only legacy completion survives a branch revisit while pending hints do not create state", () => {
    const r = rig(); r.manager.completed("chatgpt", "5h", RESET); r.manager.reconcile(r.quota()); expect(r.timers).toHaveLength(0);
});
test("malformed ledger/locked persistence cannot grant notification authority", () => {
    const path = root(); writeFileSync(join(path, "quota-reset-notices.json.lock"), "unreadable");
    const r = rig(path); r.manager.reconcile(r.quota()); expect(r.timers).toHaveLength(0);
});
test.each(["{", "null", '{"version":1,"rows":{"bad":{}}}'])("corrupt ledger %s fails closed without replacing evidence", content => {
    const path = root(), file = join(path, "quota-reset-notices.json");
    writeFileSync(file, content);
    const r = rig(path); r.manager.reconcile(r.quota());
    expect(r.timers).toHaveLength(0); expect(readFileSync(file, "utf8")).toBe(content);
});
test("explicit ineligibility and missing partial-window timestamps never arm", () => {
    const r = rig(), q = r.quota();
    r.manager.reconcile({ ...q, windows: [{ ...q.windows[0]!, resetEligible: false }] });
    expect(r.timers).toHaveLength(0);
    r.manager.reconcile({ ...q, windows: [{ ...q.windows[0]!, observedAt: NOW, usedPct: 0 }, { id: "7d", label: "7d", usedPct: 20, resetAt: RESET }] });
    expect(r.timers).toHaveLength(0);
});

test("freshQuota refuses future, failed and pre-request snapshots", () => {
    const r = rig(), q = r.quota();
    expect(freshQuota(q, NOW, NOW)).toBe(true);
    expect(freshQuota({ ...q, fetchedAt: NOW - 1 }, NOW, NOW)).toBe(false);
    expect(freshQuota({ ...q, fetchedAt: NOW + 1 }, NOW, NOW)).toBe(false);
    expect(freshQuota({ ...q, unavailable: "HTTP 401" }, NOW, NOW)).toBe(false);
});

// Live quota, reset notifications and explicitly scheduled user messages.
// Claude utilization is a FRACTION, even when it exceeds 1; all reset instants are epoch seconds.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { scheduleBoard } from "./schedule-ui.ts";
import { observeGrants } from "./grant-notices.ts";
import { createSharedCache } from "./shared-cache.ts";
import { CHECKING, resolveTriggerSchedule, WINDOW_SPAN } from "./panels.ts";
import { exec } from "node:child_process";
import { createNoticePublisher } from "./notices.ts";
import { createQuotaReader } from "./quota-reader.ts";
import { createRemoteQuotaReader, quotaServiceUrl } from "./remote-reader.ts";
import { nativeClaudeUsageEligible } from "./native-usage.ts";
import { ZONE } from "./zone.ts";
import { createQuotaReportPublisher } from "./quota-report.ts";
import type { CardTone } from "../pi-harness-logging/card.ts";
import { createHarnessLogger } from "../pi-harness-logging/logger.ts";
import { isProviderSafetyBlock } from "../pi-context-policy/provider-failure.ts";
import { createResetNotifications, freshQuota, quotaWindowObservedAt, type ResetLog } from "./reset-notifications.ts";
import { quotaStatePath, quotaStateRoot } from "./state.ts";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describeResetGrants, type s_accounts, type s_health, type s_history, type s_provider_id, type s_quota } from "./providers.ts";
import { createTelemetryReporter, type TelemetryEvent } from "./telemetry.ts";
import {
    countdown as countdownText,
    loadSchedules,
    pruneForeignSchedules,
    parseScheduleArgs,
    quotaPanel,
    trendPanel,
    resetBadge,
    mutateSchedules,
    schedulesPanel,
    isSchedule,
    type s_schedule_mutation,
    type s_schedule,
    type s_panel,
} from "./panels.ts";

export type s_window = { id: "5h" | "7d"; usedPct: number; resetAt: number | undefined };
export type s_snapshot = { family: string; windows: s_window[]; status?: string; fetchedAt: number };
export const THRESHOLDS = [50, 75, 90];
const ENTRY = "quota-guard";
const POLL_MS = 30 * 1000;
/** Tick for host-shared checker reads; the machine as a whole still asks the checker ~once per second. */
const LIVE_POLL_MS = 1000;
/** Even with no data change, re-render this often so countdowns and age chips stay current. */
const REPAINT_MS = 30 * 1000;
/** How long a failed Atelier import waits before the next attempt. */
const PANEL_RETRY_MS = 30 * 1000;
const MAX_TIMER_MS = 2 ** 31 - 1;
type s_context = {
    model?: { provider: string; id?: string }; ui: any; sessionManager?: any; modelRegistry?: any;
    hasUI?: boolean; mode?: string; isIdle?: () => boolean;
};
export type QuotaReadReason = "poll" | "manual" | "scheduled-reset" | "exhaustion";
export type QuotaReader = { read(provider: s_provider_id, options?: { force?: boolean; reason?: QuotaReadReason }): Promise<s_quota>; observe?(provider: s_provider_id, quota: s_quota): Promise<s_quota | void>;
    /** Shared checker only: bucketed usage history for the Trend panel. */
    history?(points?: number): Promise<s_history | undefined>;
    /** Shared checker only: AgentRouter accounts, shared provider health, and telemetry upload. */
    accounts?(): Promise<s_accounts | undefined>;
    telemetrySummary?(hours?: number): Promise<s_health | undefined>;
    telemetry?(events: TelemetryEvent[]): Promise<void>;
    /** Host-shared checker cache: reads are cheap, so sessions tick every LIVE_POLL_MS. */
    live?: boolean };
type s_options = {
    now?: () => number;
    setTimer?: (callback: () => any, ms: number) => unknown;
    clearTimer?: (handle: any) => void;
    fetchCommandCode?: (key: string) => Promise<s_snapshot | undefined>;
    fetchQuotas?: (ids?: readonly s_provider_id[]) => Promise<Record<s_provider_id, s_quota>>;
    agentDir?: string;
    env?: Record<string, string | undefined>;
    quotaReader?: QuotaReader;
    fetchImpl?: typeof fetch;
    log?: ResetLog;
    reportQuotas?: (ctx: s_context, quotas: s_quota[], schedules: s_schedule[], nowMs: number, title?: string, reason?: string, tone?: CardTone) => void;
};

export function providerFamily(provider?: string): "claude" | "commandcode" | undefined {
    if (provider === "claude-bridge" || provider === "anthropic") return "claude";
    if (provider === "commandcode" || provider?.startsWith("commandcode-")) return "commandcode";
    return undefined;
}
function snapshotKey(provider?: string): string | undefined {
    const family = providerFamily(provider);
    return family === "claude" ? family : family ? provider : undefined;
}
/** Cached data is advisory; never let a partial write or old schema break session hooks. */
function isSnapshot(value: unknown): value is s_snapshot {
    if (!value || typeof value !== "object") return false;
    const snapshot = value as s_snapshot;
    return typeof snapshot.family === "string" && Number.isFinite(snapshot.fetchedAt)
        && Array.isArray(snapshot.windows) && snapshot.windows.every(window => window
            && (window.id === "5h" || window.id === "7d")
            && Number.isFinite(window.usedPct) && window.usedPct >= 0
            && (window.resetAt === undefined || (Number.isFinite(window.resetAt)
                && window.resetAt > 0 && window.resetAt <= 8.64e12)));
}
function epoch(value: unknown): number | undefined {
    if (value === undefined || value === null || value === "") return undefined;
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? (n >= 1e12 ? n / 1000 : n) : undefined;
}
/** Where Pi installs Atelier, relative to the agent directory; the first existing entry wins. */
export const ATELIER_ENTRIES = ["git/github.com/bromoket/pi-atelier/extensions/index.ts", "git/github.com/michaelmjhhhh/pi-atelier/extensions/index.ts", "npm/node_modules/pi-atelier/extensions/index.ts"] as const;
export function parseClaudeHeaders(headers?: Record<string, string>): s_snapshot | undefined {
    const h = Object.fromEntries(Object.entries(headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    const windows: s_window[] = [];
    const prefix = "anthropic-ratelimit-unified-";
    const claim = h[prefix + "representative-claim"];
    const claimedId = claim === "five_hour" ? "5h" : claim === "seven_day" ? "7d" : undefined;
    for (const id of ["5h", "7d"] as const) {
        const raw = h[`${prefix}${id}-utilization`];
        const fraction = raw !== undefined && raw !== "" ? Number(raw) : NaN;
        const rejected = h[prefix + "status"] === "rejected" && claimedId === id;
        if ((!Number.isFinite(fraction) || fraction < 0) && !rejected) continue;
        const usedPct = Number.isFinite(fraction) ? Math.round(fraction * 1000) / 10 : 100;
        const resetAt = epoch(h[`${prefix}${id}-reset`]) ?? (claimedId === id ? epoch(h[prefix + "reset"]) : undefined);
        windows.push({ id, usedPct: rejected ? Math.max(100, usedPct) : usedPct, resetAt });
    }
    return windows.length ? { family: "claude", windows, status: h[prefix + "status"], fetchedAt: Date.now() } : undefined;
}
export function commandCodeSnapshot(limits?: Array<{ window: string; used: number; cap: number; resetAt: number | null }>): s_snapshot | undefined {
    const windows: s_window[] = [];
    for (const x of limits ?? []) {
        const id = x.window === "fiveHour" ? "5h" : x.window === "weekly" ? "7d" : undefined;
        if (id && x.cap > 0 && Number.isFinite(x.used)) windows.push({ id, usedPct: Math.round(x.used / x.cap * 1000) / 10, resetAt: epoch(x.resetAt) });
    }
    return windows.length ? { family: "commandcode", windows, fetchedAt: Date.now() } : undefined;
}
export function formatReset(resetAt: number): string {
    return new Intl.DateTimeFormat("en-GB", { timeZone: ZONE, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(resetAt * 1000) + ` (${ZONE})`;
}
/** "21:40" in the operator's zone (the zone is implied; full dates live in /quota). */
export function formatClock(resetAt: number): string {
    return new Intl.DateTimeFormat("en-GB", { timeZone: ZONE, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(resetAt * 1000);
}
export function formatDuration(seconds: number): string {
    const minutes = Math.floor(Math.max(0, seconds) / 60);
    if (minutes >= 1440) return `${Math.floor(minutes / 1440)}d${Math.floor(minutes % 1440 / 60)}h`;
    return minutes >= 60 ? `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m` : `${minutes}m`;
}
export function liveWindows(snapshot: s_snapshot, nowMs: number): s_snapshot | undefined {
    const windows = snapshot.windows.filter(x => x.resetAt === undefined || x.resetAt * 1000 > nowMs);
    return windows.length ? { ...snapshot, windows } : undefined;
}
export function statusLine(snapshot: s_snapshot | undefined, started: number, now: number): string {
    // Compact; the sidebar has the detail. No arrow glyphs: common terminal fonts lack them.
    const text = snapshot?.windows.map(x => `${x.id} ${Math.round(x.usedPct)}%${x.resetAt ? ` (${formatDuration(x.resetAt - now / 1000)})` : ""}`).join(" · ");
    return `${snapshot ? `${snapshot.family === "claude" ? "Claude" : snapshot.family === "chatgpt" ? "ChatGPT" : "Command Code"} ${text} · ` : ""}session ${formatDuration((now - started) / 1000)}`;
}
/**
 * Atelier sidebar contribution. The panel is built from the same live snapshot as the status line,
 * so there is one source of truth; plain-text rows are mandatory, keyValues add the aligned bars.
 * `progress` is a fraction of the window consumed (Atelier renders it as a bar).
 */
export function nextNote(snapshot: s_snapshot | undefined, seen: Set<string>, started: number, now: number): string | undefined {
    const lines: string[] = [];
    for (const x of snapshot?.windows ?? []) {
        if (x.usedPct >= 100 || (x.resetAt && x.resetAt * 1000 <= now)) continue;
        const crossed = THRESHOLDS.filter(t => x.usedPct >= t);
        const tier = crossed.at(-1);
        const key = `${snapshot!.family}:${x.id}:${x.resetAt ?? "unknown"}`;
        if (tier === undefined || seen.has(`${key}:${tier}`)) continue;
        for (const t of crossed) seen.add(`${key}:${t}`);
        lines.push(`${x.id} window ${Math.max(0, Math.round(100 - x.usedPct))}% remaining · ${x.resetAt ? `resets ${formatClock(x.resetAt)} (in ${formatDuration(x.resetAt - now / 1000)})` : "reset time unknown"}`);
    }
    const name = snapshot?.family === "claude" ? "Claude Code" : snapshot?.family === "chatgpt" ? "ChatGPT" : "Command Code";
    return lines.length ? `${name} subscription: ${lines.join("\n")}\nSession ${formatDuration((now - started) / 1000)} old. Threshold notices never start work; /quota shows details and any continuation schedule.` : undefined;
}
export default function createQuotaGuard(pi: Record<string, any>, options: s_options = {}) {
    const env = options.env ?? process.env;
    if (["0", "false", "off"].includes((env.PI_QUOTA_GUARD ?? "").toLowerCase())) return;
    const now = options.now ?? Date.now;
    const notify = createNoticePublisher(pi, () => now());
    const setTimer = options.setTimer ?? ((callback, ms) => { const t = setTimeout(callback, ms); t.unref?.(); return t; });
    const clearTimer = options.clearTimer ?? clearTimeout;
    const root = options.agentDir ?? env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi/agent");
    const stateRoot = quotaStateRoot(root);
    const cachePath = quotaStatePath(stateRoot, "quota-snapshots.json");
    const fetchCommandCodeSnapshot = options.fetchCommandCode;
    const snapshots = new Map<string, s_snapshot>();
    const seen = new Set<string>();
    const resetting = new Set<s_provider_id>();
    const nativeVersions = new Map<s_provider_id, number>();
    let context: s_context | undefined;
    const logger = options.log ?? createHarnessLogger("quota-guard", { agentDir: root, env, now, sessionId });
    const log: ResetLog = (level, event, fields) => { try { logger(level, event, fields); } catch { /* diagnostics never own execution */ } };
    const quotaReader: QuotaReader | undefined = options.quotaReader ?? (options.fetchQuotas ? undefined : ((): QuotaReader => {
        // A configured shared service replaces local provider polling entirely (operator design 2026-11-17).
        let serviceUrl: string | undefined;
        try { serviceUrl = quotaServiceUrl(stateRoot, env); }
        catch (error) { log("error", "quota.service-config-invalid", { error }); }
        if (serviceUrl) {
            log("info", "quota.source", { source: "service" });
            const shared = createSharedCache({ path: quotaStatePath(stateRoot, "quota-service-cache.json"), now, log });
            return createRemoteQuotaReader({ url: serviceUrl, now, fetchImpl: options.fetchImpl, log, shared });
        }
        return createQuotaReader({ agentDir: root, env, now, fetchImpl: options.fetchImpl, log });
    })());
    const publishReport = createQuotaReportPublisher(pi, { log });
    const reportQuotas = options.reportQuotas ?? ((ctx: s_context, values: s_quota[], entries: s_schedule[], nowMs: number, title?: string, reason?: string, tone?: CardTone) => {
        publishReport(ctx, { quotas: values, schedules: entries.filter(entry => entry.sessionId === sessionId()), nowMs, title, reason, tone });
    });
    let started = now();
    let poll: unknown;
    let stopped = false;
    let generation = 0;
    const branch = (ctx: s_context) => ctx.sessionManager?.getBranch?.() ?? ctx.sessionManager?.getEntries?.() ?? [];
    function canDeliver(): boolean { return !stopped && context?.hasUI !== false && !["print", "json", "rpc"].includes(context?.mode ?? "") && env.PI_SUBAGENT_CHILD !== "1"; }
    const resetNotices = createResetNotifications({ root: stateRoot, now, sessionId, canDeliver, setTimer, clearTimer, log,
        readFresh: async provider => {
            resetting.add(provider);
            try { await refreshQuotas(true, provider, "scheduled-reset"); return quotas.get(provider); }
            finally { resetting.delete(provider); }
        },
        report: (candidate, quota, verified) => {
            // The clock alone is never treated as recovery: "reset" is claimed only after a fresh provider reading.
            const window = `${candidate.label} ${candidate.window}`;
            const at = formatClock(candidate.resetAt);
            if (context) reportQuotas(context, quota ? [quota] : [], schedules, now(),
                verified ? `${window} window reset` : `${window} reset not confirmed yet`,
                verified ? `Fresh reading after the ${at} reset. No prompt sent; reset credits untouched.`
                    : `No fresh confirmation after the ${at} reset: ${quota?.unavailable ?? "provider cooldown or missing window data"}. Showing last-good values. No prompt sent.`,
                verified ? "success" : "warning");
            show();
        },
    });
    function reconcileReset(quota: s_quota, windows?: readonly string[]) {
        if (!resetting.has(quota.provider)) resetNotices.reconcile(quota, windows);
    }
    function persistCache() {
        try { writeFileSync(cachePath, JSON.stringify({ version: 2, snapshots: Object.fromEntries(snapshots) })); } catch { /* advisory only */ }
    }
    function active(ctx: s_context | undefined): s_snapshot | undefined {
        const provider = ctx?.model?.provider;
        // Native OpenAI plan/API-key limits are a different grant/scope from legacy Codex counters.
        const id = providerFamily(provider) ?? (["openai-codex", "chatgpt", "codex"].includes(provider ?? "") ? "chatgpt" : undefined);
        if (id === "claude" && !nativeClaudeUsageEligible(env)) return undefined;
        const quota = id ? quotas.get(id) : undefined;
        if (quota?.windows.length) return { family: quota.provider, windows: quota.windows as s_window[], fetchedAt: quota.fetchedAt };
        // The shared reader's deliberate empty result cannot be bypassed by an unscoped snapshot.
        if (quotaReader) return undefined;
        const key = snapshotKey(provider);
        const snapshot = key ? snapshots.get(key) : undefined;
        const current = snapshot ? liveWindows(snapshot,now()) : undefined;
        return current ? { ...current, family:key ?? current.family } : undefined;
    }
    type s_publisher = { update(next: any): void; dispose(): void };
    let registerPanel: ((pi: any, panel: any) => s_publisher) | undefined;
    const panels = new Map<string, s_publisher>();
    let panelLoad: Promise<void> | undefined;
    let panelRetryAt = 0;
    /** Until the session's first read completes, providers without a reading show "checking…". */
    let firstReadDone = false;
    let panelFailure: string | undefined;
    /**
     * Share one import per session; a late completion must not revive a disposed publisher.
     * A failed import (Atelier missing, a throwing transpile such as jiti hitting EDQUOT on /tmp, or a
     * module without the publisher) is logged once per reason and retried after PANEL_RETRY_MS,
     * instead of leaving the session without its quota sidebar.
     */
    function ensurePanels(): Promise<void> {
        if (!pi.events || stopped) return Promise.resolve();
        if (panelLoad === undefined && registerPanel === undefined && now() < panelRetryAt) return Promise.resolve();
        return panelLoad ??= (async () => {
            const token = generation;
            let failure: string | undefined;
            let entry: string | undefined;
            try {
                // The reviewed Git fork (exact colors and gradient bars) first, then upstream npm.
                entry = ATELIER_ENTRIES.map(path => join(root, path)).find(path => existsSync(path));
                if (!entry) failure = "Atelier is not installed";
                else {
                    const module = await import(pathToFileURL(entry).href);
                    if (typeof module.registerSidebarPanel !== "function") failure = "Atelier module has no registerSidebarPanel";
                    else if (!stopped && token === generation) registerPanel = module.registerSidebarPanel;
                }
            } catch (error) {
                failure = `Atelier import failed: ${error instanceof Error ? error.message : String(error)}`;
            }
            if (stopped || token !== generation) return;
            if (failure === undefined) {
                if (panelFailure !== undefined) log("info", "quota.sidebar_ready", { entry, after: panelFailure });
                panelFailure = undefined;
                return;
            }
            if (failure !== panelFailure) log("warn", "quota.sidebar_unavailable", { entry, reason: failure, retryMs: PANEL_RETRY_MS });
            panelFailure = failure;
            panelRetryAt = now() + PANEL_RETRY_MS;
            panelLoad = undefined;
        })();
    }
    const quotas = new Map<s_provider_id, s_quota>();
    // Last good live reading, so a 429 on startup shows an aged value instead of nothing.
    const liveCachePath = quotaStatePath(stateRoot, "quota-live.json");
    try {
        // Production uses the reader's identity-scoped cache, not this legacy display snapshot.
        if (!quotaReader) {
            const cached = JSON.parse(readFileSync(liveCachePath, "utf8")) as { quotas?: Record<string, s_quota> };
            for (const [id, quota] of Object.entries(cached.quotas ?? {})) {
                if (validQuota(quota) && quota.windows.length > 0) quotas.set(id as s_provider_id, quota);
            }
        }
    } catch { /* no cache yet */ }
    function persistLive(): void {
        try {
            const snapshot = Object.fromEntries([...quotas].filter(([, quota]) => quota.windows.length > 0));
            writeFileSync(liveCachePath, `${JSON.stringify({ version: 1, quotas: snapshot }, null, 2)}\n`, { mode: 0o600 });
        } catch { /* advisory */ }
    }
    let schedules: s_schedule[] = loadSchedules(stateRoot);
    let scheduleTimer: unknown;
    let scheduleRunning = false;
    let scheduleRetryAt = 0;
    let latestHistory: s_history | undefined;
    let latestAccounts: s_accounts | undefined;
    // Every assistant response, from any provider, goes to the shared checker (when one is configured).
    const telemetry = quotaReader?.telemetry ? createTelemetryReporter({ send: events => quotaReader.telemetry!(events), now,
        setTimer: (callback, ms) => setTimer(callback, ms), clearTimer }) : undefined;
    function publish(panel: s_panel): void {
        if (registerPanel === undefined) return;
        const existing = panels.get(panel.id);
        if (existing === undefined) panels.set(panel.id, registerPanel(pi, panel));
        else existing.update(panel);
    }
    function publishQuotas(): void {
        try {
            // Fixed order so Command Code always renders first, regardless of fetch completion order.
            const ordered = (["commandcode", "claude", "chatgpt"] as const).map(id => quotas.get(id) ?? missing(id));
            publish(quotaPanel(ordered, now(), latestAccounts ? { agentrouter: latestAccounts.agentrouter } : undefined));
            if (quotaReader?.accounts) {
                const token = generation;
                void quotaReader.accounts().then(accounts => {
                    if (!accounts || stopped || token !== generation || accounts === latestAccounts) return;
                    latestAccounts = accounts;
                    const current = (["commandcode", "claude", "chatgpt"] as const).map(id => quotas.get(id) ?? missing(id));
                    publish(quotaPanel(current, now(), { agentrouter: accounts.agentrouter }));
                }).catch(error => log("debug", "quota.accounts_failed", { error }));
            }
            publish(schedulesPanel(schedules, now()));
            if (quotaReader?.history) {
                if (latestHistory) publish(trendPanel(ordered, latestHistory, now()));
                // Refresh in the background (the reader caches for 2 min); republish when new data arrives.
                const token = generation;
                void quotaReader.history(32).then(history => {
                    if (!history || stopped || token !== generation || history === latestHistory) return;
                    latestHistory = history;
                    const current = (["commandcode", "claude", "chatgpt"] as const).map(id => quotas.get(id) ?? missing(id));
                    publish(trendPanel(current, history, now()));
                }).catch(error => log("debug", "quota.trend_failed", { error }));
            }
        } catch (error) {
            notify(context, `Unable to publish quota sidebar: ${String(error)}`, "warning");
        }
    }
    /**
     * Fetch every provider from its own endpoint, with per-provider backoff so a 429 or a network
     * error never turns into a poll storm. A failed refresh keeps the last good reading; the panel
     * shows its age instead of pretending it is current.
     */
    const backoff = new Map<s_provider_id, { failures: number; nextAt: number }>();
    let publishedSignature = "", publishedAt = 0, shownSignature = "", shownAt = 0, ccAt = 0;
    const nextExhaustionRefresh = new Map<s_provider_id, number>();
    let pendingExhaustion: { provider: s_provider_id; model: string; session: string } | undefined;
    const exhaustionNotices = new Set<string>();
    let refreshing: Promise<void> | undefined;
    async function refreshQuotas(force = false, only?: s_provider_id, reason: QuotaReadReason = force ? "manual" : "poll"): Promise<void> {
        if (stopped) return;
        const token = generation;
        if (refreshing) {
            await refreshing;
            if (!force || stopped || token !== generation) return;
        }
        const work = doRefresh(force, only, reason);
        refreshing = work;
        try { await work; } finally { if (refreshing === work) refreshing = undefined; }
    }
    async function doRefresh(force: boolean, only: s_provider_id | undefined, reason: QuotaReadReason): Promise<void> {
        const token = generation, nowMs = now();
        // The shared reader owns production cooldown/TTL. Local backoff is only for the legacy
        // injected test boundary and must not turn a cache read into a failed HTTP attempt.
        const ids = (["commandcode", "claude", "chatgpt"] as const).filter(id => (!only || id === only)
            && (only !== undefined || canDeliver() || reason === "manual")
            && (quotaReader || (force && !backoff.get(id)?.failures) || (backoff.get(id)?.nextAt ?? 0) <= nowMs));
        log("debug", "quota.refresh", { reason, force, provider: only, providers: ids });
        if (!ids.length) return;
        const injected = options.fetchQuotas?.(ids);
        await Promise.all(ids.map(async id => {
            const old = quotas.get(id);
            let quota: s_quota;
            try {
                quota = injected ? (await injected)[id] : quotaReader ? await quotaReader.read(id, { force, reason }) : missing(id);
            } catch (error) { quota = { ...missing(id), unavailable: String(error) }; }
            if (stopped || token !== generation) return;
            if (!validQuota(quota) || quota.provider !== id) quota = { ...missing(id), unavailable: "invalid provider payload" };
            if (quota.unavailable) {
                if (!quotaReader) {
                    const failures = (backoff.get(id)?.failures ?? 0) + 1;
                    backoff.set(id, { failures, nextAt: nowMs + Math.min(300_000, 30_000 * 2 ** (failures - 1)) });
                }
                // A scoped reader already retains only the correct identity's last-good values.
                quotas.set(id, !quotaReader && old?.windows.length ? { ...old, ...quota, windows: old.windows, fetchedAt: old.fetchedAt } : quota);
                reconcileReset(quotas.get(id)!);
            } else {
                backoff.set(id, { failures: 0, nextAt: nowMs + POLL_MS }); quotas.set(id, quota);
                // Announce only a NEW grant (count above what any session last saw), never on session
                // start/reload; exhaustion messages name available grants when they actually matter.
                if (quota.resets !== undefined) {
                    const grant = observeGrants(stateRoot, id, quota.resets, nowMs);
                    if (grant.announce && canDeliver()) {
                        const kinds = describeResetGrants(quota.resetGrants);
                        notify(context, `${quota.resets} reset credit${quota.resets === 1 ? "" : "s"} now available${kinds ? ` · ${kinds}` : ""}.\nRedeem one yourself to resume sooner; nothing is spent automatically.`,
                            "success", `${quota.label}: new reset credit`);
                    }
                }
                reconcileReset(quota);
            }
        }));
        if (stopped || token !== generation) return;
        reevaluateExhaustion();
        // Live ticks run every second: write/repaint only when the data changed (or periodically).
        const signature = quotaSignature();
        if (reason !== "poll" || force || signature !== publishedSignature || now() - publishedAt >= REPAINT_MS) {
            publishedSignature = signature; publishedAt = now();
            persistLive(); void ensurePanels().then(() => { if (!stopped && token === generation) publishQuotas(); });
        }
    }
    function quotaSignature(): string {
        try { return JSON.stringify([...quotas.entries()].sort(([a], [b]) => a.localeCompare(b))); } catch { return String(now()); }
    }
    function missing(id: s_provider_id): s_quota {
        return { provider: id, label: id === "commandcode" ? "Command Code" : id === "claude" ? "Claude" : "ChatGPT", fetchedAt: now(), windows: [], unavailable: firstReadDone ? "no native credentials" : CHECKING };
    }
    function validQuota(q: any): q is s_quota {
        return q && ["commandcode", "claude", "chatgpt"].includes(q.provider) && typeof q.label === "string"
            && Number.isFinite(q.fetchedAt) && q.fetchedAt <= now() && Array.isArray(q.windows)
            && q.windows.every((w: any) => w && typeof w.id === "string" && typeof w.label === "string" && Number.isFinite(w.usedPct) && w.usedPct >= 0 && (w.resetAt === undefined || (Number.isFinite(w.resetAt) && w.resetAt > 0 && w.resetAt <= 8.64e12)));
    }
    function resetLine(): string | undefined {
        return resetBadge([...quotas.values()].filter((quota): quota is s_quota => Boolean(quota)));
    }
    /** Repaint the status line/sidebar only when the data changed, or every REPAINT_MS for countdowns. */
    function showIfChanged() {
        const signature = quotaSignature();
        if (signature === shownSignature && now() - shownAt < REPAINT_MS) return;
        show();
    }
    function show() {
        if (stopped) return;
        shownSignature = quotaSignature(); shownAt = now();
        context?.ui?.setStatus?.("quota", [statusLine(active(context), started, now()), resetLine()].filter(Boolean).join(" · "));
        void ensurePanels()
            .then(() => { if (!stopped) publishQuotas(); })
            .catch(error => {
                if (!stopped) notify(context, `Unable to publish quota sidebar: ${String(error)}`, "warning");
            });
    }

    function accept(provider: string, snapshot: s_snapshot) {
        const id = providerFamily(provider);
        if (id === "claude" && !nativeClaudeUsageEligible(env)) return;
        const key = snapshotKey(provider); if (!key) return;
        snapshots.set(key, snapshot); persistCache();
        if (id) {
            const delta: s_quota = { provider: id, label: id === "claude" ? "Claude" : "Command Code", source: "native-response",
                observedAt: snapshot.fetchedAt, fetchedAt: snapshot.fetchedAt,
                windows: snapshot.windows.map(w => ({ ...w, label: w.id, source: "native-response", observedAt: snapshot.fetchedAt })),
                status: snapshot.status === "rejected" ? "limit reached" : "ok" };
            if (quotaReader?.observe) {
                const token = generation, version = (nativeVersions.get(id) ?? 0) + 1;
                nativeVersions.set(id, version);
                // Do not merge the local display cache: it has no authoritative credential scope.
                // Pending data stay explicitly unverified until the reader returns its scoped merge.
                quotas.set(id, { ...delta, unavailable: "Native observation is being associated with the current account" });
                reconcileReset(quotas.get(id)!);
                void quotaReader.observe(id, delta).then(scoped => {
                    if (stopped || generation !== token || nativeVersions.get(id) !== version) return;
                    if (scoped && validQuota(scoped) && scoped.provider === id) {
                        quotas.set(id, scoped); reconcileReset(scoped); persistLive(); show();
                    } else log("warn", "quota.observe_unverified", { provider: id });
                }).catch(error => log("warn", "quota.observe_failed", { provider: id, error }));
            } else {
                // Legacy/injected fetch-only callers have no shared observer. Preserve their test
                // boundary while carrying each old window's own observation age.
                const old = quotas.get(id) ?? missing(id);
                const windows = [...old.windows.filter(w => !snapshot.windows.some(x => x.id === w.id)).map(w => ({ ...w, observedAt: quotaWindowObservedAt(old, w) })), ...delta.windows];
                const observedAt = Math.min(...windows.map(w => w.observedAt ?? 0));
                const next = { ...old, ...delta, unavailable: undefined, failure: undefined, windows, fetchedAt: observedAt, observedAt };
                quotas.set(id, next); reconcileReset(next, snapshot.windows.map(w => w.id));
            }
        }
        show();
    }
    async function refreshCC(ctx: s_context) {
        if (!fetchCommandCodeSnapshot || providerFamily(ctx.model?.provider) !== "commandcode") return;
        const provider = ctx.model?.provider; if (!provider) return;
        const token = generation;
        try {
            const key = await ctx.modelRegistry?.getApiKeyForProvider?.(provider);
            const snapshot = key ? await fetchCommandCodeSnapshot(key) : undefined;
            if (!stopped && token === generation && snapshot) accept(provider, snapshot);
        } catch { /* failed polls are not zero usage */ }
    }
    function sessionId(): string { return context?.sessionManager?.getSessionId?.() ?? context?.sessionManager?.getSessionFile?.() ?? "current"; }
    function modelIdentity(): string { return `${context?.model?.provider ?? ""}/${context?.model?.id ?? ""}`; }
    function selectedProvider(): s_provider_id | undefined {
        const provider = context?.model?.provider;
        return providerFamily(provider) ?? (["openai-codex", "chatgpt", "codex"].includes(provider ?? "") ? "chatgpt" : undefined);
    }
    function selectedQuota(): s_quota | undefined {
        const id = selectedProvider();
        return id ? quotas.get(id) : undefined;
    }
    function effectiveReset(q: s_quota | undefined): number | undefined {
        const blocked = q?.windows.filter(w => w.usedPct >= 100) ?? [];
        if (!blocked.length || blocked.some(w => !w.resetAt)) return undefined;
        return Math.max(...blocked.map(w => w.resetAt!));
    }
    function applyScheduleMutation(mutation: s_schedule_mutation) {
        const result = mutateSchedules(stateRoot, mutation);
        schedules = result.schedules;
        if (result.ok) scheduleRetryAt = 0;
        return result;
    }
    function reevaluateExhaustion(): void {
        const pending = pendingExhaustion;
        if (!pending || stopped || pending.model !== modelIdentity() || pending.session !== sessionId()) return;
        const quota = quotas.get(pending.provider), reset = effectiveReset(quota);
        if (!reset || quota?.unavailable) return;
        const existing = schedules.find(entry => entry.automatic && entry.sessionId === pending.session && entry.model === pending.model);
        if (existing) { pendingExhaustion = undefined; return; }
        const schedule: s_schedule = { id: `auto-${randomUUID()}`, provider: pending.provider,
            kind: "message", at: reset + 60, automatic: true, sessionId: pending.session, model: pending.model, note: "continue" };
        if (applyScheduleMutation({ action: "add", schedules: [schedule], owner: pending.session }).ok) {
            pendingExhaustion = undefined; armSchedules();
        }
    }
    function cancelAutomatic(): void {
        pendingExhaustion = undefined;
        applyScheduleMutation({ action: "cancel-automatic", owner: sessionId() });
        armSchedules();
    }
    function armSchedules(): void {
        if (scheduleTimer !== undefined) clearTimer(scheduleTimer as any);
        if (stopped || !canDeliver()) return;
        const mine = schedules.filter(x => x.sessionId === sessionId());
        if (!mine.length) { scheduleTimer = undefined; return; }
        const token = generation, owner = sessionId();
        scheduleTimer = setTimer(() => {
            if (!stopped && token === generation && owner === sessionId()) return fireSchedules();
        }, Math.max(0, Math.min(MAX_TIMER_MS, Math.max(scheduleRetryAt, Math.min(...mine.map(x => x.at * 1000))) - now())));
    }
    /** Latest window state for a trigger binding: one cache-aware read, no force. */
    async function resolveTrigger(trigger: NonNullable<s_schedule["trigger"]>): Promise<{ resetAt: number | undefined; observedAt: number | undefined }> {
        if (!quotaReader) return { resetAt: undefined, observedAt: undefined };
        const quota = await quotaReader.read(trigger.provider, { reason: "poll" });
        const window = quota.windows.find(w => w.id === trigger.window);
        return { resetAt: window?.resetAt, observedAt: window?.observedAt ?? quota.observedAt ?? quota.fetchedAt };
    }
    /** Keep the stored `at` (and binding) close to the live decision so the timer and sidebar stay honest. */
    async function advisoryTriggerUpdate(entry: s_schedule, decision: { at: number; adoptBound?: number }): Promise<void> {
        const trigger = entry.trigger!;
        const adopt = decision.adoptBound !== undefined && decision.adoptBound !== trigger.boundResetAt
            ? { boundResetAt: decision.adoptBound } : {};
        const at = Math.round(decision.at);
        if (Math.abs(at - entry.at) <= 60 && !Object.keys(adopt).length) return;
        const next: s_schedule = { ...entry, at, ...(Object.keys(adopt).length ? { trigger: { ...trigger, ...adopt } } : {}) };
        if (!isSchedule(next)) return;
        const result = applyScheduleMutation({ action: "reschedule", expected: entry, at: next.at, owner: sessionId() });
        if (result.ok) schedules = result.schedules;
    }
    /** One scheduled shell command. Output goes to a notification, never to the model. */
    function runScheduledCommand(id: string, command: string): Promise<void> {
        return new Promise(resolve => {
            exec(command, { timeout: 120_000, killSignal: "SIGKILL", maxBuffer: 1 << 20, shell: "/bin/bash" }, (error, stdout, stderr) => {
                const tail = (String(stdout) + (stderr ? `\n${stderr}` : "")).trim();
                const clipped = tail.length > 1200 ? `…${tail.slice(-1200)}` : tail;
                if (error) notify(context, clipped || "(no output)", "warning", `Schedule ${id} failed · ${error.killed ? "killed after 120s" : `exit ${error.code ?? "?"}`}`);
                else notify(context, clipped || "(no output)", "success", `Schedule ${id} finished`);
                log("info", "schedule.command", { id, ok: !error, code: error?.code ?? 0, bytes: tail.length });
                resolve();
            });
        });
    }
    async function dispatchClaimed(claimed: s_schedule, token: number): Promise<void> {
        if (claimed.kind === "check") {
            const readAt = now();
            await refreshQuotas(true, claimed.provider === "any" ? undefined : claimed.provider, "scheduled-reset");
            if (stopped || token !== generation) return;
            const targets = claimed.provider === "any" ? [...quotas.values()] : [quotas.get(claimed.provider)].filter((q): q is s_quota => Boolean(q));
            const verified = targets.length > 0 && targets.every(q => freshQuota(q, readAt, now()));
            if (context) reportQuotas(context, targets, schedules, now(), verified ? "Quota refreshed" : "Quota refresh incomplete",
                `Scheduled check. ${verified ? "Fresh provider values." : "Some values could not be refreshed; last-good values shown."} No prompt sent.`,
                verified ? "success" : "warning");
            log(verified ? "info" : "warn", "schedule.quota_refresh", { schedule: claimed.id, provider: claimed.provider, verified });
        } else if (claimed.kind === "command") {
            await runScheduledCommand(claimed.id, claimed.note ?? "");
            if (stopped || token !== generation) return;
        } else if (claimed.kind === "message" || claimed.automatic) pi.sendUserMessage?.(claimed.note ?? "continue", { deliverAs: "followUp" });
        else notify(context, claimed.note ?? `${claimed.provider} ${claimed.window ?? ""} reminder`.replace(/\s+/g, " "), "info", "Reminder");
    }
    async function handleTriggerSchedule(entry: s_schedule, token: number): Promise<void> {
        const trigger = entry.trigger!;
        const latest = await resolveTrigger(trigger);
        const decision = resolveTriggerSchedule(trigger, latest, now());
        if (decision.decision === "wait") { await advisoryTriggerUpdate(entry, decision); return; }
        // Due. Claim (persist) before dispatch so a crash cannot double-fire.
        const result = applyScheduleMutation({ action: "fire", expected: entry, now: now() / 1000, owner: sessionId() });
        if (!result.ok || !result.claimed) { if (schedules.some(x => x.id === entry.id && x.at === entry.at)) scheduleRetryAt = now() + POLL_MS; return; }
        const claimed = result.claimed;
        log("debug", "schedule.claim", { id: claimed.id, trigger: `${trigger.provider}:${trigger.window}+${trigger.offsetSeconds}s`, repeat: trigger.repeat });
        if (trigger.repeat) {
            const readded = result.schedules.find(x => x.id === claimed.id && x.trigger);
            if (readded?.trigger) {
                const span = WINDOW_SPAN[trigger.window];
                const nextBound = latest.resetAt !== undefined && latest.resetAt > (trigger.boundResetAt ?? latest.resetAt)
                    ? latest.resetAt : (trigger.boundResetAt ?? now() / 1000) + span;
                const nextAt = Math.round(nextBound + trigger.offsetSeconds);
                if (nextAt > readded.at + 60) {
                    const rebound = applyScheduleMutation({ action: "reschedule", expected: readded, at: nextAt, owner: sessionId() });
                    if (rebound.ok) schedules = rebound.schedules;
                }
            }
        }
        await dispatchClaimed(claimed, token);
    }
    async function fireSchedules(): Promise<void> {
        if (stopped || scheduleRunning || !canDeliver()) return;
        scheduleRunning = true;
        const token = generation;
        try {
            for (const entry of [...schedules]) {
                if (entry.sessionId !== sessionId()) continue;
                if (entry.trigger) { await handleTriggerSchedule(entry, token); continue; }
                if (entry.at * 1000 > now()) continue;
                if (entry.automatic) {
                    if (entry.model !== modelIdentity()) { cancelAutomatic(); continue; }
                    const readAt = now();
                    await refreshQuotas(true, selectedProvider(), "exhaustion");
                    if (stopped || token !== generation || !schedules.some(x => x.id === entry.id) || entry.model !== modelIdentity()) return;
                    const quota = selectedQuota(), reset = effectiveReset(quota);
                    // A past reset is not evidence of recovered quota. Fresh live readings must clear every gate.
                    if (!quota || (quota.provider === "commandcode" ? ["5h", "7d", "1mo"] : ["5h", "7d"]).some(id => !quota.windows.some(w => w.id === id)) || !freshQuota(quota, readAt, now()) || quota.windows.some(w => quotaWindowObservedAt(quota, w) < readAt || quotaWindowObservedAt(quota, w) > now()) || quota.windows.some(w => w.usedPct >= 100) || quota.status?.startsWith("limit reached") || context?.isIdle?.() === false) {
                        const result = applyScheduleMutation({ action: "reschedule", expected: entry, at: Math.max(now() / 1000 + 30, reset ? reset + 60 : 0), owner: sessionId() });
                        if (!result.ok && schedules.some(x => x.id === entry.id && x.at === entry.at)) scheduleRetryAt = now() + POLL_MS;
                        continue;
                    }
                } else if (entry.kind === "message" && context?.isIdle?.() === false) {
                    const result = applyScheduleMutation({ action: "reschedule", expected: entry, at: now() / 1000 + 30, owner: sessionId() });
                    if (!result.ok && schedules.some(x => x.id === entry.id && x.at === entry.at)) scheduleRetryAt = now() + POLL_MS;
                    continue;
                }
                // Persist before dispatch. The transaction retires this occurrence and derives recurrence from latest state.
                log("debug", "schedule.claim", { id: entry.id, kind: entry.kind, automatic: entry.automatic ?? false, at: entry.at });
                const result = applyScheduleMutation({ action: "fire", expected: entry, now: now() / 1000, owner: sessionId() });
                if (!result.ok || !result.claimed) {
                    if (schedules.some(x => x.id === entry.id && x.at === entry.at)) scheduleRetryAt = now() + POLL_MS;
                    continue;
                }
                await dispatchClaimed(result.claimed, token);
                if (stopped || token !== generation) return;
            }
        } finally { scheduleRunning = false; if (!stopped && token === generation) { armSchedules(); show(); } }
    }
    pi.on("message_end", async (event: any, ctx: s_context) => {
        const message = event.message;
        telemetry?.record(message);
        // Multiple lifecycle passes must not nest our banner or reinterpret its saved raw diagnostic.
        if (typeof message?.harnessOriginalQuotaErrorMessage === "string") return;
        if (isProviderSafetyBlock(message?.errorMessage ?? "")) return;
        if (message?.role !== "assistant" || message.stopReason !== "error" || !/quota|usage[ _-]?limit|rate[ _-]?limit|credit.*exhaust|credit.*insufficient|subscription sharing|out of.*credits|hit your(?: session)? limit/i.test(message.errorMessage ?? "")) return;
        if (typeof message.provider !== "string" || typeof message.model !== "string"
            || message.provider !== ctx.model?.provider || message.model !== ctx.model?.id) return;
        context = ctx;
        const id = selectedProvider();
        if (!id) return;
        const token = generation, identity = modelIdentity();
        const header = id === "claude" ? snapshots.get("claude") : undefined;
        const freshRejection = header?.status === "rejected" && header.fetchedAt >= now() - POLL_MS;
        if (!freshRejection && (nextExhaustionRefresh.get(id) ?? 0) <= now()) {
            nextExhaustionRefresh.set(id, now() + POLL_MS);
            await refreshQuotas(true, id, "exhaustion");
        } else if (refreshing) await refreshing;
        if (stopped || token !== generation || identity !== modelIdentity()) return;
        const quota = quotas.get(id) ?? missing(id);
        const confirmed = !quota.unavailable && quota.windows.some(w => w.usedPct >= 100
            && quotaWindowObservedAt(quota, w) >= now() - POLL_MS && quotaWindowObservedAt(quota, w) <= now());
        const subscriptionReported = /quota|usage[ _-]?limit|subscription sharing|credit.*(?:exhaust|insufficient)|out of.*credits|hit your(?: session)? limit/i.test(message.errorMessage);
        const terminal = confirmed || /insufficient[_ -]quota|quota.*(?:exceed|exhaust)|(?:subscription|credits?|billing|budget).*(?:exceed|exhaust|limit|insufficient)|out of (?:credits|budget)|(?:hit|reached) (?:your|the) (?:session |usage )?limit/i.test(message.errorMessage);
        const resetKey = JSON.stringify([sessionId(), identity, id,
            quota.windows.filter(w => w.usedPct >= 100).map(w => [w.id, w.resetAt ?? null]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))) ]);
        const original = message.errorMessage;
        // The native classifier recognizes 'quota exceeded' ahead of transient 429/network wording.
        // Only verified or explicitly reported subscription exhaustion gets this terminal classification.
        const retryPolicy = terminal ? "Quota exceeded. Automatic retries paused; check /quota before continuing.\n" : "";
        if (terminal && exhaustionNotices.has(resetKey)) {
            // Keep an unresolved pending refresh, but don't create a new one after manual cancellation.
            log("info", "quota.exhaustion_duplicate", { provider: id, model: identity });
            return { message: { ...message, harnessOriginalQuotaErrorMessage: original,
                errorMessage: `Quota exceeded. ${quota.label} limit already reported for this reset window. See /quota for current details. Original diagnostic is preserved with this message.` } };
        }
        if (!confirmed && !subscriptionReported) pendingExhaustion = undefined;
        else {
            pendingExhaustion = { provider: id, model: identity, session: sessionId() };
            reevaluateExhaustion();
        }
        const schedule = schedules.find(x => x.automatic && x.sessionId === sessionId() && x.model === identity);
        if (terminal) {
            exhaustionNotices.add(resetKey);
            if (exhaustionNotices.size > 128) {
                const oldest = exhaustionNotices.values().next().value;
                if (oldest !== undefined) exhaustionNotices.delete(oldest);
            }
        }
        const detail = quota.windows.map(w => `${w.label}: ${w.usedPct.toFixed(1)}% used · ${Math.max(0, 100 - w.usedPct).toFixed(1)}% left · ${w.resetAt ? `reset ${formatReset(w.resetAt)} (in ${countdownText(w.resetAt, now())})` : "reset not reported"}`).join("\n")
            + (quota.unavailable ? `\nQuota unavailable: ${quota.unavailable}; awaiting bounded refresh.` : "");
        return { message: { ...message, harnessOriginalQuotaErrorMessage: original, errorMessage: `✦ ${quota.label} — ${confirmed ? "subscription quota exhausted" : "provider limit reported"}\n${retryPolicy}${detail}\n${quota.resets ? `⚡ ${quota.resets} LIMIT RESET available — redeem manually to resume sooner.\n` : ""}${schedule ? `Auto-continue armed for ${formatReset(schedule.at)} (+60s safety delay).` : "No safe reset reported; auto-continue not armed."} Cancel with /quota cancel, /schedule cancel <id>, or ANY model/provider switch.\nOriginal diagnostic: ${message.errorMessage}` } };
    });
    function dispose() {
        generation++;
        pendingExhaustion = undefined; nextExhaustionRefresh.clear(); exhaustionNotices.clear(); scheduleRetryAt = 0;
        stopped = true; for (const panel of panels.values()) panel.dispose(); panels.clear(); registerPanel = undefined; panelLoad = undefined; panelRetryAt = 0; firstReadDone = false; if (poll !== undefined) clearTimer(poll as any);
        if (scheduleTimer !== undefined) clearTimer(scheduleTimer as any); scheduleTimer = undefined;
        log("info", "quota.dispose", { session: sessionId(), generation });
        resetNotices.dispose(); poll = undefined;
        // Flush, not dispose: the same instance can serve the next session after a /new or /resume.
        void telemetry?.flush();
    }
    pi.on("session_start", async (_event: any, ctx: s_context) => {
        dispose();
        seen.clear(); snapshots.clear(); backoff.clear();
        context = ctx; stopped = false;
        applyScheduleMutation({ action: "cancel-automatic", owner: sessionId(), ...(selectedProvider() ? { keepModel: modelIdentity() } : {}) });
        // Session privacy + ghost cleanup: identity-less or other-session entries never surface
        // here, and past-due entries of sessions that are gone can never fire. Retire them so
        // replays cannot resurrect them, then continue with only this session's own rows.
        const stored = loadSchedules(stateRoot);
        const prune = pruneForeignSchedules({ schedules: stored }, sessionId(), now() / 1000);
        if (prune.retire.length) {
            if (applyScheduleMutation({ action: "prune", entries: prune.retire, owner: sessionId() }).ok) log("info", "schedule.prune_foreign", { retired: prune.retire.length, session: sessionId() });
        }
        armSchedules();
        const token = generation;
        const timestamp = Date.parse(ctx.sessionManager?.getHeader?.()?.timestamp ?? "");
        started = Number.isFinite(timestamp) ? timestamp : now();
        // v1 snapshots may have the utilization >1 bug. Never reuse those readings.
        try {
            const cached = JSON.parse(readFileSync(cachePath, "utf8"));
            if (cached.version === 2) for (const [key, value] of Object.entries(cached.snapshots)) {
                if (isSnapshot(value)) snapshots.set(key, value);
            }
        } catch { /* no cache */ }
        let legacy = false;
        // Transcript pending forecasts have no freshness/activity provenance. Never replay them.
        // Completed entries are denial evidence only, shared beyond a branch's local visibility.
        for (const e of (ctx.sessionManager?.getEntries?.() ?? branch(ctx))) {
            if (e.type !== "custom" || e.customType !== ENTRY) continue;
            if (e.data?.kind === "schedule") legacy = true;
            if (["done", "cancel"].includes(e.data?.kind)) legacy = false;
            if (e.data?.kind === "notice-done" && typeof e.data.key === "string") {
                const match = /^(commandcode|claude|chatgpt):(5h|7d):(\d+(?:\.\d+)?)$/.exec(e.data.key);
                if (match) resetNotices.completed(match[1] as s_provider_id, match[2]!, Number(match[3]));
            }
        }
        log("info", "quota.lifecycle_reconcile", { session: sessionId(), legacyPendingIgnored: true });
        if (legacy) pi.appendEntry?.(ENTRY, { kind: "cancel", reason: "unrecognized legacy schedule schema" });
        // Panels from the first frame: cached readings where there are any, "checking…" for the rest, and the
        // schedules; the first fetch then replaces them (failures stay visible as their own rows).
        show();
        await refreshCC(ctx);
        if (token !== generation || stopped) return;
        await refreshQuotas();
        if (token !== generation || stopped) return;
        firstReadDone = true;
        show();
        const tick = () => {
            poll = setTimer(async () => {
                if (stopped || token !== generation) return;
                // Command Code's own snapshot API is a real provider request: keep it at the slow cadence.
                if (context && now() - ccAt >= POLL_MS) { ccAt = now(); await refreshCC(context); }
                if (stopped || token !== generation) return;
                await refreshQuotas();
                if (stopped || token !== generation) return;
                showIfChanged(); tick();
            }, quotaReader?.live ? LIVE_POLL_MS : POLL_MS);
        };
        if (canDeliver()) tick();
    });
    pi.on("session_tree", async (_event: any, ctx: s_context) => {
        context = ctx; generation++; resetNotices.dispose();
        if (poll !== undefined) clearTimer(poll as any); poll = undefined;
        cancelAutomatic();
        await refreshQuotas(true, undefined, "manual"); show();
        // Tree navigation does not imply session_start; keep one polling owner alive afterward.
        const token = generation;
        const tick = () => { poll = setTimer(async () => {
            if (stopped || token !== generation) return;
            await refreshQuotas(); if (stopped || token !== generation) return; showIfChanged(); tick();
        }, quotaReader?.live ? LIVE_POLL_MS : POLL_MS); };
        if (canDeliver()) tick();
    });
    pi.on("session_shutdown", dispose);
    pi.on("after_provider_response", (event: any, ctx: s_context) => {
        context = ctx;
        const snapshot = parseClaudeHeaders(event.headers);
        if (snapshot) snapshot.fetchedAt = now();
        if (snapshot && ctx.model && providerFamily(ctx.model.provider) === "claude") accept(ctx.model.provider, snapshot);
    });
    pi.on("before_agent_start", async (_event: any, ctx: s_context) => {
        context = ctx; await refreshCC(ctx); void refreshQuotas(); show();
        const note = nextNote(active(ctx), seen, started, now());
        if (note) notify(ctx, note, "warning", "Usage threshold crossed");
    });
    pi.on("model_select", (_event: any, ctx: s_context) => { context = ctx; cancelAutomatic(); show(); });
    pi.on("agent_end", async (_event: any, ctx: s_context) => { context = ctx; await refreshCC(ctx); show(); });
    pi.registerCommand?.("quota", {
        description: "Live quota for Command Code, Claude and ChatGPT — /quota [refresh|cancel]",
        getArgumentCompletions: (prefix: string) => ["refresh", "cancel"]
            .filter(value => value.startsWith(prefix.trim()))
            .map(value => ({ value, label: value, description: value === "refresh" ? "Request current quota; respects source availability and cooldowns" : "Cancel automatic continuation; reset notices and other schedules stay enabled" })),
        async handler(args: string, ctx: s_context) {
            context = ctx;
            if (args.trim() === "cancel") {
                cancelAutomatic();
                notify(ctx, "Automatic continue cancelled. Provider reset notifications remain enabled.", "info"); return;
            }
            await refreshQuotas(args.trim() === "refresh", undefined, "manual");
            reportQuotas(ctx, (["commandcode", "claude", "chatgpt"] as const).map(id => quotas.get(id) ?? missing(id)), schedules, now(), "Quota overview",
                ctx.model?.provider === "openai" ? "Native OpenAI plan/API-key limits are separate from legacy Codex telemetry. Any retained Codex values below do not authorize this route or its automatic continuation. Manage ChatGPT plan usage: https://chatgpt.com/settings/usage" : undefined);
        },
    });
    const scheduleCompletions = (prefix: string) => {
        const words = prefix.split(/\s+/);
        const items: Array<{ value: string; label: string; description?: string }> = [];
        const head = prefix.slice(0, prefix.lastIndexOf(" ") + 1);
        const add = (value: string, label: string, description: string) => items.push({ value: head + value, label, description });
        if (words.length <= 1) {
            add("list", "list", "Show every schedule with its countdown");
            add("add", "add <provider> <5h|7d|1mo> <when>", "Create a schedule: 90m, 2h, 3d or an ISO timestamp");
            add("cancel", "cancel <id>", "Cancel a schedule by id");
            add("tui", "tui", "Open the interactive schedule editor");
            add("remind", "remind <when> <text>", "Notification-only reminder");
            add("message", "message <when> <text>", "Send arbitrary user text later");
            add("command", "command <when> <shell command>", "Run a shell command later; no model turn");
            add("refresh", "refresh <provider|all> <when>", "Fetch and report quota later without starting a model turn");
            add("every", "every <interval>|on <provider> <window> message|remind|command|refresh", "Persistent recurring schedule");
        } else if (words[0] === "add" && words.length === 2) {
            for (const provider of ["commandcode", "claude", "chatgpt", "any"]) add(provider, provider, "Provider to watch");
        } else if (words[0] === "add" && words.length === 3) {
            for (const window of ["5h", "7d", "1mo"]) add(window, window, "Quota window");
        } else if (words[0] === "add") {
            for (const when of ["30m", "2h", "1d", "2026-11-09T01:00Z"]) add(when, when, "Relative or ISO time");
        } else if (["message", "remind", "command", "every"].includes(words[0] ?? "") && words.length === 2) {
            for (const when of ["30m", "60m", "2h", "00:30"]) add(when, when, "Delay, wall clock or ISO time");
            add("on", "on <provider> <window>[+60s]", "Fire when that quota window resets");
        } else if (words[0] === "refresh" && words.length === 2) {
            for (const provider of ["commandcode", "claude", "chatgpt", "all"]) add(provider, provider, "Provider quota to fetch; no model prompt");
        } else if (words[0] === "refresh" && words.length === 3) {
            for (const when of ["30m", "2h", "1d"]) add(when, when, "When to fetch quota");
        } else if (words[0] === "every" && words.length === 3) {
            add("message", "message", "Send a recurring user message"); add("remind", "remind", "Recurring notification only"); add("refresh", "refresh", "Recurring quota fetch; no model turn"); add("command", "command", "Recurring shell command");
        } else if (words[0] === "every" && (words[1] ?? "") === "on" && words.length === 4) {
            add("message", "message", "Send a recurring user message after each reset"); add("remind", "remind", "Recurring notification after each reset"); add("command", "command", "Recurring shell command after each reset"); add("refresh", "refresh", "Recurring quota fetch after each reset");
        } else if (words[0] === "every" && words[2] === "refresh") {
            for (const provider of ["commandcode", "claude", "chatgpt", "all"]) add(provider, provider, "Provider quota to fetch");
        } else if (words[0] === "cancel") {
            for (const entry of schedules) add(entry.id, entry.id, `${entry.kind} ${entry.provider}${entry.window ? `:${entry.window}` : ""}`);
        }
        const needle = prefix.slice(prefix.lastIndexOf(" ") + 1).toLowerCase();
        return items.filter(item => item.value.slice(head.length).toLowerCase().startsWith(needle));
    };

    pi.registerCommand?.("schedule", {
        description: "Persistent schedules — keyboard TUI; list | cancel <id> | add <provider> <window> <when> | remind|message|command <when> <text> | refresh <provider|all> <when> | every <interval>|on <provider> <window>[+60s] message|remind|command|refresh",
        getArgumentCompletions: scheduleCompletions,
        async handler(args: string, ctx: s_context) {
            context = ctx;
            const trimmed = args.trim();
            const openTui = async () => {
                if (ctx.hasUI === false) { notify(ctx, "/schedule needs arguments outside interactive mode; use list, message, remind or every.", "info"); return; }
                const selected = ctx.mode === "tui" && ctx.ui.custom
                    ? await ctx.ui.custom((tui: any, theme: any, _keys: any, done: any) => scheduleBoard(tui, theme, schedules.filter(x => !x.sessionId || x.sessionId === sessionId()), now(), done))
                    : await ctx.ui.select(`✦ SCHEDULES · ${schedules.length} armed`, ["list", "remind", "message", "every", "refresh", "add", ...(schedules.length ? ["cancel"] : [])]);
                if (selected === undefined) return;
                if (selected.startsWith("cancel ")) { apply(selected); return; }
                const choice = selected;
                if (choice === "list") return notifyList();
                if (["remind", "message", "every"].includes(choice)) {
                    const when = await ctx.ui.input(choice === "every" ? "Recurrence interval — or a quota-reset binding" : "When",
                    "150s, 10m, 2h · 00:30 (next occurrence) · on claude 5h +60s · ISO time with timezone");
                    if (when === undefined) return;
                    let kind = choice;
                    if (choice === "every") {
                        kind = await ctx.ui.select("Recurring delivery — messages can use model/tools; reminders, refresh and commands do not", ["message", "remind", "command", "refresh"]);
                        if (kind === undefined) return;
                    }
                    if (kind === "refresh") {
                        const provider = await ctx.ui.select("Quota provider", ["commandcode", "claude", "chatgpt", "all"]);
                        if (provider !== undefined) apply(`every ${when} refresh ${provider}`); return;
                    }
                    const text = await ctx.ui.input(kind === "message" ? "User message — may use model tokens and tools"
                        : kind === "command" ? "Shell command — runs with this session's permissions at the scheduled time; no model turn"
                        : "Notification-only reminder", "Example: Check the test results");
                    if (text === undefined) return;
                    apply(`${choice} ${when} ${choice === "every" ? `${kind} ` : ""}${text}`); return;
                }
                if (choice === "refresh") {
                    const provider = await ctx.ui.select("Quota provider — fetches data, never starts a model turn", ["commandcode", "claude", "chatgpt", "all"]);
                    if (provider === undefined) return;
                    const when = await ctx.ui.input("When to fetch quota", "30m, 2h, 00:30, or on <window>[+60s] to fetch right after a reset");
                    if (when !== undefined) apply(`refresh ${provider} ${when}`); return;
                }
                if (choice === "add") {
                    const provider = await ctx.ui.select("Provider", ["commandcode", "claude", "chatgpt", "any"]);
                    if (provider === undefined) return;
                    const window = await ctx.ui.select("Window", ["5h", "7d", "1mo"]);
                    if (window === undefined) return;
                    const when = await ctx.ui.input("When", "90m, 2h, 3d, 00:30, or on +60s (right after this window resets)");
                    if (when === undefined) return;
                    apply(`add ${provider} ${window} ${when}`);
                    return;
                }
                if (choice === "cancel") {
                    const target = await ctx.ui.select("Cancel which schedule?", schedules.map(entry => entry.id));
                    if (target === undefined) return;
                    apply(`cancel ${target}`);
                }
            };
            const notifyList = () => {
                notify(ctx, schedules.length === 0
                    ? "No schedules. /schedule add <provider> <5h|7d|1mo> <when>"
                    : schedules.map(entry => `${entry.id}  ${entry.kind}  ${entry.provider}${entry.window ? `:${entry.window}` : ""}  ${formatReset(entry.at)}  (in ${countdownText(entry.at, now())})`).join("\n"), "info");
            };
            const apply = (text: string) => {
                const parsed = parseScheduleArgs(text, now());
                if ("error" in parsed) { notify(ctx, parsed.error, "warning"); return; }
                if (parsed.action === "list") { notifyList(); return; }
                if (parsed.action === "cancel") {
                    const result = applyScheduleMutation({ action: "cancel", id: parsed.id, owner: sessionId() });
                    if (!result.ok) { notify(ctx, `No owned schedule ${parsed.id}, or cancellation could not be saved.`, "warning"); return; }
                    log("info", "schedule.cancel", { id: parsed.id, session: sessionId() });
                    armSchedules(); show();
                    notify(ctx, `Cancelled ${parsed.id}`, "info");
                    return;
                }
                const result = applyScheduleMutation({ action: "add", schedules: [{ ...parsed.schedule, sessionId: sessionId() }], owner: sessionId() });
                if (!result.ok) { notify(ctx, "Schedule not saved; no message armed.", "error"); return; }
                log("info", "schedule.saved", { id: parsed.schedule.id, kind: parsed.schedule.kind, provider: parsed.schedule.provider, at: parsed.schedule.at, interval: parsed.schedule.interval });
                armSchedules(); show();
                notify(ctx, `Scheduled ${parsed.schedule.kind === "check" ? "quota refresh (no model turn)" : parsed.schedule.kind} for ${parsed.schedule.provider}${parsed.schedule.window ? `:${parsed.schedule.window}` : ""} at ${formatReset(parsed.schedule.at)}`, "info");
            };
            if (trimmed === "" || trimmed === "tui") { await openTui(); return; }
            apply(trimmed);
        },
    });
}

import { stripVTControlCharacters } from "node:util";
import type { ThemeColor } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import { describeResetGrants, usageRole, type s_quota, type s_window } from "./providers.ts";
import { QUOTA_DISPLAY_STALE_MS } from "./cadence.ts";
import { ZONE } from "./zone.ts";
import { expandKey, renderCard, type CardTone } from "../pi-harness-logging/card.ts";

/** Optional observation metadata is presentation-only; scheduling authority stays with the reader. */
export type QuotaReportWindow = s_window & { observedAt?: number; source?: string };
export type QuotaReportQuota = Omit<s_quota, "windows" | "failure"> & {
    windows: QuotaReportWindow[];
    source?: string;
    observedAt?: number;
    nextRetryAt?: number;
    failure?: { kind?: string; status?: number; requestId?: string; nextRetryAt?: number };
};
export type QuotaReportSchedule = {
    id: string; provider: string; kind: string; at: number; note?: string; window?: string;
    interval?: number; automatic?: boolean;
};
export type QuotaReportInput = {
    quotas: readonly QuotaReportQuota[];
    schedules: readonly QuotaReportSchedule[];
    nowMs: number;
    title?: string;
    /** Human explanation supplied by the scheduler; the renderer does not infer successful recovery. */
    reason?: string;
    /** Card colour: success for a confirmed reset, warning when unconfirmed; default accent. */
    tone?: CardTone;
};
type Theme = { fg(role: ThemeColor, text: string): string; bold?(text: string): string };
type QuotaReportHost = {
    registerEntryRenderer?: (type: string, renderer: (entry: { data?: unknown }, options: unknown, theme: Theme) => Component) => void;
    appendEntry?: (type: string, data: unknown) => void;
};
type Context = { hasUI?: boolean; ui?: { notify?: (text: string, level: "info" | "warning" | "error") => void } };
type Log = (level: "debug" | "info" | "warn" | "error", event: string, fields?: Record<string, unknown>) => void;
type Style = { fg(role: ThemeColor, text: string): string; bold(text: string): string };
export type QuotaReportView = { expanded?: boolean; expandKey?: string };
const TYPE = "pi-quota-report";
const TONES: readonly CardTone[] = ["accent", "success", "warning", "error"];
const PLAIN: Style = { fg: (_role, text) => text, bold: text => text };
const NAMES: Record<string, string> = { commandcode: "COMMAND CODE", claude: "CLAUDE", chatgpt: "CHATGPT" };
const clean = (value: string): string => stripVTControlCharacters(value).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "").replace(/\t/g, "  ");
const finiteTime = (value: number | undefined): value is number => typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 8.64e15;
const age = (at: number | undefined, now: number): string => !finiteTime(at) || at > now ? "Observation time unknown" : `${Math.floor((now - at) / 60000)}m ago`;
const duration = (seconds: number): string => {
    if (seconds < 60) return "<1m";
    const minutes = Math.floor(seconds / 60);
    if (minutes < 120) return `${minutes}m`;
    const hours = Math.floor(minutes / 60);
    return hours < 24 ? `${hours}h ${minutes % 60}m` : `${Math.floor(hours / 24)}d ${hours % 24}h`;
};
const date = (seconds: number): string => finiteTime(seconds * 1000)
    ? new Date(seconds * 1000).toLocaleString("en-GB", { timeZone: ZONE, weekday: "short", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })
    : "unknown";
/** Wall-clock time in the operator's zone: "02:28" within the next 20 hours, else "Sun 21:40", else with the date. */
const clock = (seconds: number, nowMs: number): string => {
    if (!finiteTime(seconds * 1000)) return "unknown";
    const ahead = seconds * 1000 - nowMs;
    const options: Intl.DateTimeFormatOptions = ahead >= 0 && ahead < 20 * 3600_000 ? { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }
        : ahead >= 0 && ahead < 6 * 86400_000 ? { weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }
            : { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" };
    return new Intl.DateTimeFormat("en-GB", { timeZone: ZONE, ...options }).format(seconds * 1000).replace(",", "");
};
const number = (value: number): string => Number.isFinite(value) ? String(Math.round(value * 10) / 10) : "unknown";
// Credit allowances can arrive with machine-precision tails (e.g. 67.57942014449999/70.01035049789999);
// display at most two decimals, trimming trailing zeros so integers stay integers.
const amount = (value: number): string => Number.isFinite(value) ? String(Number(value.toFixed(2))) : "unknown";

/** A partial native sample never lends its timestamp to a window it did not observe. */
export function quotaWindowObservedAt(quota: QuotaReportQuota, window: QuotaReportWindow): number | undefined {
    if (finiteTime(window.observedAt)) return window.observedAt;
    if (quota.windows.some(item => item.observedAt !== undefined)) return undefined;
    if (finiteTime(quota.observedAt)) return quota.observedAt;
    return finiteTime(quota.fetchedAt) ? quota.fetchedAt : undefined;
}

export function quotaWindowIsStale(quota: QuotaReportQuota, window: QuotaReportWindow, nowMs: number): boolean {
    const observed = quotaWindowObservedAt(quota, window);
    return Boolean(quota.unavailable) || observed === undefined || observed > nowMs || nowMs - observed >= QUOTA_DISPLAY_STALE_MS;
}

function failureRows(quota: QuotaReportQuota, nowMs: number, s: Style, expanded: boolean): string[] {
    if (!quota.unavailable && !quota.failure) return [];
    const status = quota.failure?.status ?? Number(quota.unavailable?.match(/HTTP\s*(\d{3})/i)?.[1]);
    const kind = quota.failure?.kind;
    let explanation = "Quota unavailable; showing last-good values";
    let action = "Check connectivity and /harness-debug status; /quota refresh respects provider cooldowns.";
    if (kind === "auth" || status === 401 || status === 403) {
        explanation = "Authentication failed; availability unknown";
        action = quota.provider === "claude" ? "Inspect: claude auth status. Reauthenticate only if the CLI requires it." : "Check this provider's native login; do not switch accounts automatically.";
    } else if (kind === "throttled" || status === 429) {
        explanation = "Usage fetch throttled, not model exhaustion";
        action = "Wait for the listed retry; /quota refresh does not bypass cooldowns.";
    } else if (kind === "invalid-payload") {
        explanation = "Provider data unreadable; no value invented";
    }
    const retry = quota.nextRetryAt ?? quota.failure?.nextRetryAt;
    const retryIn = finiteTime(retry) ? (retry > nowMs ? `retry in ${duration((retry - nowMs) / 1000)}` : "retry eligible") : "";
    const code = Number.isFinite(status) ? ` (HTTP ${status})` : "";
    if (!expanded) return [s.fg("warning", `  ! ${explanation}${code}${retryIn ? ` · ${retryIn}` : ""}`)];
    const rows = [s.fg("warning", `  ! ${explanation}${code}`), s.fg("muted", `    Detail: ${clean(quota.unavailable ?? kind ?? "unavailable")}`)];
    if (finiteTime(retry)) rows.push(s.fg("muted", `    Retry: ${date(retry / 1000)} (${retry > nowMs ? `in ${duration((retry - nowMs) / 1000)}` : "eligible; not yet confirmed"})`));
    if (quota.failure?.requestId) rows.push(s.fg("dim", `    Request: ${clean(quota.failure.requestId)}`));
    rows.push(s.fg("accent", `    → ${action}`));
    return rows;
}

function resetPhrase(window: QuotaReportWindow, used: number, nowMs: number): string {
    const reset = window.resetAt;
    if (typeof reset === "number" && finiteTime(reset * 1000)) {
        return reset * 1000 <= nowMs ? "reset passed · awaiting fresh check" : `resets in ${duration(reset - nowMs / 1000)} · ${clock(reset, nowMs)}`;
    }
    return used === 0 ? "idle" : "reset not reported";
}

function providerRows(quota: QuotaReportQuota, nowMs: number, width: number, s: Style, expanded: boolean, labelWidth: number): string[] {
    const credits = quota.resets !== undefined && quota.resets > 0
        ? s.fg("dim", " · ") + s.fg("accent", `⚡ ${number(quota.resets)} reset credit${quota.resets === 1 ? "" : "s"}`) : "";
    const rows = [s.bold(s.fg("accent", NAMES[quota.provider] ?? clean(quota.label).toUpperCase()))
        + (quota.plan ? s.fg("muted", ` · ${clean(quota.plan)}`) : "") + credits];
    if (expanded) rows.push(s.fg("dim", `  ${clean(quota.label)} · Source: ${clean(quota.source ?? "unknown")}`));
    if (quota.status && quota.status !== "ok") rows.push(s.fg(quota.status === "idle" ? "muted" : "warning", `  Provider status: ${clean(quota.status)}`));
    rows.push(...failureRows(quota, nowMs, s, expanded));
    for (const window of quota.windows) {
        const used = Math.max(0, window.usedPct);
        const stale = quotaWindowIsStale(quota, window, nowMs);
        const palette = usageRole(used);
        // Atelier's palette includes caution; native Pi ThemeColor does not.
        const role: ThemeColor = stale ? "dim" : palette === "caution" ? "warning" : palette;
        const observedAt = quotaWindowObservedAt(quota, window);
        const parts = [s.fg(role, `${number(used).padStart(3)}% used`)];
        if (expanded) parts.push(s.fg(stale ? "dim" : "muted", `${number(Math.max(0, 100 - used))}% left`));
        if (typeof window.used === "number" && typeof window.cap === "number") {
            parts.push(s.fg("muted", `${amount(window.used)} / ${amount(window.cap)}${window.unit ? ` ${clean(window.unit)}` : ""}`));
        }
        parts.push(s.fg(stale ? "dim" : "muted", resetPhrase(window, used, nowMs)));
        if (stale && !expanded) parts.push(s.fg("dim", finiteTime(observedAt) && observedAt <= nowMs ? `last seen ${age(observedAt, nowMs)}` : "observation time unknown"));
        const rest = parts.join(s.fg("dim", " · "));
        const label = clean(window.label);
        const head = `  ${label}${" ".repeat(Math.max(1, labelWidth + 1 - visibleWidth(label)))}`;
        const cells = Math.min(20, width - visibleWidth(head) - visibleWidth(rest) - 2);
        if (cells >= 6) {
            const filled = Math.round(cells * Math.min(1, used / 100));
            rows.push(`${head}${s.fg(role, "━".repeat(filled))}${s.fg("dim", "─".repeat(cells - filled))}  ${rest}`);
        } else rows.push(`${head}${rest}`);
        if (expanded) {
            const observed = finiteTime(observedAt) && observedAt <= nowMs ? `${new Date(observedAt).toISOString()} (${age(observedAt, nowMs)})` : "Observation time unknown";
            rows.push(s.fg("dim", `${" ".repeat(labelWidth + 3)}observed ${observed}${stale ? " · not live confirmation" : ""}${window.source ? ` · ${clean(window.source)}` : ""}`));
        }
    }
    const missing = (quota.provider === "commandcode" ? ["5h", "7d", "1mo"] : ["5h", "7d"]).filter(id => !quota.windows.some(window => window.id === id));
    if (missing.length) rows.push(s.fg("dim", `  not reported: ${missing.join(", ")}`));
    if (expanded && quota.resets !== undefined) {
        const kinds = describeResetGrants(quota.resetGrants);
        const expiries = (quota.resetGrants ?? []).map(grant => grant.expiresAt).filter((value): value is number => value !== undefined);
        const next = expiries.length ? ` · next expires ${date(Math.min(...expiries))}` : "";
        rows.push(s.fg(quota.resets > 0 ? "accent" : "muted", `  ⚡ Reset credits: ${number(quota.resets)}${kinds ? ` — ${kinds}` : ""}${next} · redeem manually`));
    }
    return rows;
}

function scheduleRows(schedules: readonly QuotaReportSchedule[], nowMs: number, s: Style, expanded: boolean): string[] {
    if (!schedules.length) return expanded ? ["", s.fg("dim", "No schedules saved. /schedule opens guided setup.")] : [];
    const rows = ["", s.bold(s.fg("accent", `SCHEDULES`)) + s.fg("dim", ` · ${schedules.length}`)];
    for (const schedule of [...schedules].sort((a, b) => a.at - b.at)) {
        const kind = schedule.automatic ? "auto-continue" : schedule.kind;
        const due = schedule.at * 1000 <= nowMs ? "due now" : `in ${duration(schedule.at - nowMs / 1000)} · ${clock(schedule.at, nowMs)}`;
        const target = `${clean(schedule.provider)}${schedule.window ? `:${clean(schedule.window)}` : ""}`;
        rows.push(`  ${s.fg("text", kind)} ${s.fg("muted", target)}${s.fg("dim", " · ")}${s.fg("muted", due)}`
            + (schedule.interval ? s.fg("dim", ` · every ${duration(schedule.interval)}`) : "")
            + (schedule.note && !expanded ? s.fg("dim", ` — ${clean(schedule.note)}`) : ""));
        if (!expanded) continue;
        if (schedule.note) rows.push(s.fg("muted", `    ${clean(schedule.note)}`));
        const effect = schedule.automatic || schedule.kind === "message" ? "normal agent turn; model cost and tools may apply"
            : schedule.kind === "refresh" || schedule.kind === "check" ? "fetch quota; no model turn" : "notification only; no model turn";
        rows.push(s.fg("dim", `    ${clean(schedule.id)} · delivery: ${effect}`));
    }
    return rows;
}

function reportRows(input: QuotaReportInput, width: number, s: Style, expanded: boolean): string[] {
    const nowMs = finiteTime(input.nowMs) ? input.nowMs : 0;
    const rows: string[] = [];
    if (input.reason) rows.push(...clean(input.reason).split("\n").map(line => s.fg("text", line)));
    const rank = ["commandcode", "claude", "chatgpt"];
    const quotas = [...input.quotas].sort((a, b) => rank.indexOf(a.provider) - rank.indexOf(b.provider));
    if (!quotas.length) rows.push(s.fg("warning", "No quota observations available. /quota refresh requests a check; provider cooldowns still apply."));
    // One label column for every provider, so the bars line up down the card.
    const labelWidth = Math.max(5, ...quotas.flatMap(quota => quota.windows.map(window => visibleWidth(clean(window.label)))));
    for (const quota of quotas) rows.push(...(rows.length ? [""] : []), ...providerRows(quota, nowMs, width, s, expanded, labelWidth));
    rows.push(...scheduleRows(input.schedules, nowMs, s, expanded));
    if (expanded) {
        rows.push("", s.fg("dim", `Times: ${ZONE} · snapshot ${new Date(nowMs).toISOString()} · bars show allowance used`),
            s.fg("accent", "→ /quota refresh") + s.fg("dim", " check now (cooldowns apply) · ") + s.fg("accent", "/schedule") + s.fg("dim", " reminders, checks, auto-continue"));
    }
    return rows;
}

/** Full plain-text fallback. It neither truncates fields nor starts a fetch/model turn. */
export function quotaReportText(input: QuotaReportInput): string {
    return [clean(input.title ?? "Quota report"), ...reportRows(input, 0, PLAIN, true)].join("\n");
}

/** The report is an immutable observation: rerendering does not advance its age or invent a refresh. */
export function quotaReportComponent(input: QuotaReportInput, theme: Theme, view: QuotaReportView = {}): Component {
    let cached: { width: number; lines: string[] } | undefined;
    const s: Style = { fg: (role, text) => theme.fg(role, text), bold: text => theme.bold?.(text) ?? text };
    const expanded = Boolean(view.expanded);
    return {
        invalidate() { cached = undefined; },
        render(width) {
            const safe = Math.max(1, Math.floor(Number.isFinite(width) ? width : 1));
            if (cached?.width === safe) return cached.lines;
            const nowMs = finiteTime(input.nowMs) ? input.nowMs : 0;
            const tone = input.tone && TONES.includes(input.tone) ? input.tone : "accent";
            const lines = renderCard({
                tone, glyph: tone === "success" ? "✓" : tone === "warning" ? "!" : tone === "error" ? "✕" : "◆",
                title: clean(input.title ?? "Quota"),
                meta: nowMs ? `quota · ${clock(nowMs / 1000, nowMs)}` : "quota",
                hint: expanded ? undefined : `${view.expandKey ?? "ctrl+o"} details`,
                body: reportRows(input, Math.max(1, safe - 4), s, expanded),
            }, safe, theme);
            cached = { width: safe, lines };
            return lines;
        },
    };
}

function snapshot(input: QuotaReportInput): QuotaReportInput & { version: 1 } {
    return {
        version: 1, nowMs: input.nowMs, title: input.title, reason: input.reason, tone: input.tone,
        quotas: input.quotas.map(quota => ({ provider: quota.provider, label: quota.label, status: quota.status, plan: quota.plan,
            fetchedAt: quota.fetchedAt, observedAt: quota.observedAt, source: quota.source, unavailable: quota.unavailable,
            nextRetryAt: quota.nextRetryAt, resets: quota.resets, failure: quota.failure ? { kind: quota.failure.kind, status: quota.failure.status, requestId: quota.failure.requestId, nextRetryAt: quota.failure.nextRetryAt } : undefined,
            windows: quota.windows.map(window => ({ id: window.id, label: window.label, usedPct: window.usedPct, resetAt: window.resetAt, used: window.used, cap: window.cap, unit: window.unit, observedAt: window.observedAt, source: window.source })) })),
        schedules: input.schedules.map(item => ({ id: item.id, provider: item.provider, kind: item.kind, at: item.at, note: item.note, window: item.window, interval: item.interval, automatic: item.automatic })),
    };
}
function readableEntry(value: unknown): value is QuotaReportInput & { version: 1 } {
    if (!value || typeof value !== "object") return false;
    const data = value as QuotaReportInput & { version: 1 };
    const text = (value: unknown): boolean => value === undefined || typeof value === "string";
    const numeric = (value: unknown): boolean => value === undefined || (typeof value === "number" && Number.isFinite(value));
    return data.version === 1 && Number.isFinite(data.nowMs) && text(data.title) && text(data.reason)
        && (data.tone === undefined || TONES.includes(data.tone))
        && Array.isArray(data.quotas) && Array.isArray(data.schedules)
        && data.quotas.every((q: QuotaReportQuota) => q && ["claude", "chatgpt", "commandcode"].includes(q.provider)
            && typeof q.label === "string" && Number.isFinite(q.fetchedAt) && text(q.source) && text(q.status) && text(q.plan)
            && text(q.unavailable) && numeric(q.observedAt) && numeric(q.nextRetryAt) && numeric(q.resets)
            && (!q.failure || (typeof q.failure === "object" && text(q.failure.kind) && text(q.failure.requestId) && numeric(q.failure.status) && numeric(q.failure.nextRetryAt)))
            && Array.isArray(q.windows) && q.windows.every((w: QuotaReportWindow) => w && typeof w.label === "string" && typeof w.id === "string"
                && Number.isFinite(w.usedPct) && numeric(w.used) && numeric(w.cap) && numeric(w.resetAt) && numeric(w.observedAt) && text(w.source) && text(w.unit)))
        && data.schedules.every((s: QuotaReportSchedule) => s && typeof s.id === "string" && typeof s.provider === "string" && typeof s.kind === "string"
            && Number.isFinite(s.at) && text(s.note) && text(s.window) && numeric(s.interval) && (s.automatic === undefined || typeof s.automatic === "boolean"));
}

/** Public TUI-only publisher; the caller supplies observations after its independently owned read. */
export function createQuotaReportPublisher(pi: QuotaReportHost, options: { log?: Log } = {}) {
    const log: Log = (level, event, fields) => { try { options.log?.(level, event, fields); } catch { /* Observation must not fail delivery. */ } };
    const rich = typeof pi.registerEntryRenderer === "function" && typeof pi.appendEntry === "function";
    if (rich) pi.registerEntryRenderer?.(TYPE, (entry: { data?: unknown }, options: unknown, theme: Theme) => quotaReportComponent(
        readableEntry(entry.data) ? entry.data : { quotas: [], schedules: [], nowMs: 0, reason: "Saved quota report is unavailable or from an unsupported version. Run /quota for a current report." },
        theme, { expanded: Boolean((options as { expanded?: boolean } | undefined)?.expanded), expandKey: expandKey(options) }));
    return (ctx: Context | undefined, input: QuotaReportInput): void => {
        if (!ctx) return;
        const data = snapshot(input);
        if (rich && ctx.hasUI !== false) {
            try { pi.appendEntry?.(TYPE, data); log("debug", "quota.report.published", { providers: data.quotas.length, schedules: data.schedules.length }); return; }
            catch { log("warn", "quota.report.fallback", { reason: "entry-write-failed" }); }
        }
        ctx.ui?.notify?.(quotaReportText(data), "info");
    };
}

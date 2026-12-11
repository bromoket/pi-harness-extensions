/**
 * Rendering for the quota rail and the schedule store.
 *
 * Everything is derived from live provider payloads (`providers.ts`). A percentage is always the
 * share of the allowance already **used**, never what is left: that is what the providers report and
 * what the progress bars encode.
 */
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, renameSync, openSync, closeSync, rmSync } from "node:fs";
import { quotaStatePath } from "./state.ts";
import { usageRole, type s_agentrouter_key, type s_history, type s_provider_id, type s_quota } from "./providers.ts";
import { visibleWidth } from "@earendil-works/pi-tui";
import { quotaWindowIsStale, quotaWindowObservedAt } from "./quota-report.ts";
import { QUOTA_DISPLAY_STALE_MS } from "./cadence.ts";
import { ZONE } from "./zone.ts";

export type s_panel_row = string | { text: string; role?: string; color?: string };
export type s_key_value = {
    label: string; value: string; labelRole?: string; valueRole?: string; progress?: number;
    /** Exact colors and meter options (bromoket/pi-atelier); upstream Atelier ignores them and uses the roles. */
    labelColor?: string; valueColor?: string; progressGradient?: string[];
    progressTrack?: "ghost"; progressShape?: "half"; progressMarker?: number; progressMarkerStyle?: "cap" | "lit";
    valueSegments?: Array<{ text: string; color?: string }>; heading?: boolean; ruleColor?: string;
    sparkline?: Array<number | null>;
};
export type s_panel = {
    id: string;
    title: string;
    rows: s_panel_row[];
    /** Public native Atelier responsive representation; rows remain the compatibility fallback. */
    keyValues?: s_key_value[];
};

/** Usage scale: (0,255,0) at 0 % through (255,255,0) to (255,0,0) at 100 % — a hue sweep, never muddy olive. */
export const USAGE_GRADIENT = ["#00ff00", "#ffff00", "#ff0000"];
const PROVIDER_COLOR: Record<s_provider_id, string> = { claude: "#d97757", chatgpt: "#10a37f", commandcode: "#a78bfa" };
const PROVIDER_NAME: Record<s_provider_id, string> = { claude: "Claude", chatgpt: "ChatGPT", commandcode: "Command Code" };
const LABEL_COLOR = "#c8ccd4", QUIET_COLOR = "#7f8590", DIM_COLOR = "#5c616b", RESET_COLOR = "#ffd75f", ALERT_COLOR = "#ff8700";
/** Brand colors darkened for heading rules. */
const RULE_COLOR: Record<s_provider_id, string> = { claude: "#6f4436", chatgpt: "#1c5747", commandcode: "#5b4c84" };

/**
 * Time markers (operator 2026-11-18: try a better design, then decide). The track is lit up to how much of
 * the window has elapsed; where usage already covers that point, a faint cap marks it. Set to false to drop.
 */
export const SHOW_TIME_MARKERS = true;
const WINDOW_SECONDS: Record<string, number> = { "5h": 5 * 3600, "7d": 7 * 86_400 };

/**
 * Fraction of the window already elapsed. Usage past it is burning quota faster than time passes.
 * Monthly windows end at the reset and start one calendar month earlier.
 */
export function windowElapsed(window: { id: string; resetAt?: number; idle?: boolean }, nowMs: number): number | undefined {
    if (window.resetAt === undefined || window.idle || window.resetAt * 1000 <= nowMs) return undefined;
    let seconds = WINDOW_SECONDS[window.id] ?? (window.id.startsWith("7d") ? WINDOW_SECONDS["7d"] : undefined);
    if (seconds === undefined && window.id === "1mo") {
        const end = new Date(window.resetAt * 1000), start = new Date(end);
        start.setUTCMonth(start.getUTCMonth() - 1);
        seconds = (end.getTime() - start.getTime()) / 1000;
    }
    if (!seconds) return undefined;
    return Math.min(1, Math.max(0, 1 - (window.resetAt - nowMs / 1000) / seconds));
}

/** Sidebar label: model-scoped weekly windows ("7d Fable") keep only the model; the countdown says weekly. */
function sidebarLabel(window: { id: string; label: string }): string {
    return window.id.startsWith("7d-model-") ? window.label.replace(/^7d\s+/, "") : window.label;
}

function timeMarker(window: { id: string; resetAt?: number; idle?: boolean }, nowMs: number): Partial<s_key_value> {
    const elapsed = SHOW_TIME_MARKERS ? windowElapsed(window, nowMs) : undefined;
    return elapsed === undefined ? {} : { progressMarker: elapsed, progressMarkerStyle: "lit" };
}

const GRANT_SHORT = { session: "5h", weekly: "7d", fable: "Fable", full: "full" } as const;
/** "1 full", "1 5h + 2 7d" — compact reset-credit kinds for one sidebar cell. */
function shortGrants(quota: s_quota): string {
    const counts = new Map<keyof typeof GRANT_SHORT, number>();
    for (const grant of quota.resetGrants ?? []) counts.set(grant.kind, (counts.get(grant.kind) ?? 0) + grant.count);
    if (!counts.size) return `${quota.resets ?? 0} left`;
    return (Object.keys(GRANT_SHORT) as Array<keyof typeof GRANT_SHORT>).filter(kind => counts.has(kind))
        .map(kind => `${counts.get(kind)} ${GRANT_SHORT[kind]}`).join(" + ");
}

/** The usage scale's color at `usedPct` (clamped to 0–100), as `#rrggbb`. */
export function usageColor(usedPct: number): string {
    const position = Math.min(1, Math.max(0, (Number.isFinite(usedPct) ? usedPct : 0) / 100)) * 2;
    const [from, to] = position <= 1 ? [[0, 255, 0], [255, 255, 0]] : [[255, 255, 0], [255, 0, 0]];
    const t = position <= 1 ? position : position - 1;
    return `#${[0, 1, 2].map(channel => Math.round(from[channel]! + (to[channel]! - from[channel]!) * t).toString(16).padStart(2, "0")).join("")}`;
}

/** "39m", "2h13m", "1d6h", "20d" — exact below two days; whole days beyond, so meter columns stay wide. */
function compactCountdown(resetAt: number, nowMs: number): string {
    const seconds = resetAt - nowMs / 1000;
    if (seconds >= 2 * 86_400) return `${Math.floor(seconds / 86_400)}d`;
    return countdown(resetAt, nowMs).replace(/\s/g, "");
}

export type s_schedule = {
    id: string;
    provider: s_provider_id | "any";
    window?: string;
    kind: "reset" | "check" | "custom" | "message" | "reminder" | "command";
    at: number;
    note?: string;
    interval?: number;
    /** Quota-reset binding: fires at the bound window reset (+offset). `repeat` follows every reset. */
    trigger?: {
        type: "quota-reset";
        provider: s_provider_id;
        window: "5h" | "7d" | "1mo";
        /** Seconds after the reset instant. */
        offsetSeconds: number;
        repeat: boolean;
        /** The reset instant this occurrence is bound to (Unix s); adopted from live data on first tick. */
        boundResetAt?: number;
    };
    sessionId?: string;
    model?: string;
    automatic?: boolean;
    claimedAt?: number;
};

const MAX_ROWS = 24;

/** "2h 14m", "3d 4h", "<1m" — compact enough for a sidebar column. */
export function countdown(targetEpochSeconds: number, nowMs: number): string {
    const seconds = Math.round(targetEpochSeconds - nowMs / 1000);
    if (!Number.isFinite(seconds)) return "?";
    if (seconds <= 0) return "now";
    if (seconds < 60) return "<1m";
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h ${minutes % 60}m`;
    return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

export function formatResetClock(targetEpochSeconds: number): string {
    return new Date(targetEpochSeconds * 1000).toLocaleTimeString("en-GB", {
        timeZone: ZONE,
        hour: "2-digit",
        minute: "2-digit",
    });
}

/** A provider whose first read of the session is still in flight. */
export const CHECKING = "checking…";

/** Missing telemetry is not a connectivity diagnosis. Keep prose in the full quota report. */
function unavailableLabel(quota: s_quota): string {
    if (quota.unavailable === CHECKING) return CHECKING;
    if (quota.failure?.kind === "invalid-payload") return "bad data";
    const http = quota.failure?.status ?? Number(quota.unavailable?.match(/HTTP\s*(\d{3})/i)?.[1]);
    if (Number.isInteger(http) && http >= 400 && http <= 599) return `!${http}`;
    switch (quota.failure?.kind) {
        case "auth": return "auth";
        case "throttled": return "throttled";
        case "network": return "network";
        default: return quota.source === "openai-plan" ? "unsupported" : "no data";
    }
}

function sourceLabel(source: string | undefined): string {
    if (source && ["native", "native-response", "claude-bridge", "claude-code:usage"].includes(source)) return "native";
    if (source === "openai-plan") return "plan API";
    if (source === "api" || source?.endsWith(":api")) return "API";
    return "unknown";
}

/**
 * One panel for every provider. A single panel keeps the whole rail visible: Atelier drops panels
 * when the column runs out of height, and per-provider panels were losing Command Code entirely.
 */
export function quotaPanel(quotas: s_quota[], nowMs: number, extras?: { agentrouter?: s_agentrouter_key[] }): s_panel {
    const rows: s_panel_row[] = [];
    const keyValues: NonNullable<s_panel["keyValues"]> = [];
    let printed = 0;
    const ordered = [...quotas].filter((quota): quota is s_quota => Boolean(quota && typeof quota.provider === "string"));
    // Command Code first, then Claude, then ChatGPT, whatever order the fetches completed in.
    ordered.sort((a, b) => {
        const rank = (id: string) => (id === "commandcode" ? 0 : id === "claude" ? 1 : id === "chatgpt" ? 2 : 3);
        return rank(a.provider) - rank(b.provider);
    });
    for (const quota of ordered) {
        printed += 1;
        // One divided header replaces a separator, status row and positive reset row.
        const name = ({ commandcode: "COMMAND CODE", claude: "CLAUDE", chatgpt: "CHATGPT" } as const)[quota.provider];
        const resets = quota.resets ?? 0;
        const observations = quota.windows.map(window => quotaWindowObservedAt(quota, window));
        const observedAt = observations.length && observations.every(value => value !== undefined)
            ? Math.min(...observations as number[]) : quota.windows.length ? undefined : quota.fetchedAt;
        const ageMinutes = observedAt === undefined ? NaN : Math.floor((nowMs - observedAt) / 60_000);
        // Without windows fetchedAt is only an attempted check, not an observation to age.
        const stale = quota.windows.some(window => quotaWindowIsStale(quota, window, nowMs));
        const unavailable = Boolean(quota.unavailable || quota.failure);
        const status = unavailable ? unavailableLabel(quota)
            : quota.status && quota.status !== "ok" ? (quota.status === "idle" ? "idle" : "!") : "";
        let header = `── ${name}`;
        const append = (...variants: string[]) => {
            const suffix = variants.find(text => text && visibleWidth(`${header} ${text}`) <= 22);
            if (suffix) header += ` ${suffix}`;
        };
        if (resets > 0) append(`⚡${resets} RESET`, `⚡${resets}`);
        if (status) append(status, "!");
        if (stale) append(Number.isFinite(ageMinutes) && ageMinutes >= 0 ? `${ageMinutes}m ago` : "age?", Number.isFinite(ageMinutes) && ageMinutes >= 0 ? `${ageMinutes}m` : "age?", "old");
        const headerRole = unavailable ? (status === "no data" || status === CHECKING ? "dim" : "warning") : resets > 0 ? "success" : stale || status === "!" ? "warning" : "accent";
        rows.push({ text: header, role: headerRole });
        // Header: the provider in its brand color, then what needs attention. Old data keeps its colors
        // everywhere and only says how old it is.
        const age = stale ? (Number.isFinite(ageMinutes) && ageMinutes >= 0 ? `${ageMinutes}m` : "age?") : "";
        // Age is neutral while the source is on schedule; orange once its next check is overdue.
        const overdue = stale && (quota.nextCheckAt !== undefined ? nowMs > quota.nextCheckAt + 120_000
            : observedAt === undefined || nowMs - observedAt > 3 * QUOTA_DISPLAY_STALE_MS);
        const statusText = status === "!" ? (quota.status?.startsWith("limit") ? "limit" : "!") : status;
        // Forecast: the earliest window predicted to hit 100 % before it resets.
        const exhausting = quota.windows.filter(window => window.fullAt !== undefined && window.fullAt > nowMs)
            .sort((a, b) => a.fullAt! - b.fullAt!)[0];
        const badges = [
            exhausting ? { text: `▲${sidebarLabel(exhausting)} ${compactCountdown(exhausting.fullAt! / 1000, nowMs)}`, color: ALERT_COLOR } : undefined,
            resets > 0 ? { text: `⚡${resets}`, color: RESET_COLOR } : undefined,
            statusText ? { text: statusText, color: statusText === "idle" || statusText === "no data" || statusText === CHECKING ? QUIET_COLOR : ALERT_COLOR } : undefined,
            quota.plan && !statusText ? { text: quota.plan, color: DIM_COLOR } : undefined,
            age ? { text: age, color: overdue ? ALERT_COLOR : QUIET_COLOR } : undefined,
        ].filter((badge): badge is { text: string; color: string } => Boolean(badge));
        keyValues.push({ label: PROVIDER_NAME[quota.provider] ?? quota.label, value: badges.map(badge => badge.text).join(" · "),
            labelRole: "accent", valueRole: headerRole, labelColor: PROVIDER_COLOR[quota.provider], valueColor: QUIET_COLOR,
            heading: true, ruleColor: RULE_COLOR[quota.provider],
            ...(badges.length ? { value: badges.map(badge => badge.text).join(" "), valueSegments: badges } : {}) });
        if (quota.windows.length === 0) {
            // Atelier owns width-dependent alignment. Short semantic cells fit its narrow rail;
            // fixed-width prose fragments become a ragged, right-aligned paragraph there.
            for (const id of quota.provider === "commandcode" ? ["5h", "7d", "1mo"] : ["5h", "7d"]) {
                rows.push({ text: `${id} not reported`, role: "dim" });
                keyValues.push({ label: id, value: "not reported", valueRole: "dim", labelColor: LABEL_COLOR, valueColor: QUIET_COLOR });
            }
            const retry = quota.nextRetryAt ?? quota.failure?.nextRetryAt;
            const meta = typeof retry === "number" && Number.isFinite(retry)
                ? { label: "Retry", value: retry > nowMs ? countdown(retry / 1000, nowMs).replace(/\s/g, "") : "eligible" }
                : { label: "Source", value: sourceLabel(quota.source) };
            rows.push({ text: `${meta.label}: ${meta.value}`, role: "muted" }, { text: "Details: /quota", role: "accent" });
            keyValues.push({ ...meta, labelRole: "dim", valueRole: "muted" }, { label: "Details", value: "/quota", labelRole: "dim", valueRole: "accent" });
            continue;
        }
        for (const window of quota.windows) {
            const used = Math.max(0, window.usedPct);
            // Round once, then subtract, so used + left always add up to 100.
            const roundedUsed = Math.round(used);
            const left = String(Math.max(0, 100 - roundedUsed));
            const filled = Math.max(0, Math.min(6, Math.round(Math.min(100, used) / (100 / 6))));
            const bar = "▰".repeat(filled) + "▱".repeat(6 - filled);
            const reset = window.resetAt === undefined
                ? (used === 0 ? "idle" : "no reset")
                : `${formatResetClock(window.resetAt)} ${window.resetAt * 1000 <= nowMs ? "passed" : countdown(window.resetAt, nowMs).replace(/\s/g, "")}`;
            // Old data keeps its colors; the header carries its age.
            const role = usageRole(used);
            rows.push({ text: ` ${window.label.padEnd(3)} ${bar} ${roundedUsed}% used`, role });
            rows.push({ text: `${reset} ${left}% left`, role: "muted" });
            // One row per window: label, gradient bar, used % in the bar's color, and the time to reset.
            const when = window.resetAt === undefined ? (used === 0 ? "idle" : "–")
                : window.resetAt * 1000 <= nowMs ? "due" : compactCountdown(window.resetAt, nowMs);
            keyValues.push({ label: sidebarLabel(window), value: `${roundedUsed}% ${when}`,
                progress: Math.min(1, used / 100), labelRole: "muted", valueRole: role,
                labelColor: LABEL_COLOR, valueColor: usageColor(used), progressGradient: USAGE_GRADIENT,
                progressTrack: "ghost", progressShape: "half", ...timeMarker(window, nowMs),
                valueSegments: [{ text: `${roundedUsed}%`, color: usageColor(used) },
                    { text: when, color: when === "due" ? ALERT_COLOR : when === "idle" || when === "–" ? DIM_COLOR : QUIET_COLOR }] });
        }
        if (resets > 0) {
            // Saved limit resets: what they refill and when the soonest expires (manual redemption only).
            const expiries = (quota.resetGrants ?? []).map(grant => grant.expiresAt).filter((value): value is number => value !== undefined && value * 1000 > nowMs);
            const soonest = expiries.length ? compactCountdown(Math.min(...expiries), nowMs) : undefined;
            const kinds = shortGrants(quota);
            keyValues.push({ label: "⚡ resets", value: soonest ? `${kinds} ${soonest}` : kinds, labelRole: "success", valueRole: "success",
                labelColor: RESET_COLOR, valueColor: RESET_COLOR,
                valueSegments: [{ text: kinds, color: RESET_COLOR }, ...(soonest ? [{ text: soonest, color: QUIET_COLOR }] : [])] });
        }
        for (const id of quota.provider === "commandcode" ? ["5h", "7d", "1mo"] : ["5h", "7d"]) {
            if (!quota.windows.some(w => w.id === id)) {
                rows.push({ text: ` ${id} not reported`, role: "dim" });
                keyValues.push({ label: id, value: "not reported", valueRole: "dim", labelColor: LABEL_COLOR, valueColor: QUIET_COLOR });
            }
        }
    }
    // Idle keys (no request in 24 h, nothing spent today, no failure to report) are noise: the section
    // appears only while AgentRouter is actually in use or broken (operator, 2026-12-04).
    // A known account balance is always worth showing, idle or not.
    const activeKeys = extras?.agentrouter?.filter(key => key.account !== undefined || key.accountFailure !== undefined
        || (key.last24h?.requests ?? 0) > 0 || (key.todayUsd ?? 0) > 0 || (key.failure && key.last24h === undefined)) ?? [];
    if (activeKeys.length) agentRouterSection(activeKeys, rows, keyValues);
    if (printed === 0) rows.push({ text: "no provider credentials", role: "warning" });
    return { id: "quota:all", title: "Quota", rows, ...(keyValues.length ? { keyValues } : {}) };
}

const AGENTROUTER_COLOR = "#5eb2ff", AGENTROUTER_RULE = "#2e4f70";
const usd = (value: number | undefined) => value === undefined ? "$–" : `$${value < 100 ? value.toFixed(2) : Math.round(value)}`;
const failShare = (window?: { requests: number; errors: number; timeouts: number }) =>
    window && window.requests ? (window.errors + window.timeouts) / window.requests : undefined;
/** Balance left: red under $10, amber under $50 (the old Telegram low-balance threshold), else calm. */
const balanceColor = (value: number) => value < 10 ? ALERT_COLOR : value < 50 ? RESET_COLOR : "#5f9a6a";
const failColor = (share: number) => share >= 0.2 ? ALERT_COLOR : share >= 0.05 ? RESET_COLOR : "#5f9a6a";

/**
 * AgentRouter (API-key spend, no plan windows): heading with today's total across keys and a ▲ chip when
 * the last hour's failures (errors + upstream timeouts) reach 25 %; one row per key: today's spend,
 * requests in 24 h and their failure share.
 */
function agentRouterSection(keys: s_agentrouter_key[], rows: s_panel_row[], keyValues: s_key_value[]): void {
    const today = keys.reduce((sum, key) => sum + (key.todayUsd ?? 0), 0);
    const worst = keys.map(key => ({ key, share: (key.lastHour?.requests ?? 0) >= 4 ? failShare(key.lastHour) : undefined }))
        .filter((entry): entry is { key: s_agentrouter_key; share: number } => entry.share !== undefined && entry.share >= 0.25)
        .sort((a, b) => b.share - a.share)[0];
    const balances = keys.map(key => key.account?.balanceUsd).filter((value): value is number => value !== undefined);
    const chips = [
        // Short enough for the heading at sidebar width: last-hour failure share, then the total balance
        // left when known (else today's spend).
        ...(worst ? [{ text: `▲${Math.round(worst.share * 100)}% fail`, color: ALERT_COLOR }] : []),
        balances.length ? { text: `${usd(balances.reduce((sum, value) => sum + value, 0))} left`, color: balanceColor(Math.min(...balances)) }
            : { text: usd(today), color: QUIET_COLOR },
    ];
    keyValues.push({ label: "AgentRouter", value: chips.map(chip => chip.text).join(" "), heading: true, labelRole: "accent", valueRole: worst ? "warning" : "muted",
        labelColor: AGENTROUTER_COLOR, ruleColor: AGENTROUTER_RULE, valueColor: QUIET_COLOR, valueSegments: chips });
    rows.push({ text: `── AgentRouter ${balances.length ? `${usd(balances.reduce((sum, value) => sum + value, 0))} left` : `${usd(today)} today`}${worst ? ` · ${Math.round(worst.share * 100)}% failing (1h)` : ""}`, role: worst ? "warning" : "accent" });
    for (const key of keys) {
        if (key.failure && key.last24h === undefined) {
            const text = key.failure.status ? `!${key.failure.status}` : key.failure.kind;
            keyValues.push({ label: key.name, value: text, labelRole: "muted", valueRole: "warning", labelColor: LABEL_COLOR, valueColor: ALERT_COLOR });
            rows.push({ text: ` ${key.name} ${text}`, role: "warning" });
            continue;
        }
        const share = failShare(key.last24h), used = (key.last24h?.requests ?? 0) > 0 || (key.todayUsd ?? 0) > 0;
        const balance = key.account ? [{ text: usd(key.account.balanceUsd), color: balanceColor(key.account.balanceUsd) }]
            : key.accountFailure ? [{ text: key.accountFailure.kind === "waf" ? "WAF" : "!bal", color: RESET_COLOR }] : [];
        // Idle key with a balance: just the balance. In use: balance, today's spend, requests, failures.
        const parts = [
            ...balance,
            ...(used || !balance.length ? [
                { text: usd(key.todayUsd), color: LABEL_COLOR },
                { text: `${key.last24h?.requests ?? 0} req`, color: QUIET_COLOR },
                { text: share === undefined ? "–" : `${Math.round(share * 100)}% fail`, color: share === undefined ? DIM_COLOR : failColor(share) },
            ] : []),
        ];
        keyValues.push({ label: key.name, value: parts.map(part => part.text).join(" "), labelRole: "muted", valueRole: share !== undefined && share >= 0.2 ? "warning" : "muted",
            labelColor: LABEL_COLOR, valueColor: QUIET_COLOR, valueSegments: parts });
        rows.push({ text: ` ${key.name} ${parts.map(part => part.text).join(" · ")}`, role: share !== undefined && share >= 0.2 ? "warning" : "muted" });
    }
}

/** "+4.2%/h", "+12%/h", "flat" — a burn rate for one sidebar cell. */
function rateText(rate: number | undefined): string {
    if (rate === undefined) return "–";
    if (rate < 0.05) return "flat";
    return `+${rate < 10 ? rate.toFixed(1) : Math.round(rate)}%/h`;
}

/**
 * The Trend panel: per provider window, a sparkline of usage over the window's own span (5 h, 7 d,
 * ~30 d) from the shared checker's history, the recent burn rate and, when it beats the reset, the
 * forecast time to 100 %. Undefined when the history has no windows yet.
 */
export function trendPanel(quotas: s_quota[], history: s_history, nowMs: number): s_panel {
    const rows: s_panel_row[] = [];
    const keyValues: s_key_value[] = [];
    for (const quota of quotas) {
        const windows = history[quota.provider];
        if (!windows) continue;
        const ids = [...quota.windows.map(window => window.id), ...Object.keys(windows)].filter((id, index, all) => all.indexOf(id) === index && windows[id]);
        if (!ids.length) continue;
        const name = PROVIDER_NAME[quota.provider] ?? quota.label;
        keyValues.push({ label: name, value: "", heading: true, labelRole: "accent", labelColor: PROVIDER_COLOR[quota.provider], ruleColor: RULE_COLOR[quota.provider] });
        rows.push({ text: `── ${name}`, role: "accent" });
        for (const id of ids) {
            const series = windows[id]!;
            const window = quota.windows.find(entry => entry.id === id) ?? { id, label: id === "1mo" ? "1mo" : id.replace(/^7d-model-/, "7d "), usedPct: 0 };
            const label = sidebarLabel(window as { id: string; label: string });
            const rate = rateText(window.ratePerHour);
            const full = window.fullAt !== undefined && window.fullAt > nowMs ? `▲${compactCountdown(window.fullAt / 1000, nowMs)}` : window.ratePerHour !== undefined && window.ratePerHour >= 0.05 ? "ok" : "–";
            keyValues.push({ label, value: `${rate} ${full}`, labelRole: "muted", valueRole: full.startsWith("▲") ? "warning" : "muted",
                labelColor: LABEL_COLOR, valueColor: QUIET_COLOR, progressGradient: USAGE_GRADIENT,
                sparkline: series.points.map(point => point === null ? null : Math.min(1, Math.max(0, point / 100))),
                valueSegments: [{ text: rate, color: rate === "flat" || rate === "–" ? DIM_COLOR : QUIET_COLOR },
                    { text: full, color: full.startsWith("▲") ? ALERT_COLOR : full === "ok" ? "#5f9a6a" : DIM_COLOR }] });
            const last = [...series.points].reverse().find(point => point !== null);
            rows.push({ text: ` ${label} ${last === undefined || last === null ? "collecting" : `${Math.round(last)}%`} ${rate} ${full}`, role: full.startsWith("▲") ? "warning" : "muted" });
        }
    }
    if (!keyValues.length) return { id: "quota:trend", title: "Trend", rows: [{ text: "collecting history…", role: "dim" }],
        keyValues: [{ label: "collecting", value: "history", labelRole: "dim", valueRole: "dim", labelColor: QUIET_COLOR, valueColor: DIM_COLOR }] };
    return { id: "quota:trend", title: "Trend", rows, keyValues };
}

/** Reset credits deserve their own line even when every window is healthy. */
export function resetBadge(quotas: Array<s_quota>): string | undefined {
    const total = quotas.reduce((sum, quota) => sum + (quota.resets ?? 0), 0);
    if (total <= 0) return undefined;
    return `⚡${total} reset${total === 1 ? "" : "s"}`;
}

const SCHEDULE_KIND: Record<s_schedule["kind"], string> = { reset: "reset", check: "check", custom: "custom", message: "message", reminder: "remind", command: "command" };

export function schedulesPanel(schedules: s_schedule[], nowMs: number): s_panel {
    const id = "quota:schedules";
    if (schedules.length === 0) {
        return { id, title: "Schedules", rows: [{ text: "none · /schedule for help", role: "dim" }],
            keyValues: [{ label: "none", value: "/schedule", labelRole: "dim", valueRole: "accent", labelColor: QUIET_COLOR, valueColor: "#b18cff" }] };
    }
    const ordered = [...schedules].sort((a, b) => a.at - b.at).slice(0, MAX_ROWS);
    const target = (entry: s_schedule) => entry.automatic ? "auto-continue"
        : entry.note ?? (entry.window ? `${PROVIDER_NAME[entry.provider as s_provider_id] ?? entry.provider} ${entry.window}` : entry.provider);
    const rows = ordered.map((entry) =>
        `${entry.id.slice(0, 8)} ${entry.interval ? "◆ " : ""}${target(entry)} ${entry.at * 1000 <= nowMs ? "due" : `in ${countdown(entry.at, nowMs)}`}`);
    const keyValues: s_key_value[] = ordered.map((entry) => {
        const due = entry.at * 1000 <= nowMs;
        const when = due ? "due" : compactCountdown(entry.at, nowMs);
        const brand = entry.provider === "any" ? "#b18cff" : PROVIDER_COLOR[entry.provider];
        // The kind leads (short, fits the label column); the target, clock and countdown follow.
        // Repeating schedules lead with ◆, one-shots with •; arrow glyphs are missing from common terminal fonts.
        const kind = `${entry.interval ? "◆" : "•"} ${entry.automatic ? "auto" : SCHEDULE_KIND[entry.kind] ?? entry.kind}`;
        const binding = entry.trigger ? `on ${PROVIDER_NAME[entry.trigger.provider] ?? entry.trigger.provider} ${entry.trigger.window}${entry.trigger.offsetSeconds ? ` +${entry.trigger.offsetSeconds}s` : ""} · ` : "";
        const subject = binding + (entry.automatic && entry.window ? `${PROVIDER_NAME[entry.provider as s_provider_id] ?? entry.provider} ${entry.window}` : target(entry));
        const clock = formatResetClock(entry.at);
        return { label: kind, value: `${subject} ${clock} ${when}`, labelRole: "accent", valueRole: due ? "warning" : "muted",
            labelColor: brand, valueColor: LABEL_COLOR,
            valueSegments: [{ text: subject, color: LABEL_COLOR }, { text: clock, color: DIM_COLOR }, { text: when, color: due ? ALERT_COLOR : QUIET_COLOR }] };
    });
    return { id, title: "Schedules", rows, keyValues };
}

export function schedulesPath(agentDir: string): string {
    return quotaStatePath(agentDir, "quota-schedules.json");
}

export function isSchedule(value: unknown): value is s_schedule {
    if (!value || typeof value !== "object") return false;
    const x = value as s_schedule;
    return typeof x.id === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(x.id)
        && ["commandcode", "claude", "chatgpt", "any"].includes(x.provider)
        && ["reset", "check", "custom", "message", "reminder", "command"].includes(x.kind)
        && Number.isFinite(x.at) && x.at > 0 && x.at <= 8.64e12
        && (x.interval === undefined || (Number.isSafeInteger(x.interval) && x.interval >= 60))
        && (x.window === undefined || ["5h", "7d", "1mo"].includes(x.window))
        && (x.note === undefined || (typeof x.note === "string" && x.note.length <= 4000 && !/[\x00-\x08\x0b-\x1f\x7f]/.test(x.note)))
        && (x.sessionId === undefined || typeof x.sessionId === "string")
        && (x.model === undefined || typeof x.model === "string")
        && (x.automatic === undefined || typeof x.automatic === "boolean")
        && (x.trigger === undefined || (typeof x.trigger === "object" && !Array.isArray(x.trigger)
            && x.trigger.type === "quota-reset"
            && ["commandcode", "claude", "chatgpt"].includes(x.trigger.provider as string)
            && ["5h", "7d", "1mo"].includes(x.trigger.window as string)
            && Number.isSafeInteger(x.trigger.offsetSeconds) && x.trigger.offsetSeconds >= 0 && x.trigger.offsetSeconds <= 86400
            && typeof x.trigger.repeat === "boolean"
            && (x.trigger.boundResetAt === undefined || (Number.isSafeInteger(x.trigger.boundResetAt)
                && x.trigger.boundResetAt > 0 && x.trigger.boundResetAt <= 8.64e12))));
}
/**
 * Session-privacy and ghost cleanup, applied on every session_start.
 *
 * Schedules are session-scoped: an entry with no session identity (legacy, or written by a foreign
 * process) must never surface or fire in another session, and a past-due entry whose owning session
 * is gone can never fire — it is a ghost. Retiring removes those from the live list while the
 * store's high-watermark keeps history, so a replayed transcript cannot resurrect anything. Future
 * foreign entries are left alone: they belong to a live session that will handle them itself.
 */
export function pruneForeignSchedules(input: { schedules: s_schedule[] }, session: string, nowSeconds: number): { keep: s_schedule[]; retire: s_schedule[] } {
    const keep: s_schedule[] = [];
    const retire: s_schedule[] = [];
    for (const entry of input.schedules) {
        if (entry.sessionId === undefined || entry.sessionId.length === 0) retire.push(entry);
        else if (entry.sessionId !== session && entry.at <= nowSeconds) retire.push(entry);
        else keep.push(entry);
    }
    return { keep, retire };
}

type s_schedule_store = { schedules: s_schedule[]; retired: Record<string, number> };
function readScheduleStore(path: string): s_schedule_store {
    const retired = Object.create(null) as Record<string, number>;
    try {
        const parsed = JSON.parse(readFileSync(path, "utf8"));
        for (const [id, at] of Object.entries(parsed.retired ?? {})) {
            if (/^[a-zA-Z0-9_-]{1,80}$/.test(id) && typeof at === "number" && Number.isFinite(at) && at > 0) retired[id] = at;
        }
        const seen = new Set<string>();
        const schedules = Array.isArray(parsed.schedules) ? parsed.schedules.filter((entry: unknown) => {
            if (!isSchedule(entry) || seen.has(entry.id) || entry.at <= (retired[entry.id] ?? 0)) return false;
            seen.add(entry.id); return true;
        }) : [];
        return { schedules, retired };
    } catch { return { schedules: [], retired }; }
}
export function loadSchedules(agentDir: string): s_schedule[] {
    try { return readScheduleStore(schedulesPath(agentDir)).schedules; } catch { return []; }
}
/** Full store read (schedules + retirement watermark) for diagnostics and cleanup paths. */
export function readScheduleStoreFull(agentDir: string) {
    return readScheduleStore(schedulesPath(agentDir));
}
export type s_schedule_mutation =
    | { action: "add"; schedules: s_schedule[]; owner?: string }
    | { action: "cancel"; id: string; owner?: string }
    | { action: "cancel-automatic"; owner: string; keepModel?: string }
    | { action: "prune"; entries: s_schedule[]; owner: string }
    | { action: "reschedule"; expected: s_schedule; at: number; owner?: string }
    | { action: "fire"; expected: s_schedule; now: number; owner?: string };
export type s_schedule_result = { ok: boolean; schedules: s_schedule[]; claimed?: s_schedule };
/** Mutate latest canonical state under one lock. Never replace an owner's rows with a cached snapshot. */
export function mutateSchedules(agentDir: string, mutation: s_schedule_mutation): s_schedule_result {
    let path = "", temp = "", lock = "";
    let fd: number | undefined;
    const failed = (): s_schedule_result => ({ ok: false, schedules: loadSchedules(agentDir) });
    try {
        path = schedulesPath(agentDir); temp = `${path}.${process.pid}.${randomUUID()}.tmp`; lock = `${path}.lock`;
        try { fd = openSync(lock, "wx", 0o600); } catch {
            const pid = Number(readFileSync(lock, "utf8"));
            if (!Number.isSafeInteger(pid) || pid <= 0) return failed();
            try { process.kill(pid, 0); return failed(); } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ESRCH") return failed();
            }
            rmSync(lock); fd = openSync(lock, "wx", 0o600);
        }
        writeFileSync(fd, String(process.pid));
        const store = readScheduleStore(path);
        const owned = (entry: s_schedule) => mutation.owner === undefined || !entry.sessionId || entry.sessionId === mutation.owner;
        const retire = (entry: s_schedule) => { store.retired[entry.id] = Math.max(store.retired[entry.id] ?? 0, entry.at); };
        let claimed: s_schedule | undefined;
        if (mutation.action === "add") {
            if (!mutation.schedules.every(entry => isSchedule(entry) && owned(entry))) return failed();
            for (const entry of mutation.schedules) {
                if (store.retired[entry.id] !== undefined || store.schedules.some(current => current.id === entry.id
                    || (entry.automatic && current.automatic && current.sessionId === entry.sessionId && current.model === entry.model))) continue;
                store.schedules.push(entry);
            }
        } else if (mutation.action === "cancel" || mutation.action === "cancel-automatic") {
            const removed = store.schedules.filter(entry => owned(entry) && (mutation.action === "cancel" ? entry.id === mutation.id
                : entry.automatic && (mutation.keepModel === undefined || entry.model !== mutation.keepModel)));
            if (mutation.action === "cancel" && !removed.length) return failed();
            for (const entry of removed) retire(entry);
            store.schedules = store.schedules.filter(entry => !removed.includes(entry));
        } else if (mutation.action === "prune") {
            // Best-effort ghost cleanup: retire exactly the listed foreign/dead entries.
            // Pruning explicitly targets other sessions, so the general owner filter does not apply.
            const doomed = new Map(mutation.entries.map(entry => [entry.id, entry]));
            const removed = store.schedules.filter(entry => doomed.has(entry.id));
            for (const entry of removed) retire(entry);
            store.schedules = store.schedules.filter(entry => !removed.includes(entry));
        } else {
            const entry = store.schedules.find(current => owned(current) && current.id === mutation.expected.id && current.at === mutation.expected.at);
            if (!entry || entry.at <= (store.retired[entry.id] ?? 0)) return failed();
            let next: s_schedule | undefined;
            if (mutation.action === "reschedule") next = { ...entry, at: mutation.at };
            else {
                if (!Number.isFinite(mutation.now) || mutation.now < entry.at) return failed();
                if (entry.interval) next = { ...entry, at: entry.at + (Math.floor((mutation.now - entry.at) / entry.interval) + 1) * entry.interval };
                claimed = entry;
            }
            if (next && (!isSchedule(next) || next.at <= entry.at)) return failed();
            retire(entry);
            store.schedules = store.schedules.filter(current => current.id !== entry.id);
            if (next) store.schedules.push(next);
        }
        // Retirement high-watermarks are durable even after a one-shot row is removed.
        writeFileSync(temp, `${JSON.stringify({ version: 3, ...store }, null, 2)}\n`, { mode: 0o600 });
        renameSync(temp, path); return { ok: true, schedules: store.schedules, claimed };
    } catch { return failed(); }
    finally { if (temp) rmSync(temp, { force: true }); if (fd !== undefined) { closeSync(fd); rmSync(lock, { force: true }); } }
}
/** Compatibility insertion/explicit claim helper; absence in a stale array is never a cancellation. */
export function saveSchedules(agentDir: string, schedules: s_schedule[], owner?: string, claim?: s_schedule): boolean {
    return mutateSchedules(agentDir, claim ? { action: "fire", expected: claim, now: claim.at, owner } : { action: "add", schedules, owner }).ok;
}
const SCHEDULE_ZONE = ZONE;
/** Nominal span of each window, for binding fallbacks and recurrence cadence. */
export const WINDOW_SPAN: Record<"5h" | "7d" | "1mo", number> = { "5h": 5 * 3600, "7d": 7 * 86400, "1mo": 30 * 86400 };

export function scheduleTime(text: string, nowMs: number): number | undefined {
    const relative = /^(\d+)([smhd])$/.exec(text);
    if (relative) {
        const at = nowMs / 1000 + Number(relative[1]) * ({ s: 1, m: 60, h: 3600, d: 86400 }[relative[2]!] ?? NaN);
        return Number.isFinite(at) && at > nowMs / 1000 && at <= 8.64e12 ? at : undefined;
    }
    // Wall clock in the schedule timezone: "00:30" is the next 00:30 (today, or tomorrow once passed).
    const wall = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(text);
    if (wall) {
        const hour = Number(wall[1]), minute = Number(wall[2]), second = Number(wall[3] ?? 0);
        if (hour > 23 || minute > 59 || second > 59) return undefined;
        const nowSec = nowMs / 1000;
        const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: SCHEDULE_ZONE, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(nowMs).map(part => [part.type, part.value]));
        const offset = Date.UTC(+parts.year!, +parts.month! - 1, +parts.day!) - Math.floor(nowSec) * 1000 + Number(parts.hour!) * 3600_000 + Number(parts.minute!) * 60_000 + Number(parts.second!) * 1000;
        let at = (Date.UTC(+parts.year!, +parts.month! - 1, +parts.day!, hour, minute, second) - offset) / 1000;
        if (at <= nowMs / 1000) at += 86400;
        return at <= 8.64e12 ? at : undefined;
    }
    const at = /T.*(?:Z|[+-]\d\d:\d\d)$/.test(text) ? Date.parse(text) / 1000 : NaN;
    return Number.isFinite(at) && at > nowMs / 1000 && at <= 8.64e12 ? at : undefined;
}

/**
 * Pure trigger decision. Binds the schedule to a reset instant (adopted from live data when unset),
 * fires once the bound time (+offset) has passed with knowledge that spans it, and otherwise reports
 * a wait time for re-arming.
 */
export function resolveTriggerSchedule(
    trigger: NonNullable<s_schedule["trigger"]>,
    latest: { resetAt: number | undefined; observedAt: number | undefined },
    nowMs: number,
): { decision: "fire"; adoptBound?: number } | { decision: "wait"; at: number; adoptBound?: number } {
    const now = nowMs / 1000;
    const adoptBound = trigger.boundResetAt === undefined && latest.resetAt !== undefined ? latest.resetAt : undefined;
    const bound = adoptBound ?? trigger.boundResetAt;
    if (bound === undefined || !Number.isFinite(bound) || bound <= 0) return { decision: "wait", at: now + 300, adoptBound };
    const fireAt = (bound + trigger.offsetSeconds) * 1000;
    if (nowMs < fireAt) return { decision: "wait", at: fireAt / 1000, adoptBound };
    // The latest reading must span the bound instant (within 5 min before it): otherwise we would fire
    // on knowledge that predates the reset by too long to trust. The poll loop refreshes the cache.
    if (latest.observedAt !== undefined && latest.observedAt < bound - 300) return { decision: "wait", at: now + 60, adoptBound };
    return { decision: "fire", adoptBound };
}
/** Offset token for `on` bindings: "+60s", "+10m", "+2h" (up to one day). */
function parseOffset(text: string | undefined, fallback: number): number | string {
    if (text === undefined) return fallback;
    const match = /^\+(\d+)([smhd])$/.exec(text);
    if (!match) return "offset must look like +60s, +10m or +2h";
    const seconds = Number(match[1]) * ({ s: 1, m: 60, h: 3600, d: 86400 }[match[2]!] ?? NaN);
    if (!Number.isSafeInteger(seconds) || seconds < 0 || seconds > 86400) return "offset must be 0s..1d";
    return seconds;
}

/** "on <provider> <window>[+offset]" — consumes the tokens after "on"; returns an error string or the trigger. */
function parseOnBinding(providerIn: string | undefined, parts: string[], defaultOffset: number, windowIn?: string): { trigger: NonNullable<s_schedule["trigger"]> } | { error: string } {
    const provider = providerIn as s_provider_id;
    if (!["commandcode", "claude", "chatgpt"].includes(provider)) return { error: "binding needs a concrete provider: commandcode, claude or chatgpt" };
    const window = (windowIn ?? parts.shift()) as "5h" | "7d" | "1mo";
    if (!["5h", "7d", "1mo"].includes(window)) return { error: "window must be 5h, 7d or 1mo" };
    let offset = defaultOffset;
    if (typeof parts[0] === "string" && parts[0].startsWith("+")) {
        const parsed = parseOffset(parts.shift(), defaultOffset);
        if (typeof parsed === "string") return { error: parsed };
        offset = parsed;
    }
    return { trigger: { type: "quota-reset" as const, provider, window, offsetSeconds: offset, repeat: false } };
}

export function parseScheduleArgs(args: string, nowMs: number): { action: "list" } | { action: "cancel"; id: string } | { action: "add"; schedule: s_schedule } | { error: string } {
    const parts = args.trim().split(/\s+/).filter(Boolean);
    const action = parts.shift() ?? "list";
    if (action === "list") return parts.length ? { error: "list takes no arguments" } : { action };
    if (action === "cancel") return parts.length === 1 ? { action, id: parts[0]! } : { error: "cancel needs one id" };
    let provider: s_schedule["provider"] = "any", window: string | undefined, interval: number | undefined;
    let trigger: s_schedule["trigger"] | undefined;
    let kind: s_schedule["kind"] = "reminder", note: string | undefined, when: string | undefined;
    if (action === "add") {
        provider = parts.shift() as s_schedule["provider"];
        if (!["commandcode", "claude", "chatgpt", "any"].includes(provider)) return { error: "unknown provider" };
        window = parts.shift();
        if (!["5h", "7d", "1mo"].includes(window ?? "")) return { error: "window must be 5h, 7d or 1mo" };
        when = parts.shift(); kind = "reset";
        if (when === "on") {
            const parsed = parseOnBinding(provider === "any" ? parts.shift() : provider, parts, 0, window);
            if ("error" in parsed) return parsed;
            trigger = { ...parsed.trigger };
            if (parts.length) return { error: "unexpected arguments after the binding" };
        } else if (parts.length) return { error: "add takes provider, window and time" };
    } else if (action === "refresh") {
        const target = parts.shift();
        provider = target === "all" ? "any" : target as s_schedule["provider"];
        if (!["commandcode", "claude", "chatgpt", "any"].includes(provider) || target === "any") return { error: "refresh needs commandcode, claude, chatgpt or all" };
        when = parts.shift(); kind = "check";
        if (when === "on") {
            const parsed = parseOnBinding(provider, parts, 60);
            if ("error" in parsed) return parsed;
            trigger = { ...parsed.trigger };
            if (parts.length) return { error: "unexpected arguments after the binding" };
        } else if (parts.length) return { error: "refresh takes provider and time; example: refresh claude 30m" };
    } else if (["message", "remind", "command"].includes(action)) {
        when = parts.shift();
        kind = action === "message" ? "message" : action === "command" ? "command" : "reminder";
        if (when === "on") {
            const parsed = parseOnBinding(parts.shift(), parts, 0);
            if ("error" in parsed) return parsed;
            trigger = { ...parsed.trigger };
        }
        note = parts.join(" ");
        if (!note) return { error: "schedule needs message text" };
    } else if (action === "every") {
        when = parts.shift();
        if (when === "on") {
            const parsed = parseOnBinding(parts.shift(), parts, 0);
            if ("error" in parsed) return parsed;
            trigger = { ...parsed.trigger, repeat: true };
            interval = WINDOW_SPAN[trigger!.window];
            const mode = parts.shift();
            if (mode !== "message" && mode !== "remind" && mode !== "refresh" && mode !== "command") return { error: "every on <provider> <window>[+offset] needs message, remind, command or refresh" };
            if (mode === "refresh") {
                const target = parts.shift(); provider = target === "all" ? "any" : target as s_schedule["provider"];
                if (!["commandcode", "claude", "chatgpt", "any"].includes(provider) || target === "any" || parts.length) return { error: "every on ... refresh needs one concrete provider" };
                kind = "check";
            } else kind = mode === "message" ? "message" : mode === "command" ? "command" : "reminder";
        } else {
            const target = when ? scheduleTime(when, nowMs) : undefined;
            interval = target === undefined ? undefined : target - nowMs / 1000;
            if (interval === undefined || interval < 60 || !/^[0-9]+[smhd]$/.test(when!)) return { error: "recurrence needs a relative interval of at least 1m" };
            const mode = parts.shift();
            if (mode !== "message" && mode !== "remind" && mode !== "command" && mode !== "refresh") return { error: "every <interval> message|remind|command <text> | every <interval> refresh <provider|all>" };
            if (mode === "refresh") {
                const target = parts.shift(); provider = target === "all" ? "any" : target as s_schedule["provider"];
                if (!["commandcode", "claude", "chatgpt", "any"].includes(provider) || target === "any" || parts.length) return { error: "every refresh needs commandcode, claude, chatgpt or all" };
                kind = "check";
            } else kind = mode === "message" ? "message" : mode === "command" ? "command" : "reminder";
        }
        if (kind !== "check") {
            note = parts.join(" ");
            if (!note) return { error: "schedule needs message text" };
        }
    } else return { error: "Usage: list | cancel <id> | add <provider> <5h|7d|1mo> <when> | message|remind|command <when> <text> | refresh <provider|all> <when> | every <interval>|on <provider> <window>[+offset] <kind>" };
    // Quota-reset bindings do not use the wall clock: the tick adopts the live reset instant when it
    // first sees one, so the estimate here only seeds the timer (one nominal window span out).
    if (trigger !== undefined && when === "on") {
        const estimate = nowMs / 1000 + WINDOW_SPAN[trigger.window];
        const schedule: s_schedule = { id: `s-${randomUUID()}`, provider: trigger.provider, window: trigger.window, kind, at: estimate, interval, note, trigger };
        return isSchedule(schedule) ? { action: "add", schedule } : { error: "invalid schedule or unsafe text" };
    }
    const at = when ? scheduleTime(when, nowMs) : undefined;
    if (at === undefined) return { error: "time must be future, finite: 90m, 2h, 00:30 or ISO timestamp with timezone" };
    const schedule: s_schedule = { id: `s-${randomUUID()}`, provider, window, kind, at, interval, note, ...(trigger ? { trigger } : {}) };
    return isSchedule(schedule) ? { action: "add", schedule } : { error: "invalid schedule or unsafe text" };
}

/**
 * Live subscription-quota providers.
 *
 * Every number here comes from the provider's own endpoint using the OAuth credentials Pi already
 * holds. Nothing is guessed: a provider with no usable credential, a failed request or an unknown
 * payload reports `unavailable` and the UI says so instead of showing a stale percentage.
 *
 * Endpoints verified 2026-11-02:
 *   CommandCode  GET https://api.commandcode.ai/alpha/billing/credits         (Bearer access, User-Agent: cli)
 *                GET https://api.commandcode.ai/alpha/usage/summary          (billing-period credits used)
 *   Claude       GET https://api.anthropic.com/api/oauth/usage               (Bearer, anthropic-beta: oauth-2025-04-20)
 *   ChatGPT      GET https://chatgpt.com/backend-api/wham/usage              (Bearer, chatgpt-account-id, OpenAI-Beta)
 */
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { quotaStatePath } from "./state.ts";

export type s_provider_id = "commandcode" | "claude" | "chatgpt";

/** One metered window. `usedPct` is a percentage of the cap, never a fraction. */
export type s_window = {
    id: string;
    label: string;
    usedPct: number;
    resetAt?: number;
    /** Last actual observation of THIS window, in Unix milliseconds. */
    observedAt?: number;
    source?: string;
    /** An idle or elapsed API forecast is display data, not reset-scheduling authority. */
    resetEligible?: boolean;
    idle?: boolean;
    /** Absolute amounts, when the provider reports them, for a tooltip-style row. */
    used?: number;
    cap?: number;
    unit?: string;
    /** Quota checker forecast: recent burn rate (points/hour) and, if before the reset, when it hits 100 % (ms). */
    ratePerHour?: number;
    fullAt?: number;
};

/** Quota checker `/v1/accounts`: AgentRouter per-key spend, volume and failures (from billing + request log). */
export type s_agentrouter_key = {
    name: string; tokenName?: string; userId?: number; group?: string; totalUsd?: number; todayUsd?: number; lastRequestAt?: number;
    last24h?: { requests: number; usd: number; errors: number; timeouts: number; firstTokenMs?: number; models?: Array<{ model: string; requests: number; usd: number }> };
    lastHour?: { requests: number; usd: number; errors: number; timeouts: number; firstTokenMs?: number };
    failure?: { kind: string; status?: number; message: string };
    /** Account balance (checker reads /api/user/self with the account's access token). */
    account?: { balanceUsd: number; usedUsd: number; requests?: number; group?: string; at: number };
    accountFailure?: { kind: string; status?: number; message: string };
};
export type s_accounts = { agentrouter: s_agentrouter_key[] };
/** Quota checker `/v1/telemetry`: per Pi provider id, shared over every harness. */
export type s_health = Record<string, { requests: number; errors: number; errorRate: number; byKind: Record<string, number>; inputTokens: number;
    outputTokens: number; cacheReadTokens: number; costUsd: number; avgDurationMs?: number; recent: { requests: number; errors: number };
    models: Array<{ model: string; requests: number; errors: number; costUsd: number }> }>;

/** Quota checker `/v1/history`: per provider, per window, bucketed usage over the window's own span. */
export type s_history = Partial<Record<s_provider_id, Record<string, { span: number; points: Array<number | null> }>>>;

export type s_quota = {
    provider: s_provider_id;
    label: string;
    windows: s_window[];
    /** Purchased/reset tokens the provider still lets us spend ("Limit resets"). */
    resets?: number;
    /** Provider-reported account state, e.g. `allowed`, `limit reached (weekly)`, `idle`. */
    status?: string;
    plan?: string;
    fetchedAt: number;
    unavailable?: string;
    source?: string;
    observedAt?: number;
    attemptedAt?: number;
    nextRetryAt?: number;
    retryAfterMs?: number;
    fromCache?: boolean;
    failure?: { kind: "auth" | "throttled" | "network" | "invalid-payload" | "unavailable"; status?: number; requestId?: string; nextRetryAt?: number };
    /** When the shared quota checker plans its next healthy read (Unix ms); lets clients flag overdue data. */
    nextCheckAt?: number;
    /** What the reset credits refill, when the source reports it (quota checker: Claude `cedar_ember`). */
    resetGrants?: Array<{ kind: "session" | "weekly" | "fable" | "full"; count: number; expiresAt?: number; usableNow?: boolean; paused?: boolean }>;
};

export type s_credentials = { accessToken?: string; accountId?: string; source: string; expiresAt?: number; quotaApi?: "openai-plan" };

export type s_fetch = typeof fetch;

const TIMEOUT_MS = 12_000;

type JsonResponse = { status: number; body: unknown; retryAfter?: string; requestId?: string };
async function getJson(url: string, headers: Record<string, string>, fetchImpl: s_fetch): Promise<JsonResponse> {
    const response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
    let body: unknown;
    try {
        body = await response.json();
    } catch {
        body = undefined;
    }
    const requestId = response.headers.get("request-id") ?? response.headers.get("x-request-id");
    return { status: response.status, body, retryAfter: response.headers.get("retry-after") ?? undefined,
        requestId: requestId && /^[a-zA-Z0-9_-]{1,160}$/.test(requestId) ? requestId : undefined };
}

export function retryAfterMilliseconds(value: string | undefined, nowMs: number): number | undefined {
    if (value === undefined) return undefined;
    if (/^\d+(?:\.\d+)?$/.test(value.trim())) {
        const milliseconds = Number(value) * 1000;
        return Number.isSafeInteger(milliseconds) ? milliseconds : undefined;
    }
    const date = Date.parse(value);
    return Number.isFinite(date) ? Math.max(0, date - nowMs) : undefined;
}

function failed(provider: s_provider_id, label: string, response: JsonResponse, at: number): s_quota {
    const kind = response.status === 401 || response.status === 403 ? "auth"
        : response.status === 429 ? "throttled" : response.status === 200 ? "invalid-payload" : "unavailable";
    return { provider, label, windows: [], fetchedAt: at, attemptedAt: at,
        unavailable: response.status === 200 ? "invalid provider payload" : `HTTP ${response.status}`,
        failure: { kind, status: response.status, ...(response.requestId ? { requestId: response.requestId } : {}) },
        retryAfterMs: retryAfterMilliseconds(response.retryAfter, at) };
}

function observed(quota: s_quota): s_quota {
    return { ...quota, source: "api", observedAt: quota.fetchedAt, attemptedAt: quota.fetchedAt,
        windows: quota.windows.map(window => ({ ...window, observedAt: quota.fetchedAt, source: "api" })) };
}

function num(value: unknown): number | undefined {
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function pct(used: number | undefined, cap: number | undefined): number | undefined {
    if (used === undefined || cap === undefined || cap <= 0) return undefined;
    return Math.max(0, Math.min(1000, (used / cap) * 100));
}

function epochSeconds(value: unknown): number | undefined {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return value >= 1e12 ? Math.round(value / 1000) : value;
    if (typeof value === "string" && value.length > 0) {
        const parsed = Date.parse(value);
        return Number.isFinite(parsed) ? Math.round(parsed / 1000) : undefined;
    }
    return undefined;
}

/**
 * Credential discovery.
 *
 * Pi stores one entry per provider in `<agentDir>/auth.json`. Legacy ChatGPT quota uses a Codex
 * subscription credential. The newer OpenAI plan OAuth token targets api.openai.com/v1 and must not
 * be repurposed for ChatGPT backend endpoints. Native auth owners retain token refresh authority.
 * Claude Code keeps its own credential file; CommandCode lives in the same auth store.
 */
export const CHATGPT_PROVIDER_ORDER = ["openai-codex", "openai", "chatgpt", "codex"] as const;

/** Routing guard only, not token verification or permission to decrypt opaque auth metadata. */
function isOpenAIPlanToken(token: string): boolean {
    try {
        const part = token.split(".")[1];
        if (!part) return false;
        const payload = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
        return payload?.aud === "https://api.openai.com/v1"
            || (typeof payload?.scope === "string" && payload.scope.split(/\s+/).includes("chatgpt.tokens.use.direct"));
    } catch { return false; }
}

export function readCredentials(agentDir: string, home = homedir(), env: NodeJS.ProcessEnv = process.env): Record<s_provider_id, s_credentials> {
    const out: Record<s_provider_id, s_credentials> = {
        commandcode: { source: "none" },
        claude: { source: "none" },
        chatgpt: { source: "none" },
    };
    let auth: Record<string, { access?: unknown; key?: unknown; scopes?: unknown }> = {};
    try {
        auth = JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8")) as typeof auth;
    } catch { /* no credentials is a normal state */ }

    const cc = env.COMMAND_CODE_API_KEY ?? env.COMMANDCODE_API_KEY ?? auth.commandcode?.access ?? auth.commandcode?.key;
    if (typeof cc === "string" && cc.length > 0) out.commandcode = { accessToken: cc, source: "commandcode" };
    else try {
        const native = JSON.parse(readFileSync(join(home, ".commandcode/auth.json"), "utf8"));
        const key = native.apiKey ?? native.commandcode?.access ?? native.commandcode?.key ?? (typeof native.commandcode === "string" ? native.commandcode : undefined);
        if (typeof key === "string" && key) out.commandcode = { accessToken: key, source: "commandcode-cli" };
    } catch { /* no native key */ }

    let unusable: s_credentials | undefined;
    for (const provider of CHATGPT_PROVIDER_ORDER) {
        const token = auth[provider]?.access;
        if (typeof token !== "string" || token.length === 0) continue;
        const scopes = auth[provider]?.scopes;
        if (isOpenAIPlanToken(token) || (Array.isArray(scopes) && scopes.includes("chatgpt.tokens.use.direct"))) {
            out.chatgpt = { source: provider, accessToken: token, quotaApi: "openai-plan" };
            break; // Never revive another CLI/account or a stale manual account id for this grant.
        }
        const accountId = chatgptAccountId(token);
        const credential = { accessToken: token, ...(accountId ? { accountId } : {}), source: provider };
        if (!accountId) { unusable ??= credential; continue; }
        out.chatgpt = credential; break;
    }
    if (!out.chatgpt.accessToken) try {
        const native = JSON.parse(readFileSync(join(env.CODEX_HOME ?? join(home, ".codex"), "auth.json"), "utf8"));
        const token = native.tokens?.access_token;
        const accountId = native.tokens?.account_id ?? (typeof token === "string" ? chatgptAccountId(token) : undefined);
        if (typeof token === "string" && typeof accountId === "string") out.chatgpt = { accessToken: token, accountId, source: "codex-cli" };
    } catch { /* no native Codex OAuth store */ }
    if (!out.chatgpt.accessToken && unusable) out.chatgpt = unusable;

    try {
        const claude = JSON.parse(readFileSync(join(env.CLAUDE_CONFIG_DIR ?? join(home, ".claude"), ".credentials.json"), "utf8")) as {
            claudeAiOauth?: { accessToken?: unknown; expiresAt?: unknown };
        };
        const token = claude.claudeAiOauth?.accessToken;
        const expiresAt = num(claude.claudeAiOauth?.expiresAt);
        if (typeof token === "string" && token.length > 0) out.claude = { accessToken: token, source: "claude-code", ...(expiresAt !== undefined ? { expiresAt } : {}) };
    } catch { /* Claude Code may not be installed */ }
    return out;
}

export type s_identity_store = { chatgpt?: { accountId?: string } };

function identityPath(agentDir: string): string {
    return quotaStatePath(agentDir, "quota-identities.json");
}

/** Non-secret account identifiers. A session token is never written here. */
export function readIdentity(agentDir: string): s_identity_store {
    try {
        const parsed = JSON.parse(readFileSync(identityPath(agentDir), "utf8")) as s_identity_store;
        return typeof parsed === "object" && parsed !== null ? parsed : {};
    } catch {
        return {};
    }
}

export function writeIdentity(agentDir: string, identity: s_identity_store): void {
    try {
        writeFileSync(identityPath(agentDir), `${JSON.stringify(identity, null, 2)}\n`, { mode: 0o600 });
    } catch { /* advisory */ }
}

/** The Codex backend requires the ChatGPT account id claim; API-key style OAuth tokens do not carry it. */
export function chatgptAccountId(accessToken: string): string | undefined {
    const parts = accessToken.split(".");
    if (parts.length !== 3) return undefined;
    try {
        const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
        const claim = payload["https://api.openai.com/auth"] as { chatgpt_account_id?: unknown } | undefined;
        return typeof claim?.chatgpt_account_id === "string" ? claim.chatgpt_account_id : undefined;
    } catch {
        return undefined;
    }
}

export async function fetchCommandCode(accessToken: string, fetchImpl: s_fetch = fetch, now = Date.now): Promise<s_quota> {
    const headers = { Authorization: `Bearer ${accessToken}`, Accept: "application/json", "User-Agent": "cli" };
    const credits = await getJson("https://api.commandcode.ai/alpha/billing/credits", headers, fetchImpl);
    if (credits.status !== 200 || typeof credits.body !== "object" || credits.body === null) {
        return failed("commandcode", "Command Code", credits, now());
    }
    const body = credits.body as Record<string, unknown>;
    const limits = (body.windowLimits ?? {}) as Record<string, unknown>;
    const windows: s_window[] = [];
    for (const [key, id, label] of [["fiveHour", "5h", "5h"], ["weekly", "7d", "7d"]] as const) {
        const entry = limits[key] as Record<string, unknown> | undefined;
        const used = num(entry?.used);
        const cap = num(entry?.cap);
        const usedPct = pct(used, cap);
        if (usedPct === undefined) continue;
        windows.push({ id, label, usedPct, resetAt: epochSeconds(entry?.resetAt), used, cap, unit: "credits" });
    }
    // Monthly allowance: remaining monthly credits plus what the billing period already consumed.
    const remainingMonthly = num((body.credits as Record<string, unknown> | undefined)?.monthlyCredits);
    let spentMonthly: number | undefined;
    try {
        const summary = await getJson("https://api.commandcode.ai/alpha/usage/summary", headers, fetchImpl);
        if (summary.status === 429 || summary.status === 401 || summary.status === 403) return failed("commandcode", "Command Code", summary, now());
        if (summary.status === 200 && typeof summary.body === "object" && summary.body !== null) {
            spentMonthly = num((summary.body as Record<string, unknown>).totalMonthlyCredits);
        }
    } catch { /* the monthly window is optional */ }
    const monthlyCap = remainingMonthly !== undefined && spentMonthly !== undefined ? remainingMonthly + spentMonthly : undefined;
    const monthlyPct = pct(spentMonthly, monthlyCap);
    if (monthlyPct !== undefined) {
        // The billing period end is the monthly reset instant.
        let monthlyReset: number | undefined;
        try {
            const subscription = await getJson("https://api.commandcode.ai/alpha/billing/subscriptions", headers, fetchImpl);
            if (subscription.status === 429 || subscription.status === 401 || subscription.status === 403) return failed("commandcode", "Command Code", subscription, now());
            if (subscription.status === 200 && typeof subscription.body === "object" && subscription.body !== null) {
                const data = (subscription.body as Record<string, unknown>).data as Record<string, unknown> | undefined;
                monthlyReset = epochSeconds(data?.currentPeriodEnd);
            }
        } catch { /* the reset instant is optional */ }
        windows.push({ id: "1mo", label: "1mo", usedPct: monthlyPct, resetAt: monthlyReset, used: spentMonthly, cap: monthlyCap, unit: "credits" });
    }
    const exceededWindow = (["fiveHour", "weekly"] as const).find((key) => (limits[key] as Record<string, unknown> | undefined)?.exceeded === true);
    const status = exceededWindow ? `limit reached (${exceededWindow === "fiveHour" ? "5h" : "7d"})` : "ok";
    if (!windows.length) return failed("commandcode", "Command Code", credits, now());
    return observed({ provider: "commandcode", label: "Command Code", windows, fetchedAt: now(), status });
}

export async function fetchClaude(accessToken: string, fetchImpl: s_fetch = fetch, now = Date.now): Promise<s_quota> {
    // Identity of Claude Code's own CLI: this endpoint is gated for its client, not for Pi.
    const headers = {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
        "Content-Type": "application/json",
        "anthropic-beta": "oauth-2025-04-20",
        "User-Agent": "claude-cli/2.0.14 (external, cli)",
        "x-app": "cli",
    };
    const usage = await getJson("https://api.anthropic.com/api/oauth/usage", headers, fetchImpl);
    if (usage.status !== 200 || typeof usage.body !== "object" || usage.body === null) {
        return failed("claude", "Claude", usage, now());
    }
    const body = usage.body as Record<string, unknown>;
    const windows: s_window[] = [];
    for (const [key, id, label] of [["five_hour", "5h", "5h"], ["seven_day", "7d", "7d"]] as const) {
        const entry = body[key] as Record<string, unknown> | undefined;
        const usedPct = num(entry?.utilization);
        if (usedPct === undefined) continue;
        // An unused window has `resets_at: null` until it starts counting; that is `idle`, not an error.
        windows.push({ id, label, usedPct, resetAt: epochSeconds(entry?.resets_at) });
    }
    const limits = Array.isArray(body.limits) ? body.limits as Array<Record<string, unknown>> : [];
    const severityOrder = ["normal", "warning", "critical"];
    const worst = limits.reduce((acc, entry) => {
        const severity = typeof entry.severity === "string" ? entry.severity : "normal";
        return Math.max(acc, severityOrder.indexOf(severity));
    }, 0);
    const status = worst >= 2 ? "limit reached" : worst === 1 ? "warning" : windows.every(w => w.usedPct === 0) ? "idle" : "ok";
    if (!windows.length) return failed("claude", "Claude", usage, now());
    return observed({ provider: "claude", label: "Claude", windows, fetchedAt: now(), status });
}

export async function fetchChatGpt(credentials: s_credentials, fetchImpl: s_fetch = fetch, now = Date.now): Promise<s_quota> {
    if (credentials.quotaApi === "openai-plan" || (credentials.accessToken && isOpenAIPlanToken(credentials.accessToken))) {
        return { provider: "chatgpt", label: "ChatGPT (OpenAI plan)", windows: [], fetchedAt: now(), source: "openai-plan",
            unavailable: "Detailed quota counters are not exposed by the documented OpenAI plan API; manage usage at https://chatgpt.com/settings/usage. No legacy backend request was sent.",
            failure: { kind: "unavailable" } };
    }
    if (credentials.accessToken === undefined) {
        return { provider: "chatgpt", label: "ChatGPT", windows: [], fetchedAt: now(), unavailable: "no OpenAI credentials" };
    }
    if (credentials.accountId === undefined) {
        return {
            provider: "chatgpt",
            label: "ChatGPT",
            windows: [],
            fetchedAt: now(),
            unavailable: `no compatible legacy ChatGPT quota credential (${credentials.source}); authenticate through the native provider login. New OpenAI plan OAuth does not expose these backend counters; manage usage at https://chatgpt.com/settings/usage`,
        };
    }
    // Identity of Codex CLI; the wham endpoints enforce client rules, not token type alone.
    const headers = {
        Authorization: `Bearer ${credentials.accessToken}`,
        Accept: "application/json",
        "chatgpt-account-id": credentials.accountId,
        "OpenAI-Beta": "responses=experimental",
        originator: "codex_cli_rs",
        "User-Agent": "codex_cli_rs/0.52.0 (Linux x86_64) pi-quota-guard",
        "x-openai-codex-window-type": "cli",
    };
    const usage = await getJson("https://chatgpt.com/backend-api/wham/usage", headers, fetchImpl);
    if (usage.status !== 200 || typeof usage.body !== "object" || usage.body === null) {
        return failed("chatgpt", "ChatGPT", usage, now());
    }
    const body = usage.body as Record<string, unknown>;
    // Live shape (captured 2026-11-02): rate_limit.{primary,secondary}_window
    // {used_percent, reset_at, limit_window_seconds}; older clients used
    // rate_limits.{primary,secondary}.{percent, resets_at}. Accept both.
    const rateLimit = (body.rate_limit ?? {}) as Record<string, unknown>;
    const rateLimits = (body.rate_limits ?? {}) as Record<string, unknown>;
    const windows: s_window[] = [];
    const push = (entry: unknown, id: string) => {
        if (typeof entry !== "object" || entry === null) return;
        const record = entry as Record<string, unknown>;
        const usedPct = num(record.used_percent) ?? num(record.percent) ?? num(record.utilization);
        if (usedPct === undefined) return;
        const reportedReset = epochSeconds(record.reset_at ?? record.resets_at);
        const idle = usedPct === 0;
        windows.push({ id, label: id, usedPct, resetAt: idle ? undefined : reportedReset, idle,
            resetEligible: !idle && reportedReset !== undefined && reportedReset * 1000 > now() });
    };
    push(rateLimit.primary_window ?? rateLimits.primary, "5h");
    push(rateLimit.secondary_window ?? rateLimits.secondary, "7d");
    const resetCredits = body.rate_limit_reset_credits as Record<string, unknown> | number | undefined;
    const resets = typeof resetCredits === "number" ? resetCredits : num((resetCredits as Record<string, unknown> | undefined)?.available_count);
    const plan = typeof body.plan_type === "string" ? body.plan_type : undefined;
    const limitReached = rateLimit.limit_reached === true || rateLimit.allowed === false;
    const reachedType = typeof body.rate_limit_reached_type === "string" ? body.rate_limit_reached_type : undefined;
    const status = limitReached ? `limit reached${reachedType ? ` (${reachedType})` : ""}` : "ok";
    if (!windows.length) return failed("chatgpt", "ChatGPT", usage, now());
    return observed({
        provider: "chatgpt",
        label: `ChatGPT (${credentials.source})`,
        windows,
        fetchedAt: now(),
        ...(plan ? { plan } : {}),
        ...(resets === undefined ? {} : { resets }),
        status,
    });
}

/** Fetch every provider that has credentials; a failure never hides a provider that worked. */
export async function fetchAll(
    credentials: Record<s_provider_id, s_credentials>,
    fetchImpl: s_fetch = fetch,
    now = Date.now,
): Promise<Record<s_provider_id, s_quota>> {
    const [commandcode, claude, chatgpt] = await Promise.all([
        credentials.commandcode.accessToken
            ? fetchCommandCode(credentials.commandcode.accessToken, fetchImpl, now).catch((error: unknown) => unavailable("commandcode", error, now))
            : Promise.resolve(unavailable("commandcode", undefined, now)),
        credentials.claude.accessToken
            ? fetchClaude(credentials.claude.accessToken, fetchImpl, now).catch((error: unknown) => unavailable("claude", error, now))
            : Promise.resolve(unavailable("claude", undefined, now)),
        fetchChatGpt(credentials.chatgpt, fetchImpl, now).catch((error: unknown) => unavailable("chatgpt", error, now)),
    ]);
    return { commandcode, claude, chatgpt };
}

function unavailable(provider: s_provider_id, error: unknown, now: typeof Date.now): s_quota {
    const label = provider === "commandcode" ? "Command Code" : provider === "claude" ? "Claude" : "ChatGPT";
    const reason = error instanceof Error ? error.message : error === undefined ? "no credentials" : String(error);
    return { provider, label, windows: [], fetchedAt: now(), unavailable: reason };
}

const GRANT_NAMES = { session: "session (5h)", weekly: "weekly (7d)", fable: "Fable", full: "full" } as const;

/** "1 session (5h), 2 weekly (7d), 1 Fable" — what the reset credits refill, when the source says. */
export function describeResetGrants(grants: s_quota["resetGrants"]): string | undefined {
    if (!grants?.length) return undefined;
    const counts = new Map<keyof typeof GRANT_NAMES, number>();
    for (const grant of grants) counts.set(grant.kind, (counts.get(grant.kind) ?? 0) + grant.count);
    return (Object.keys(GRANT_NAMES) as Array<keyof typeof GRANT_NAMES>).filter(kind => counts.has(kind))
        .map(kind => `${counts.get(kind)} ${GRANT_NAMES[kind]}`).join(", ");
}

/** Semantic role for a used percentage: Atelier exposes named roles, not arbitrary RGB. */
export function usageRole(usedPct: number): "success" | "caution" | "warning" | "error" {
    if (usedPct >= 90) return "error";
    if (usedPct >= 75) return "warning";
    if (usedPct >= 50) return "caution";
    return "success";
}

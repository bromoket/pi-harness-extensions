import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import type { s_quota, s_window } from "./providers.ts";

type RecordValue = Record<string, unknown>;
type NativeQuery = AsyncIterable<unknown> & { close(): void };
type NativeSdk = { version: string; query?: (params: { prompt: string; options: RecordValue }) => NativeQuery };
export type NativeUsageOptions = {
    agentDir: string; env?: NodeJS.ProcessEnv; now?: () => number;
    loadSdk?: () => Promise<NativeSdk>; timeoutMs?: number;
};
const record = (value: unknown): RecordValue | undefined => value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : undefined;
const SOURCE = "claude-code:usage";
// Validate the query capability and zero-model structured report, not an exact SDK release number.
function missing(at: number, reason: string): s_quota {
    return { provider: "claude", label: "Claude", source: SOURCE, windows: [], fetchedAt: at, attemptedAt: at,
        unavailable: `Claude native usage unavailable: ${reason}`, failure: { kind: "unavailable" } };
}
function parseReport(value: unknown, at: number): s_quota {
    const body = record(value), session = record(body?.session), usage = record(session?.model_usage);
    if (session?.total_cost_usd !== 0 || !usage || Object.keys(usage).length) return missing(at, "not a zero-model-usage report");
    const limits = record(body?.rate_limits)?.limits;
    if (!Array.isArray(limits) || !limits.length || limits.length > 32) return missing(at, "the native report returned no current quota rows");
    const windows: s_window[] = [];
    for (const row of limits) {
        const r = record(row);
        let id: string | undefined = r?.kind === "session" ? "5h" : r?.kind === "weekly_all" ? "7d" : undefined;
        let label = id;
        if (r?.kind === "weekly_scoped") {
            const scope = record(r.scope), model = record(scope?.model), surface = record(scope?.surface);
            const name = model?.display_name ?? surface?.display_name;
            if (typeof name !== "string" || !name.trim() || name.length > 80 || /[\x00-\x1f\x7f]/.test(name)) {
                return missing(at, "the native report has an ambiguous scoped meter");
            }
            const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
            if (!slug) return missing(at, "the native report has an invalid scope label");
            id = `7d-${model ? "model" : "surface"}-${slug}`;
            label = `7d ${name.trim()}`;
        }
        // Known scopes are retained and conservatively gate continuation for every model.
        // Unknown meter kinds still fail closed: no aggregate-only availability assumption.
        if (!id) return missing(at, "the native report includes unknown meters; aggregate availability is not sufficient");
        const pct = r?.percent, reset = r?.resets_at;
        if (typeof pct !== "number" || !Number.isFinite(pct) || pct < 0 || pct > 100 || windows.some(w => w.id === id)) return missing(at, "invalid or ambiguous native quota rows");
        const resetAt = typeof reset === "string" ? Date.parse(reset) / 1000 : undefined;
        if (reset !== null && (typeof resetAt !== "number" || !Number.isFinite(resetAt) || resetAt <= 0)) return missing(at, "invalid native reset timestamp");
        windows.push({ id, label: label ?? id, usedPct: pct, resetAt: pct === 0 ? undefined : resetAt, idle: pct === 0,
            observedAt: at, source: SOURCE, resetEligible: pct > 0 && resetAt !== undefined && resetAt * 1000 > at });
    }
    // SDK usage_report.limits is documented as current server rows only, never header/cached fallback.
    return { provider: "claude", label: "Claude", source: SOURCE, windows, fetchedAt: at, observedAt: at, attemptedAt: at,
        status: windows.some(w => w.usedPct >= 100) ? "limit reached" : "ok" };
}

/** Shared by transport, cache and observation ingress: an override is not CLI subscription scope. */
export function nativeClaudeUsageEligible(env: NodeJS.ProcessEnv): boolean {
    return !["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_BASE_URL"].some(key => Boolean(env[key]))
        && !["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"].some(key => /^(1|true|yes|on)$/i.test(env[key] ?? ""));
}

/** Native local /usage command, never inference or a custom OAuth HTTP client. */
export async function readClaudeNativeUsage(options: NativeUsageOptions): Promise<s_quota> {
    const now = options.now ?? Date.now, env = options.env ?? process.env;
    if (!nativeClaudeUsageEligible(env)) {
        return missing(now(), "explicit authentication/provider override; native subscription scope was not assumed");
    }
    let directory: string | undefined, query: NativeQuery | undefined, timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    try {
        const sdk = await (options.loadSdk ?? (async () => {
            const root = join(options.agentDir, "npm/node_modules/@anthropic-ai/claude-agent-sdk");
            const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
            const module = await import(pathToFileURL(join(root, "sdk.mjs")).href);
            return { version: manifest.version, query: module.query } as NativeSdk;
        }))();
        if (typeof sdk.query !== "function") return missing(now(), "SDK query capability unavailable");
        directory = await mkdtemp(join(tmpdir(), "pi-native-quota-"));
        query = sdk.query({ prompt: "/usage", options: {
            cwd: directory, abortController: controller, settingSources: [], persistSession: false, tools: [], skills: [], plugins: [], mcpServers: {}, strictMcpConfig: true,
            // The broad traffic switch suppresses native usage reads. Preserve privacy through the
            // narrower switches, only for this isolated command. Never mutate the caller environment.
            env: { ...env, ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN: env.ANTHROPIC_AUTH_TOKEN,
                CLAUDE_CODE_OAUTH_TOKEN: env.CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_BASE_URL: env.ANTHROPIC_BASE_URL,
                CLAUDE_CONFIG_DIR: env.CLAUDE_CONFIG_DIR,
                CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1",
                DISABLE_AUTOUPDATER: "1", DISABLE_BUG_COMMAND: "1", CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1" },
            hooks: { UserPromptSubmit: [{ hooks: [async () => ({ decision: "block", reason: "Quota inspection cannot submit to a model" })] }] },
            canUseTool: async () => ({ behavior: "deny", message: "Quota inspection permits no tools" }),
        } });
        const work = (async () => {
            let report: unknown, count = 0, successful = false;
            for await (const message of query!) {
                const m = record(message);
                if (m?.type === "assistant" && m.usage_report !== undefined) { report = m.usage_report; count++; }
                if (m?.type === "result") successful = m.subtype === "success" && m.total_cost_usd === 0;
            }
            return successful && count === 1 ? parseReport(report, now()) : missing(now(), "no successful structured local /usage report");
        })();
        const deadline = new Promise<s_quota>(resolve => { timer = setTimeout(() => {
            controller.abort(); resolve(missing(now(), "native command timed out"));
        }, options.timeoutMs ?? 20000); });
        return await Promise.race([work, deadline]);
    } catch { return missing(now(), "SDK unavailable or native command failed; no private HTTP/inference fallback was attempted"); }
    finally {
        if (timer) clearTimeout(timer);
        try { query?.close(); } catch { /* native process teardown remains best effort */ }
        controller.abort();
        if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
    }
}

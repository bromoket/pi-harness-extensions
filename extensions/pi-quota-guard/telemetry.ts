// Reports one compact event per assistant response, from any provider, to the shared quota checker
// (POST /v1/telemetry), so every harness sees shared error rates, token use, cost and latency.
// Fire-and-forget: batched, bounded, deduplicated; a slow or unreachable checker never affects Pi.
import { hostname } from "node:os";

export type ErrorKind = "rate-limit" | "server" | "network" | "auth" | "quota" | "safety" | "other";
export interface TelemetryEvent {
    provider: string; model: string; at: number; outcome: "ok" | "error" | "aborted"; errorKind?: ErrorKind; status?: number;
    inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; costUsd?: number; durationMs?: number; client?: string;
}

/** Coarse class of a provider error message, for aggregation only (the full text stays in the session). */
export function classifyError(message: string): ErrorKind {
    if (/safety|content[_ -]?(?:policy|blocked)|policy[_ -]denied/i.test(message)) return "safety";
    if (/quota|insufficient|budget|billing|credit|usage[ _-]?limit|(?<![a-z0-9])402(?![a-z0-9])|额度|余额/i.test(message)) return "quota";
    if (/rate.?limit|too many requests|(?<![a-z0-9])429(?![a-z0-9])|负载已饱和|繁忙/i.test(message)) return "rate-limit";
    if (/unauthori[sz]ed|forbidden|invalid.?(?:api.?)?key|(?<![a-z0-9])40[13](?![a-z0-9])|无权|令牌/i.test(message)) return "auth";
    if (/fetch failed|network|econn|etimedout|socket|terminated|connection|timed? ?out|超时/i.test(message)) return "network";
    if (/(?<![a-z0-9])5\d\d(?![a-z0-9])|overloaded|unavailable|server.?error|internal.?error|bad_response|upstream|不可用/i.test(message)) return "server";
    return "other";
}

const ID = /^[\w.:@/-]{1,80}$/;
const nonNegative = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

/** The event for an assistant message, or undefined for anything that is not a finished assistant response. */
export function telemetryEvent(message: any, nowMs: number, client = hostname()): TelemetryEvent | undefined {
    if (message?.role !== "assistant" || typeof message.provider !== "string" || typeof message.model !== "string") return undefined;
    if (!ID.test(message.provider) || !ID.test(message.model)) return undefined;
    const outcome = message.stopReason === "error" ? "error" : message.stopReason === "aborted" ? "aborted" : "ok";
    const usage = message.usage ?? {};
    const started = nonNegative(message.timestamp);
    const event: TelemetryEvent = { provider: message.provider, model: message.model, at: nowMs, outcome, client: client.slice(0, 64) };
    if (outcome === "error") event.errorKind = classifyError(String(message.harnessOriginalErrorMessage ?? message.errorMessage ?? ""));
    const input = nonNegative(usage.input), output = nonNegative(usage.output), cacheRead = nonNegative(usage.cacheRead), cost = nonNegative(usage.cost?.total);
    if (input !== undefined) event.inputTokens = input;
    if (output !== undefined) event.outputTokens = output;
    if (cacheRead !== undefined) event.cacheReadTokens = cacheRead;
    if (cost !== undefined) event.costUsd = Math.round(cost * 1e6) / 1e6;
    if (started !== undefined && started <= nowMs && nowMs - started < 3_600_000) event.durationMs = nowMs - started;
    return event;
}

export interface TelemetryReporterOptions {
    send: (events: TelemetryEvent[]) => Promise<void>;
    now?: () => number;
    setTimer?: (callback: () => void, ms: number) => unknown;
    clearTimer?: (handle: any) => void;
    flushMs?: number;
    maxQueue?: number;
    client?: string;
}

export function createTelemetryReporter(options: TelemetryReporterOptions) {
    const now = options.now ?? Date.now;
    const setTimer = options.setTimer ?? ((callback: () => void, ms: number) => { const handle = setTimeout(callback, ms); handle.unref?.(); return handle; });
    const clearTimer = options.clearTimer ?? ((handle: any) => clearTimeout(handle));
    const flushMs = options.flushMs ?? 15_000, maxQueue = options.maxQueue ?? 200;
    let queue: TelemetryEvent[] = [], timer: unknown, sending = false, disposed = false;
    const seen = new Set<string>();
    async function flush(): Promise<void> {
        timer = undefined;
        if (sending || !queue.length) return;
        const batch = queue.slice(0, 100);
        sending = true;
        try { await options.send(batch); queue = queue.slice(batch.length); }
        catch { /* the checker is down: keep the queue (bounded) and retry on the next flush */ }
        finally { sending = false; if (queue.length && !disposed) schedule(); }
    }
    function schedule(): void { if (timer === undefined) timer = setTimer(() => void flush(), flushMs); }
    return {
        /** Records a finished assistant message once (repeated lifecycle passes are ignored). */
        record(message: unknown): void {
            if (disposed) return;
            const event = telemetryEvent(message, now(), options.client);
            if (!event) return;
            const key = `${event.provider}|${event.model}|${(message as { timestamp?: unknown }).timestamp}|${event.outcome}`;
            if (seen.has(key)) return;
            seen.add(key);
            if (seen.size > 500) seen.delete(seen.values().next().value!);
            queue.push(event);
            if (queue.length > maxQueue) queue = queue.slice(-maxQueue);
            schedule();
        },
        flush,
        dispose(): void {
            disposed = true;
            if (timer !== undefined) clearTimer(timer);
            timer = undefined;
            void flush();
        },
        pending: () => queue.length,
    };
}

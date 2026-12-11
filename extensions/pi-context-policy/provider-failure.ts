/** One denial vocabulary for diagnostics, AgentRouter fallback and the terminal-retry policy. */
export const PROVIDER_SAFETY_BLOCK_PATTERN = /blocked by (?:our |the )?safety systems|potentially unintended activity|safety[_ -]block|content[_ -]policy[_ -]violation|content[_ -]blocked|policy[_ -]denied|safety[_ -]violation/i;

/** Terminal provider policy decisions, not capacity errors. Never use fallback to bypass them. */
export function isProviderSafetyBlock(message: string): boolean {
    return PROVIDER_SAFETY_BLOCK_PATTERN.test(message);
}

export const SAFETY_BLOCK_NOTICE = "Provider safety block: the provider refused this request under its policy. "
    + "This is terminal, so Pi will not retry it automatically; change the request or the model to continue.";

/**
 * Transient upstream failures that Pi's native turn retry does not recognise: relay/gateway `bad_response`
 * envelopes and the Chinese messages of one-api/new-api style hubs such as AgentRouter. Each entry carries
 * an English translation for the visible message.
 */
const TRANSIENT_UPSTREAM_TRANSLATIONS: ReadonlyArray<readonly [RegExp, string]> = [
    [/上游服务暂时不可用|服务暂时不可用|unavailable service/i, "upstream service temporarily unavailable"],
    [/上游负载已饱和|负载已饱和/, "upstream load is saturated"],
    [/系统繁忙|服务器繁忙|服务繁忙/, "system busy"],
    [/上游请求超时|请求超时/, "upstream request timed out"],
    [/上游(?:连接|网络)?(?:错误|异常|失败)|网络错误/, "upstream network error"],
    [/请稍后再试|请稍后重试/, "please retry later"],
    [/\bbad_response\b(?!_status_code)/i, "bad response from the upstream relay"],
];

/** Anything that names a permanent condition stays terminal, whatever transient wording accompanies it. */
const PERMANENT_FAILURE_PATTERN = /(?<![a-z0-9])(?:400|401|402|403|404|413|422)(?![a-z0-9])|quota|budget|exhausted|insufficient|billing|unauthori[sz]ed|forbidden|invalid.?(?:api.?)?key|invalid.?request|permission|余额|额度|配额|无权|未授权|令牌/i;

/** True when the text is a transient upstream failure that is safe to retry. */
export function isTransientUpstreamFailure(text: string): boolean {
    return !isProviderSafetyBlock(text) && !PERMANENT_FAILURE_PATTERN.test(text)
        && TRANSIENT_UPSTREAM_TRANSLATIONS.some(([pattern]) => pattern.test(text));
}

interface AssistantFailure {
    role?: unknown;
    stopReason?: unknown;
    errorMessage?: unknown;
    harnessOriginalErrorMessage?: unknown;
}

/**
 * Pi's session retry classifies an assistant error by its text, and denials often arrive wrapped in
 * retryable wording (`HTTP 503`, `rate limit`). Replace the shown text with one that matches only the
 * denial vocabulary, keeping the provider's diagnostic verbatim on the persisted message.
 */
export function terminalSafetyBlock<T extends AssistantFailure>(message: T): (T & { harnessOriginalErrorMessage: string }) | undefined {
    if (message?.role !== "assistant" || message.stopReason !== "error") return undefined;
    if (typeof message.errorMessage !== "string" || message.harnessOriginalErrorMessage !== undefined) return undefined;
    const matched = PROVIDER_SAFETY_BLOCK_PATTERN.exec(message.errorMessage)?.[0];
    if (!matched) return undefined;
    const phrase = matched.toLowerCase().replace(/[^a-z _-]/g, "").slice(0, 60);
    return {
        ...message,
        errorMessage: `${SAFETY_BLOCK_NOTICE}\nMatched: ${phrase}. The provider's original diagnostic is kept with this message in the session file.`,
        harnessOriginalErrorMessage: message.errorMessage,
    };
}

/**
 * Rewrite an unrecognised transient upstream failure so Pi's native session retry restarts the turn
 * (it matches "service temporarily unavailable"), with an English translation. The provider text stays
 * visible after "Original:" and verbatim on the persisted message.
 */
export function transientUpstreamFailure<T extends AssistantFailure>(message: T): (T & { errorMessage: string; harnessOriginalErrorMessage: string }) | undefined {
    if (message?.role !== "assistant" || message.stopReason !== "error") return undefined;
    if (typeof message.errorMessage !== "string" || message.harnessOriginalErrorMessage !== undefined) return undefined;
    const original = message.errorMessage;
    if (!isTransientUpstreamFailure(original)) return undefined;
    const english = [...new Set(TRANSIENT_UPSTREAM_TRANSLATIONS.filter(([pattern]) => pattern.test(original)).map(([, text]) => text))].join("; ");
    return {
        ...message,
        errorMessage: `Transient upstream failure: ${english}. Service temporarily unavailable; Pi retries automatically.\nOriginal: ${original}`,
        harnessOriginalErrorMessage: original,
    };
}

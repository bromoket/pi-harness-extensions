import { expect, test } from "bun:test";
import { isProviderSafetyBlock } from "./provider-failure.ts";

test("AgentRouter content-blocked is terminal, including wrapped HTTP errors", () => {
    for (const message of [
        'AgentRouter API error (400): {"code":"content-blocked","message":"content-blocked (request id: fixture123)"}',
        "HTTP 503 upstream request failed: content-blocked",
        "HTTP 429: content_blocked",
    ]) expect(isProviderSafetyBlock(message)).toBe(true);
    for (const message of ["HTTP 401 unauthorized client", "HTTP 429 rate limit", "content length exceeded"])
        expect(isProviderSafetyBlock(message)).toBe(false);
});

import { isRetryableAssistantError } from "@earendil-works/pi-ai/compat";
import { transientUpstreamFailure } from "./provider-failure.ts";

const failed = (errorMessage: string) => ({ role: "assistant", provider: "agentrouter", stopReason: "error", errorMessage }) as any;
const REAL = "bad_response: 上游服务暂时不可用，unavailable service [hub-request-id=20261117212050843-1-6afcc532-0121ff-0906013089e4]";

test("AgentRouter bad_response 'upstream temporarily unavailable' becomes retryable, translated and preserved", () => {
    expect(isRetryableAssistantError(failed(REAL))).toBe(false); // the reported bug: Pi stopped instead of retrying
    const fixed = transientUpstreamFailure(failed(REAL))!;
    expect(fixed).toBeDefined();
    expect(isRetryableAssistantError(fixed)).toBe(true);
    expect(fixed.errorMessage).toContain("upstream service temporarily unavailable");
    expect(fixed.errorMessage).toContain(REAL);
    expect(fixed.harnessOriginalErrorMessage).toBe(REAL);
    expect(transientUpstreamFailure(fixed)).toBeUndefined(); // idempotent
});

test("other Chinese gateway transient messages are translated and retryable", () => {
    for (const [text, english] of [
        ["当前分组上游负载已饱和，请稍后再试", "upstream load is saturated"],
        ["系统繁忙，请稍后再试", "system busy"],
        ["上游请求超时", "upstream request timed out"],
    ]) {
        const fixed = transientUpstreamFailure(failed(text))!;
        expect(fixed.errorMessage).toContain(english);
        expect(isRetryableAssistantError(fixed)).toBe(true);
    }
});

test("permanent failures are never turned retryable", () => {
    for (const text of [
        'agentrouter API error (402): {"message":"Budget pool quota has been exhausted.","type":"bad_response_status_code","code":"bad_response_status_code"}',
        "bad_response: quota exceeded for this key",
        "bad_response: 401 unauthorized",
        "bad_response: invalid api key",
        "bad_response: content-blocked",
        "bad_response: 上游服务暂时不可用 (403 forbidden)",
        "something unrelated failed",
    ]) expect(transientUpstreamFailure(failed(text))).toBeUndefined();
    expect(transientUpstreamFailure({ ...failed(REAL), stopReason: "stop" })).toBeUndefined();
});

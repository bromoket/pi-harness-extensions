import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetchChatGpt, fetchClaude, fetchCommandCode, readCredentials } from "./providers.ts";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
const now = Date.parse("2026-11-03T06:00:00Z");
const response = (body: unknown, status = 200, headers = {}): typeof fetch => (async () => new Response(JSON.stringify(body), { status, headers })) as unknown as typeof fetch;

test("Claude errors preserve classification, attempt time, request id and Retry-After without raw secrets", async () => {
    const result = await fetchClaude("secret-token", response({ error: { type: "rate_limit_error", message: "Bearer private-token" } }, 429,
        { "retry-after": "120", "request-id": "req_safe" }), () => now);
    expect(result).toMatchObject({ unavailable: "HTTP 429", failure: { kind: "throttled", status: 429, requestId: "req_safe" }, retryAfterMs: 120000, attemptedAt: now });
    expect(JSON.stringify(result)).not.toContain("private-token");
});
test.each(["0", new Date(now + 240000).toUTCString()])("Retry-After %s remains meaningful", async value => {
    const result = await fetchClaude("t", response({}, 429, { "retry-after": value }), () => now);
    expect(result).toHaveProperty("retryAfterMs", value === "0" ? 0 : 240000);
});
test("invalid/empty successful Claude payload is unavailable, not idle success", async () => {
    expect(await fetchClaude("t", response({}), () => now)).toHaveProperty("failure.kind", "invalid-payload");
    const bad = (async () => new Response("not-json")) as unknown as typeof fetch;
    expect(await fetchClaude("t", bad, () => now)).toHaveProperty("failure.kind", "invalid-payload");
});
test("ChatGPT zero-use moving deadlines are idle and old active deadlines are not eligible forecasts", async () => {
    const quota = await fetchChatGpt({ source: "test", accountId: "a", accessToken: "t" }, response({ rate_limit: {
        primary_window: { used_percent: 0, reset_at: now / 1000 + 18000 }, secondary_window: { used_percent: 10, reset_at: now / 1000 - 1 },
    } }), () => now);
    expect(quota.windows[0]).toMatchObject({ usedPct: 0, resetEligible: false, idle: true, observedAt: now });
    expect(quota.windows[0]?.resetAt).toBeUndefined();
    expect(quota.windows[1]).toMatchObject({ usedPct: 10, resetEligible: false });
    const active = await fetchChatGpt({ source: "test", accountId: "a", accessToken: "t" }, response({ rate_limit: {
        primary_window: { used_percent: 0.01, reset_at: now / 1000 + 18000 },
    } }), () => now);
    expect(active.windows[0]).toHaveProperty("resetEligible", true);
});
test("optional CommandCode monthly endpoint throttling still establishes provider cooldown", async () => {
    const f = (async (url: unknown) => String(url).endsWith("/credits")
        ? new Response(JSON.stringify({ windowLimits: { fiveHour: { used: 1, cap: 14 } }, credits: { monthlyCredits: 20 } }))
        : new Response("{}", { status: 429, headers: { "retry-after": "900" } })) as unknown as typeof fetch;
    const q = await fetchCommandCode("t", f, () => now);
    expect(q.failure?.kind).toBe("throttled"); expect(q.retryAfterMs).toBe(900000);
});

test("credential metadata exposes expiry without changing native store", async () => {
    const home = await mkdtemp(join(tmpdir(), "quota-metadata-")); roots.push(home);
    await mkdir(join(home, ".claude"));
    const contents = JSON.stringify({ claudeAiOauth: { accessToken: "synthetic", expiresAt: now + 5000, scopes: ["user:profile"] } });
    await writeFile(join(home, ".claude/.credentials.json"), contents);
    expect(readCredentials(home, home, {}).claude).toMatchObject({ source: "claude-code", expiresAt: now + 5000 });
});

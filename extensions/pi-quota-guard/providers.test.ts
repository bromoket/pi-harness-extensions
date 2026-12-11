import { describe, expect, test } from "bun:test";
import { chatgptAccountId, fetchChatGpt, fetchClaude, fetchCommandCode, usageRole } from "./providers.ts";

const NOW = Date.parse("2026-11-02T12:00:00Z");
const json = (body: unknown, status = 200): typeof fetch =>
    (async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;

describe("command code quota", () => {
    test("reads used/cap for the 5h and 7d windows and derives the monthly window", async () => {
        const fetcher = (async (url: string | URL | Request) => {
            const href = String(url);
            if (href.includes("/alpha/billing/credits")) {
                return new Response(JSON.stringify({
                    credits: { monthlyCredits: 6.8169852028, purchasedCredits: 0, freeCredits: 0 },
                    windowLimits: {
                        fiveHour: { used: 0.198, cap: 14, resetAt: 1793611323963 },
                        weekly: { used: 2.002, cap: 35, resetAt: 1794021431068 },
                    },
                }), { status: 200 });
            }
            return new Response(JSON.stringify({ totalMonthlyCredits: 63.16 }), { status: 200 });
        }) as unknown as typeof fetch;
        const quota = await fetchCommandCode("token", fetcher, () => NOW);
        expect(quota.windows.map(w => w.id)).toEqual(["5h", "7d", "1mo"]);
        expect(quota.windows[0]!.usedPct).toBeCloseTo(1.41, 1);
        expect(quota.windows[1]!.usedPct).toBeCloseTo(5.72, 1);
        // 63.16 spent of 63.16 + 6.82 remaining
        expect(quota.windows[2]!.usedPct).toBeCloseTo(90.3, 1);
    });

    test("unused Command Code window resetAt=0 is idle, not an invalid live payload", async () => {
        const quota = await fetchCommandCode("token", json({ windowLimits: { fiveHour: { used: 0, cap: 14, resetAt: 0 }, weekly: { used: 2, cap: 35, resetAt: 1794021431068 } } }), () => NOW);
        expect(quota.windows[0]?.resetAt).toBeUndefined();
        expect(quota.windows[0]?.usedPct).toBe(0);
    });
    test("reports the HTTP failure instead of a value", async () => {
        const quota = await fetchCommandCode("token", json({}, 401), () => NOW);
        expect(quota.windows).toEqual([]);
        expect(quota.unavailable).toBe("HTTP 401");
    });
});

describe("claude quota", () => {
    test("reads utilization and reset instants for both windows", async () => {
        const fetcher = json({
            five_hour: { utilization: 100, resets_at: "2026-11-02T07:29:59.907426+00:00" },
            seven_day: { utilization: 9, resets_at: "2026-11-09T00:59:59.907449+00:00" },
        });
        const quota = await fetchClaude("token", fetcher, () => NOW);
        expect(quota.windows[0]).toMatchObject({ id: "5h", usedPct: 100 });
        expect(quota.windows[1]).toMatchObject({ id: "7d", usedPct: 9 });
        expect(quota.windows[0]!.resetAt).toBeGreaterThan(0);
    });
});

describe("chatgpt quota", () => {
    test("requires an account id and says so", async () => {
        const quota = await fetchChatGpt({ accessToken: "t", source: "openai" }, json({}), () => NOW);
        expect(quota.unavailable).toContain("no compatible legacy ChatGPT quota credential");
        expect(quota.unavailable).toContain("openai");
        expect(quota.unavailable).toContain("native provider login");
        expect(quota.unavailable).not.toContain("set accountId");
    });

    test("parses the live wham payload and the legacy shape", async () => {
        // Captured from chatgpt.com/backend-api/wham/usage (2026-11-02).
        const fetcher = json({
            plan_type: "plus",
            rate_limit: {
                primary_window: { used_percent: 100, limit_window_seconds: 18000, reset_at: 1_793_606_684 },
                secondary_window: { used_percent: 47, limit_window_seconds: 604800, reset_at: 1_794_108_413 },
            },
            rate_limit_reset_credits: { available_count: 1 },
        });
        const quota = await fetchChatGpt({ accessToken: "t", accountId: "acct", source: "openai" }, fetcher, () => NOW);
        expect(quota.windows.map(w => w.usedPct)).toEqual([100, 47]);
        expect(quota.windows[0]!.resetAt).toBe(1_793_606_684);
        expect(quota.resets).toBe(1);
        expect(quota.plan).toBe("plus");
        expect(quota.label).toBe("ChatGPT (openai)");

        const legacy = json({ rate_limits: { primary: { percent: 42, resets_at: 1_793_611_323 }, secondary: { percent: 7 } } });
        expect((await fetchChatGpt({ accessToken: "t", accountId: "acct", source: "openai-codex" }, legacy, () => NOW)).windows.map(w => w.usedPct)).toEqual([42, 7]);
    });

    test("extracts the account id claim from a JWT", () => {
        const payload = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-1" } })).toString("base64url");
        expect(chatgptAccountId(`h.${payload}.s`)).toBe("acct-1");
        expect(chatgptAccountId("opaque-token")).toBeUndefined();
    });
});

describe("colour tiers", () => {
    test("green turns red as usage rises", () => {
        expect(usageRole(0)).toBe("success");
        expect(usageRole(55)).toBe("caution");
        expect(usageRole(80)).toBe("warning");
        expect(usageRole(95)).toBe("error");
    });
});

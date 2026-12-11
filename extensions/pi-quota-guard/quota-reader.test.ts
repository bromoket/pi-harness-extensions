import { afterEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { s_credentials, s_quota } from "./providers.ts";
import { createQuotaReader as createReader, processStart } from "./quota-reader.ts";
// This suite exercises the explicitly opted-in compatibility endpoint adapter. Native default has
// separate no-network tests; keep every auth/cooldown/concurrency assertion intact here.
const createQuotaReader = (options: Parameters<typeof createReader>[0]) => createReader({ ...options, env: { ...options.env, PI_QUOTA_CLAUDE_SOURCE: "compat" } });

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function root() { const path = await mkdtemp(join(tmpdir(), "quota-reader-")); roots.push(path); return path; }
test("all providers share a five-minute automatic fetch interval across reader instances", async () => {
    for (const provider of ["claude", "chatgpt", "commandcode"] as const) {
        const agentDir = await root(); let clock = NOW, calls = 0;
        const options = { agentDir, env: {}, now: () => clock,
            loadCredentials: () => ({claude:{source:"claude-code",accessToken:"synthetic"},chatgpt:{source:"openai-codex",accessToken:"synthetic",accountId:"account"},commandcode:{source:"commandcode",accessToken:"synthetic"}}),
            readNativeUsage: async () => {calls++; return {provider:"claude" as const,label:"Claude",fetchedAt:clock,windows:[{id:"5h",label:"5h",usedPct:10}]};},
            fetchImpl: (async (url: unknown) => {
                if (String(url).includes("wham/usage")) {calls++; return Response.json({rate_limit:{primary_window:{used_percent:10}}});}
                if (String(url).includes("billing/credits")) {calls++; return Response.json({windowLimits:{fiveHour:{used:1,cap:10}}});}
                return Response.json({});
            }) as unknown as typeof fetch };
        const a = createReader(options), b = createReader(options);
        await a.read(provider); expect(calls).toBe(1);
        for (const elapsed of [60000, 120000, 299999]) {
            clock = NOW + elapsed;
            expect((await b.read(provider)).fromCache).toBe(true); expect(calls).toBe(1);
        }
        clock = NOW + 300000; await b.read(provider); expect(calls).toBe(2);
        clock++; await a.read(provider, {force:true,reason:"manual"}); expect(calls).toBe(3);
    }
});

test("independent subprocess readers share a single HTTP attempt", async () => {
    const agentDir = await root(), script = join(agentDir, "reader-probe.ts"), counter = join(agentDir, "calls");
    await writeFile(script, `import {createQuotaReader} from ${JSON.stringify(pathToFileURL(join(import.meta.dir, "quota-reader.ts")).href)};
import {appendFile} from "node:fs/promises";
const r=createQuotaReader({agentDir:${JSON.stringify(agentDir)},env:{PI_QUOTA_CLAUDE_SOURCE:"compat"},now:()=>${NOW},waitMs:1000,
loadCredentials:()=>({claude:{source:"test",accessToken:"fake-subprocess-token"},chatgpt:{source:"none"},commandcode:{source:"none"}}),
fetchImpl:async()=>{await appendFile(${JSON.stringify(counter)},"one\\n");await new Promise(r=>setTimeout(r,100));return new Response('{"five_hour":{"utilization":1}}');}});
console.log(JSON.stringify(await r.read("claude",{force:true})));`);
    const children = [0, 1].map(() => Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "pipe" }));
    const deadlines = children.map(child => setTimeout(() => child.kill(), 4000));
    try {
        const results = await Promise.all(children.map(async child => {
            const text = await new Response(child.stdout).text(), error = await new Response(child.stderr).text();
            expect({ code: await child.exited, error }).toEqual({ code: 0, error: "" });
            return JSON.parse(text) as s_quota;
        }));
        expect(results.every(q => !q.unavailable)).toBe(true);
        expect(await readFile(counter, "utf8")).toBe("one\n");
    } finally { deadlines.forEach(clearTimeout); }
});
test("expired dead-owner lease recovers, but a live owner is never stolen", async () => {
    const agentDir = await root(), lock = join(agentDir, "quota-reader-claude.lock");
    let calls = 0;
    const options = { agentDir, now: () => NOW, leaseMs: 100, waitMs: 100,
        loadCredentials: () => credentials({ source: "test", accessToken: "one" }),
        fetchImpl: (async () => { calls++; return good(); }) as unknown as typeof fetch };
    await mkdir(lock); await writeFile(join(lock, "owner.json"), JSON.stringify({ pid: 2147483647, id: "dead", at: 0 }));
    await utimes(lock, new Date(0), new Date(0));
    expect((await createQuotaReader(options).read("claude")).unavailable).toBeUndefined(); expect(calls).toBe(1);
    await mkdir(lock); await writeFile(join(lock, "owner.json"), JSON.stringify({ pid: process.pid, id: "live", at: 0 }));
    await utimes(lock, new Date(0), new Date(0));
    expect((await createQuotaReader(options).read("claude", { force: true })).unavailable).toContain("in progress");
    expect(calls).toBe(1);
});
test("a reaper killed mid-reap (leftover .reap) cannot block quota forever (2026-11-17 OOM incident)", async () => {
    const agentDir = await root(), lock = join(agentDir, "quota-reader-claude.lock");
    let calls = 0; const events: string[] = [];
    const options = { agentDir, now: () => NOW, leaseMs: 100, waitMs: 300, log: (_l: string, event: string) => { events.push(event); },
        loadCredentials: () => credentials({ source: "test", accessToken: "one" }),
        fetchImpl: (async () => { calls++; return good(); }) as unknown as typeof fetch };
    await mkdir(lock); await writeFile(join(lock, "owner.json"), JSON.stringify({ pid: 2147483647, id: "dead", at: 0 }));
    await mkdir(`${lock}.reap`);
    for (const path of [lock, `${lock}.reap`]) await utimes(path, new Date(0), new Date(0));
    expect((await createQuotaReader(options).read("claude")).unavailable).toBeUndefined();
    expect(calls).toBe(1);
    expect(events).toContain("quota.lock-reaped");
    expect((await readdir(agentDir)).filter(name => name.includes(".lock"))).toEqual([]);
});
test("a reused PID does not keep a dead owner's lock alive", async () => {
    const agentDir = await root(), lock = join(agentDir, "quota-reader-claude.lock");
    let calls = 0;
    const options = { agentDir, now: () => NOW, leaseMs: 100, waitMs: 300,
        loadCredentials: () => credentials({ source: "test", accessToken: "one" }),
        fetchImpl: (async () => { calls++; return good(); }) as unknown as typeof fetch };
    // Same PID as a live process, but a different process start: the original owner is gone.
    await mkdir(lock); await writeFile(join(lock, "owner.json"), JSON.stringify({ pid: process.pid, id: "old", at: 0, start: "not-this-process" }));
    await utimes(lock, new Date(0), new Date(0));
    expect((await createQuotaReader(options).read("claude")).unavailable).toBeUndefined();
    expect(calls).toBe(1);
});
test("a busy lock is logged with its owner state instead of failing silently", async () => {
    const agentDir = await root(), lock = join(agentDir, "quota-reader-claude.lock");
    const events: Array<[string, any]> = [];
    const options = { agentDir, now: () => NOW, leaseMs: 100, waitMs: 100, log: (_l: string, event: string, fields?: any) => { events.push([event, fields]); },
        loadCredentials: () => credentials({ source: "test", accessToken: "one" }),
        fetchImpl: (async () => good()) as unknown as typeof fetch };
    await mkdir(lock); await writeFile(join(lock, "owner.json"), JSON.stringify({ pid: process.pid, id: "live", at: 0 }));
    expect((await createQuotaReader(options).read("claude")).unavailable).toContain("in progress");
    const busy = events.find(([event]) => event === "quota.lock-busy");
    expect(busy?.[1]).toMatchObject({ provider: "claude", ownerAlive: true });
});
test("corrupted coordination state fails closed without an uncoordinated request", async () => {
    const agentDir = await root(); let calls = 0;
    await writeFile(join(agentDir, "quota-reader-claude.json"), "{");
    const q = await createQuotaReader({ agentDir, loadCredentials: () => credentials({ source: "test", accessToken: "one" }),
        fetchImpl: (async () => { calls++; return good(); }) as unknown as typeof fetch }).read("claude");
    expect(q.unavailable).toContain("shared quota state"); expect(calls).toBe(0);
});
test("quota failure preserves plan and available reset credits for the same identity", async () => {
    const agentDir = await root(); let clock = NOW, calls = 0;
    const r = createQuotaReader({ agentDir, now: () => clock, loadCredentials: () => ({ ...credentials({ source: "none" }), chatgpt: { source: "test", accountId: "a", accessToken: "t" } }),
        fetchImpl: (async () => ++calls === 1 ? new Response(JSON.stringify({ plan_type: "plus", rate_limit_reset_credits: 2,
            rate_limit: { primary_window: { used_percent: 4 } } })) : new Response("{}", { status: 429 })) as unknown as typeof fetch });
    await r.read("chatgpt"); clock += 300001;
    const q = await r.read("chatgpt"); expect(q.resets).toBe(2); expect(q.plan).toBe("plus"); expect(q.failure?.kind).toBe("throttled");
});
test("token renewal during telemetry throttle does not bypass server cooldown or mix cached identity", async () => {
    const agentDir = await root(); let token = "one", calls = 0;
    const r = createQuotaReader({ agentDir, now: () => NOW, loadCredentials: () => credentials({ source: "test", accessToken: token }),
        fetchImpl: (async () => { calls++; return new Response("{}", { status: 429, headers: { "retry-after": "600" } }); }) as unknown as typeof fetch });
    await r.read("claude"); token = "two";
    const q = await r.read("claude", { force: true }); expect(calls).toBe(1); expect(q.windows).toEqual([]); expect(q.failure?.kind).toBe("throttled");
});

test("native update after throttling does not erase HTTP cooldown or old window freshness", async () => {
    const agentDir = await root(); let clock = NOW, calls = 0, token = "one";
    const r = createQuotaReader({ agentDir, now: () => clock, loadCredentials: () => credentials({ source: "test", accessToken: token }),
        fetchImpl: (async () => ++calls === 1 ? good() : new Response("{}", { status: 429, headers: { "retry-after": "600" } })) as unknown as typeof fetch });
    await r.read("claude"); clock += 310000; await r.read("claude"); clock += 10000;
    await r.observe("claude", { provider: "claude", label: "Claude", windows: [{ id: "5h", label: "5h", usedPct: 7 }], fetchedAt: clock });
    const q = await r.read("claude", { force: true, reason: "exhaustion" });
    expect(calls).toBe(2); expect(q.nextRetryAt).toBe(NOW + 910000); expect(q.windows.find(w => w.id === "7d")?.observedAt).toBe(NOW);
    expect(q.fetchedAt).toBe(NOW);
    token = "renewed";
    const changed = await r.read("claude", { force: true });
    expect(calls).toBe(2); expect(changed.windows).toEqual([]); expect(changed.failure?.kind).toBe("throttled");
    await r.observe("claude", { provider: "claude", label: "Claude", windows: [{ id: "5h", label: "5h", usedPct: 8 }], fetchedAt: clock });
    const renewed = await r.read("claude", { force: true }); expect(calls).toBe(2); expect(renewed.nextRetryAt).toBe(NOW + 910000);
});
test("projected instance and canonical reader coordinate one underlying cache", async () => {
    const agentDir = await root(), instance = await root(); let calls = 0;
    await writeFile(join(instance, "pi-profile.json"), JSON.stringify({ profile: "general", source: "global", agentDir }));
    const options = { now: () => NOW, loadCredentials: () => credentials({ source: "test", accessToken: "one" }),
        fetchImpl: (async () => { calls++; return good(); }) as unknown as typeof fetch };
    await createQuotaReader({ ...options, agentDir }).read("claude");
    await createQuotaReader({ ...options, agentDir: instance }).read("claude"); expect(calls).toBe(1);
});
test("zero Retry-After gets conservative cooldown and valid-token 401 never invokes auth status", async () => {
    for (const status of [401, 429]) {
        const agentDir = await root(); let calls = 0, auth = 0;
        const r = createQuotaReader({ agentDir, now: () => NOW, random: () => 0,
            loadCredentials: () => credentials({ source: "claude-code", accessToken: "valid", expiresAt: NOW + 3600000 }),
            runClaudeAuthStatus: async () => { auth++; }, fetchImpl: (async () => { calls++; return new Response("{}", { status, headers: { "retry-after": "0" } }); }) as unknown as typeof fetch });
        const q = await r.read("claude"); await r.read("claude", { force: true });
        expect(calls).toBe(1); expect(auth).toBe(0); expect(q.nextRetryAt).toBeGreaterThanOrEqual(NOW + 60000);
    }
});
test("credentials changed during HTTP discard the old response", async () => {
    const agentDir = await root(); let token = "one";
    const q = await createQuotaReader({ agentDir, now: () => NOW, loadCredentials: () => credentials({ source: "test", accessToken: token }),
        fetchImpl: (async () => { token = "two"; return good(); }) as unknown as typeof fetch }).read("claude");
    expect(q.unavailable).toContain("credentials changed"); expect(q.windows).toEqual([]);
});

test.skipIf(process.platform === "win32")("production auth-status executor calls only auth status and rereads a synthetic CLI file", async () => {
    const agentDir = await root(), bin = join(agentDir, "bin"), config = join(agentDir, ".claude");
    await mkdir(bin); await mkdir(config);
    await writeFile(join(config, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "old", expiresAt: NOW - 1 } }));
    const cli = join(bin, "claude");
    await writeFile(cli, `#!/bin/sh\n[ "$#" = 2 ] && [ "$1" = auth ] && [ "$2" = status ] || exit 4\nprintf '%s' '{"claudeAiOauth":{"accessToken":"new","expiresAt":${NOW + 3600000}}}' > "$CLAUDE_CONFIG_DIR/.credentials.json"\nprintf 'private status output ignored\\n'\n`);
    await chmod(cli, 0o700);
    const q = await createQuotaReader({ agentDir, home: agentDir, now: () => NOW,
        env: { PATH: bin, HOME: agentDir, CLAUDE_CONFIG_DIR: config },
        fetchImpl: (async (_url: unknown, init: RequestInit) => { expect(new Headers(init.headers).get("Authorization")).toBe("Bearer new"); return good(); }) as unknown as typeof fetch }).read("claude");
    expect(q.unavailable).toBeUndefined(); expect(JSON.stringify(q)).not.toContain("private status");
});

test("invalid native observation metadata cannot poison a previously valid shared cache", async () => {
    const agentDir = await root(); let calls = 0;
    const r = createQuotaReader({ agentDir, now: () => NOW, loadCredentials: () => credentials({ source: "test", accessToken: "one" }),
        fetchImpl: (async () => { calls++; return good(); }) as unknown as typeof fetch });
    await r.read("claude");
    await r.observe("claude", { provider: "claude", label: "Claude", windows: [{ id: "5h", label: "5h", usedPct: 8 }], fetchedAt: NOW, observedAt: NaN });
    const q = await r.read("claude"); expect(q.unavailable).toBeUndefined(); expect(calls).toBe(1); expect(q.windows[0]?.usedPct).toBe(5);
});

const NOW = Date.parse("2026-11-03T06:00:00Z");
const credentials = (claude: s_credentials) => ({ claude, chatgpt: { source: "none" }, commandcode: { source: "none" } });
const good = () => new Response(JSON.stringify({ five_hour: { utilization: 5, resets_at: new Date(NOW + 18000_000).toISOString() }, seven_day: { utilization: 10 } }));

test("readers share TTL and coalesce concurrent forced reads without credentials in state", async () => {
    const agentDir = await root(); let calls = 0;
    const options = { agentDir, now: () => NOW, loadCredentials: () => credentials({ source: "test", accessToken: "SENSITIVE-TOKEN" }),
        fetchImpl: (async () => { calls++; await new Promise(resolve => setTimeout(resolve, 40)); return good(); }) as unknown as typeof fetch };
    const a = createQuotaReader(options), b = createQuotaReader(options);
    const results = await Promise.all([a.read("claude", { force: true }), b.read("claude", { force: true })]);
    expect(calls).toBe(1); expect(results.every(q => !q.unavailable)).toBe(true);
    expect((await b.read("claude")).fromCache).toBe(true); expect(calls).toBe(1);
    expect(await readFile(join(agentDir, "quota-reader-claude.json"), "utf8")).not.toContain("SENSITIVE-TOKEN");
});
test("manual/reset force cannot bypass shared 429 cooldown or rotate a valid token", async () => {
    const agentDir = await root(); let clock = NOW, calls = 0, authCalls = 0;
    const options = { agentDir, now: () => clock, random: () => 0,
        loadCredentials: () => credentials({ source: "claude-code", accessToken: "valid", expiresAt: NOW + 3600_000 }),
        runClaudeAuthStatus: async () => { authCalls++; },
        fetchImpl: (async () => { calls++; return new Response("{}", { status: 429, headers: { "retry-after": "600" } }); }) as unknown as typeof fetch };
    const a = createQuotaReader(options); const first = await a.read("claude");
    clock += 60_000; const second = await createQuotaReader(options).read("claude", { force: true, reason: "scheduled-reset" });
    expect(calls).toBe(1); expect(authCalls).toBe(0);
    expect(first.failure?.kind).toBe("throttled"); expect(second.nextRetryAt).toBe(NOW + 600_000);
    expect(second.unavailable).toBeDefined(); expect(second.attemptedAt).toBe(NOW);
});
test("expiry invokes one native auth-status owner then rereads the store before fetching", async () => {
    const agentDir = await root(); let authCalls = 0, calls = 0;
    let credential = { source: "claude-code", accessToken: "expired", expiresAt: NOW - 1 };
    const options = { agentDir, now: () => NOW, loadCredentials: () => credentials(credential),
        runClaudeAuthStatus: async () => { authCalls++; await new Promise(resolve => setTimeout(resolve, 25)); credential = { ...credential, accessToken: "renewed", expiresAt: NOW + 3600_000 }; },
        fetchImpl: (async (_url: unknown, init: RequestInit) => { calls++; expect(new Headers(init.headers).get("Authorization")).toBe("Bearer renewed"); return good(); }) as unknown as typeof fetch };
    const results = await Promise.all([createQuotaReader(options).read("claude"), createQuotaReader(options).read("claude")]);
    expect(authCalls).toBe(1); expect(calls).toBe(1); expect(results.every(q => !q.unavailable)).toBe(true);
});
test("failed expiry recovery is bounded, never sends an expired token, and does not loop on force", async () => {
    const agentDir = await root(); let authCalls = 0, calls = 0;
    const options = { agentDir, now: () => NOW, loadCredentials: () => credentials({ source: "claude-code", accessToken: "expired", expiresAt: NOW - 1 }),
        runClaudeAuthStatus: async () => { authCalls++; throw new Error("auth status failed Bearer SECRET"); },
        fetchImpl: (async () => { calls++; return good(); }) as unknown as typeof fetch };
    const q = await createQuotaReader(options).read("claude");
    await createQuotaReader(options).read("claude", { force: true });
    expect(authCalls).toBe(1); expect(calls).toBe(0); expect(q.failure?.kind).toBe("auth"); expect(JSON.stringify(q)).not.toContain("SECRET");
});
test("partial native observation preserves old window age and has no HTTP side effect", async () => {
    const agentDir = await root(); let clock = NOW, calls = 0;
    const r = createQuotaReader({ agentDir, now: () => clock, loadCredentials: () => credentials({ source: "test", accessToken: "one" }),
        fetchImpl: (async () => { calls++; return good(); }) as unknown as typeof fetch });
    await r.read("claude"); clock += 120000;
    await r.observe("claude", { provider: "claude", label: "Claude", windows: [{ id: "5h", label: "5h", usedPct: 6 }], fetchedAt: clock });
    const q = await r.read("claude");
    expect(calls).toBe(1);
    expect(q.windows.find(w => w.id === "5h")?.observedAt).toBe(clock);
    expect(q.windows.find(w => w.id === "7d")?.observedAt).toBe(NOW);
    expect(q.fetchedAt).toBe(NOW); expect(q.observedAt).toBe(NOW);
});
test("credential/account change cannot reuse another account's good reading", async () => {
    const agentDir = await root(); let token = "one", calls = 0;
    const r = createQuotaReader({ agentDir, now: () => NOW, loadCredentials: () => credentials({ source: "test", accessToken: token }),
        fetchImpl: (async () => { calls++; return calls === 1 ? good() : new Response("{}", { status: 401 }); }) as unknown as typeof fetch });
    await r.read("claude"); token = "two";
    const q = await r.read("claude"); expect(calls).toBe(2); expect(q.windows).toEqual([]); expect(q.failure?.kind).toBe("auth");
});
test("failed HTTP refresh keeps successful window timestamps, not the new attempt as freshness", async () => {
    const agentDir = await root(); let clock = NOW, calls = 0;
    const r = createQuotaReader({ agentDir, now: () => clock, loadCredentials: () => credentials({ source: "test", accessToken: "one" }),
        fetchImpl: (async () => ++calls === 1 ? good() : new Response("{}", { status: 429 })) as unknown as typeof fetch });
    await r.read("claude"); clock += 400000; const q = await r.read("claude");
    expect(q.fetchedAt).toBe(NOW); expect(q.attemptedAt).toBe(clock); expect(q.windows[0]?.observedAt).toBe(NOW); expect(q.unavailable).toBeDefined();
});

test("process start times identify the owner on every platform and miss for unknown PIDs", () => {
    const own = processStart(process.pid);
    expect(own).toBeDefined();
    expect(processStart(process.pid)).toBe(own);
    expect(processStart(999_999_999)).toBeUndefined();
    expect(processStart(-1)).toBeUndefined();
});

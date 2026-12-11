import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createQuotaReader } from "./quota-reader.ts";
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(path => rm(path, { force: true, recursive: true }))); });
test("credential change while an observation waits cannot relabel that observation", async () => {
    const agentDir = await mkdtemp(join(tmpdir(), "quota-native-wait-")); roots.push(agentDir);
    const now = Date.now(); let token = "synthetic-A";
    const reader = createQuotaReader({ agentDir, env: {}, now: () => now,
        loadCredentials: () => ({ claude: { source: "claude-code", accessToken: token }, chatgpt: { source: "none" }, commandcode: { source: "none" } }),
        fetchImpl: (async () => { throw Error("unexpected network"); }) as unknown as typeof fetch });
    const pending = reader.observe("claude", { provider: "claude", label: "Claude", fetchedAt: now, source: "native-response",
        windows: [{ id: "5h", label: "5h", usedPct: 99, observedAt: now }] });
    token = "synthetic-B";
    expect(await pending).toBeUndefined();
    expect((await reader.read("claude")).windows).toEqual([]);
});

test("overridden peers cannot borrow or replace native subscription cache", async () => {
    const agentDir = await mkdtemp(join(tmpdir(), "quota-native-scope-")); roots.push(agentDir);
    const clock = Date.now(); let calls = 0;
    const options = { agentDir, now: () => clock,
        loadCredentials: () => ({ claude: {source:"claude-code",accessToken:"synthetic"},chatgpt:{source:"none"},commandcode:{source:"none"} }),
        readNativeUsage: async () => { calls++; return {provider:"claude" as const,label:"Claude",source:"claude-code:usage",fetchedAt:clock,windows:[{id:"5h",label:"5h",usedPct:36}]}; } };
    const normal = createQuotaReader({...options,env:{}});
    await normal.read("claude");
    const path = join(agentDir,"quota-reader-claude.json"), original = await readFile(path,"utf8");
    for (const override of [{ANTHROPIC_API_KEY:"synthetic-api"},{CLAUDE_CODE_OAUTH_TOKEN:"synthetic-other"},
        {CLAUDE_CODE_USE_BEDROCK:"1"},{ANTHROPIC_BASE_URL:"https://example.invalid"}]) {
        const peer = createQuotaReader({...options,env:override});
        expect((await peer.read("claude")).windows).toEqual([]);
        expect(await peer.observe("claude",{provider:"claude",label:"Claude",source:"native-response",fetchedAt:clock,windows:[{id:"5h",label:"5h",usedPct:99}]})).toBeUndefined();
        expect(await readFile(path,"utf8")).toBe(original);
    }
    expect(calls).toBe(1); expect((await normal.read("claude")).windows[0]?.usedPct).toBe(36);
});

test("an override introduced during native IO cannot publish or replace an existing peer cache", async () => {
    const agentDir = await mkdtemp(join(tmpdir(), "quota-native-scope-race-")); roots.push(agentDir);
    const env: NodeJS.ProcessEnv = {}; const clock = Date.now(); let calls = 0;
    const reader = createQuotaReader({agentDir,env,now:()=>clock,
        loadCredentials:()=>({claude:{source:"claude-code",accessToken:"synthetic"},chatgpt:{source:"none"},commandcode:{source:"none"}}),
        readNativeUsage:async()=>{ if (++calls > 1) env.ANTHROPIC_API_KEY="synthetic-api"; return {provider:"claude",label:"Claude",fetchedAt:clock,windows:[{id:"5h",label:"5h",usedPct:calls===1?36:99}]}; } });
    await reader.read("claude");
    const path=join(agentDir,"quota-reader-claude.json"), before=await readFile(path,"utf8");
    expect((await reader.read("claude",{force:true})).windows).toEqual([]);
    expect(await readFile(path,"utf8")).toBe(before);
});

test("native Claude retrieval uses shared TTL and failed native commands cannot bypass cooldown or freshen cache", async () => {
    const agentDir = await mkdtemp(join(tmpdir(), "quota-native-reader-")); roots.push(agentDir);
    let clock = Date.now(), nativeCalls = 0; const initial = clock;
    const options = { agentDir, env: {}, now: () => clock,
        loadCredentials: () => ({ claude: { source: "claude-code", accessToken: "synthetic" }, chatgpt: { source: "none" }, commandcode: { source: "none" } }),
        fetchImpl: (async () => { throw Error("No custom HTTP allowed"); }) as unknown as typeof fetch,
        readNativeUsage: async () => {
            nativeCalls++;
            return nativeCalls === 1 ? { provider: "claude" as const, label: "Claude", source: "claude-code:usage", fetchedAt: clock,
                windows: [{id:"5h",label:"5h",usedPct:36},{id:"7d",label:"7d",usedPct:20}] }
                : { provider: "claude" as const, label: "Claude", fetchedAt: clock, windows: [], unavailable: "native usage unavailable", failure: {kind:"unavailable" as const} };
        } };
    const reader = createQuotaReader(options), peer = createQuotaReader(options);
    expect((await reader.read("claude")).windows.map(w=>w.usedPct)).toEqual([36,20]);
    expect(nativeCalls).toBe(1);
    expect((await peer.read("claude")).fromCache).toBe(true); expect(nativeCalls).toBe(1);
    clock += 300001;
    const failed = await peer.read("claude", {force:true});
    expect(nativeCalls).toBe(2); expect(failed.fetchedAt).toBe(initial);
    expect(failed.nextRetryAt).toBeGreaterThanOrEqual(clock + 300000);
    const blocked = await reader.read("claude", {force:true,reason:"scheduled-reset"});
    expect(nativeCalls).toBe(2); expect(blocked.fromCache).toBe(true);
    expect(blocked.windows.every(w=>w.observedAt===initial)).toBe(true);
});

test("Claude default uses no custom HTTP and failed native retrieval preserves observation age", async () => {
    const agentDir = await mkdtemp(join(tmpdir(), "quota-native-mode-")); roots.push(agentDir);
    let clock = Date.now(), calls = 0;
    const initial = clock;
    const reader = createQuotaReader({ agentDir, env: {}, now: () => clock,
        loadCredentials: () => ({ claude: { source: "claude-code", accessToken: "test" }, chatgpt: { source: "none" }, commandcode: { source: "none" } }),
        fetchImpl: (async () => { calls++; return Response.json({ five_hour: { utilization: 20 }, seven_day: { utilization: 10 } }); }) as unknown as typeof fetch });
    const absent = await reader.read("claude", { force: true });
    expect(calls).toBe(0); expect(absent.unavailable).toContain("native");
    await reader.observe("claude", { provider: "claude", label: "Claude", source: "native-response", fetchedAt: initial,
        windows: [{ id: "5h", label: "5h", usedPct: 20, observedAt: initial }, { id: "7d", label: "7d", usedPct: 10, observedAt: initial }] });
    clock += 600000;
    const cached = await reader.read("claude", { force: true, reason: "scheduled-reset" });
    expect(calls).toBe(0); expect(cached.fetchedAt).toBe(initial); expect(cached.unavailable).toContain("native");
    expect(cached.windows[0]?.usedPct).toBe(20);
});

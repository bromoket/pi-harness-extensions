import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import createGuard from "./index.ts";
import { loadSchedules } from "./panels.ts";
import type { s_provider_id, s_quota } from "./providers.ts";
const NOW = Date.parse("2026-11-04T12:00:00Z");
const roots: string[] = [], cleanup: Array<() => Promise<any>> = [];
afterEach(async () => { for (const fn of cleanup.splice(0)) await fn(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function setup() {
    const base = mkdtempSync(join(tmpdir(), "B-final-adversarial-")), canonical = join(base, "agent"); roots.push(base); mkdirSync(canonical);
    const instances = ["a", "b"].map(id => { const root = join(base, id); mkdirSync(root);
        writeFileSync(join(root, "pi-profile.json"), JSON.stringify({ profile: "general", source: "global", agentDir: canonical }));
        symlinkSync(join(canonical, "quota-schedules.json"), join(root, "quota-schedules.json")); return root; });
    return { canonical, a: instances[0]!, b: instances[1]! };
}
function rig(root: string, session = "same") {
    let clock = NOW, failed = false, exhausted = false, polls = 0;
    let gate: Promise<void> | undefined;
    const handlers: Record<string, Function> = {}, commands: Record<string, any> = {}, timers: any[] = [], sent: string[] = [], notes: string[] = [];
    const ctx: any = { model: { provider: "openai-codex", id: "test" }, sessionManager: { getSessionId: () => session, getBranch: () => [] },
        isIdle: () => true, ui: { notify: (text: string) => notes.push(text), setStatus() {} } };
    createGuard({ on: (name: string, fn: Function) => handlers[name] = fn, registerCommand: (name: string, value: any) => commands[name] = value,
        appendEntry() {}, sendUserMessage: (text: string) => sent.push(text) }, {
        agentDir: root, env: {}, now: () => clock,
        fetchQuotas: async () => {
            polls++; if (gate) { const waiting = gate; gate = undefined; await waiting; }
            return Object.fromEntries(["commandcode", "claude", "chatgpt"].map(provider => [provider, {
            provider, label: provider === "chatgpt" ? "ChatGPT" : provider, fetchedAt: clock, status: "ok",
            windows: failed ? [] : (provider === "commandcode" ? ["5h", "7d", "1mo"] : ["5h", "7d"]).map(id => ({ id, label: id, usedPct: exhausted && provider === "chatgpt" ? 100 : 10, resetAt: clock / 1000 + 3600 })),
            ...(failed ? { unavailable: "HTTP 429" } : {}),
        }])) as Record<s_provider_id, s_quota>;
        },
        setTimer: (callback, ms) => { const timer = { callback, at: clock + ms, cleared: false }; timers.push(timer); return timer; },
        clearTimer: timer => timer.cleared = true,
    });
    const emit = async (name: string, data: any = {}) => handlers[name]?.(data, ctx);
    cleanup.push(() => emit("session_shutdown"));
    return { ctx, commands, sent, notes, emit, fail: () => failed = true, exhaust: () => exhausted = true, polls: () => polls,
        hold() { let release!: () => void; gate = new Promise<void>(resolve => release = resolve); return () => release(); },
        async advance(ms: number) { clock += ms; for (const timer of [...timers]) if (!timer.cleared && timer.at <= clock) { timer.cleared = true; await timer.callback(); } } };
}
test("D exact two-instance same-session stale mutation cannot resurrect a dispatched message", async () => {
    const p = setup(), a = rig(p.a), b = rig(p.b);
    await a.emit("session_start"); await a.commands.schedule.handler("message 1m exactly once", a.ctx);
    const job = loadSchedules(p.canonical)[0]!; await b.emit("session_start");
    await a.advance(61_000); console.log("AFTER_A_CLAIM", JSON.stringify({ sent: a.sent, jobs: loadSchedules(p.canonical) }));
    await b.commands.schedule.handler("remind 2m unrelated", b.ctx);
    console.log("AFTER_STALE_B_MUTATION", JSON.stringify(loadSchedules(p.canonical)));
    await b.advance(61_000); console.log("TOTAL_DISPATCH", JSON.stringify([...a.sent, ...b.sent]));
    expect([...a.sent, ...b.sent]).toEqual(["exactly once"]);
    expect(JSON.parse(readFileSync(join(p.canonical, "quota-schedules.json"), "utf8")).retired[job.id]).toBe(job.at);
    expect(lstatSync(join(p.a, "quota-schedules.json")).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(p.b, "quota-schedules.json")).isSymbolicLink()).toBe(true);
});
test("stale same-session mutation preserves recurring next occurrence and cannot replay old occurrence", async () => {
    const p = setup(), a = rig(p.a), b = rig(p.b);
    await a.emit("session_start"); await a.commands.schedule.handler("every 1m message tick", a.ctx); await b.emit("session_start");
    const original = loadSchedules(p.canonical)[0]!;
    await a.advance(61_000); await b.commands.schedule.handler("remind 3m separate", b.ctx);
    expect(loadSchedules(p.canonical).find(x => x.id === original.id)?.at).toBe(NOW / 1000 + 120);
    await b.advance(61_000); expect([...a.sent, ...b.sent]).toEqual(["tick"]);
    await a.advance(60_000); await b.advance(60_000); expect([...a.sent, ...b.sent]).toEqual(["tick", "tick"]);
    expect(loadSchedules(p.canonical).find(x => x.id === original.id)?.at).toBe(NOW / 1000 + 180);
});
test("user cancellation remains durable against stale same-session add and restart", async () => {
    const p = setup(), a = rig(p.a), b = rig(p.b);
    await a.emit("session_start"); await a.commands.schedule.handler("message 1m cancelled", a.ctx); await b.emit("session_start");
    const job = loadSchedules(p.canonical)[0]!;
    await b.commands.schedule.handler(`cancel ${job.id}`, b.ctx); await a.commands.schedule.handler("remind 2m separate", a.ctx);
    await a.advance(61_000); expect([...a.sent, ...b.sent]).toEqual([]); expect(loadSchedules(p.canonical).some(x => x.id === job.id)).toBe(false);
    const restarted = rig(p.b); await restarted.emit("session_start"); await restarted.advance(61_000);
    expect(restarted.sent).toEqual([]); expect(JSON.parse(readFileSync(join(p.canonical, "quota-schedules.json"), "utf8")).retired[job.id]).toBe(job.at);
});
test("quota retained last-good windows expose current failure and original reading timestamp/age", async () => {
    const p = setup(), a = rig(p.a); await a.emit("session_start"); a.fail(); await a.advance(121_000);
    await a.commands.quota.handler("refresh", a.ctx); const output = a.notes.at(-1)!;
    expect(output).toContain("HTTP 429"); expect(output).toContain("observed "); expect(output).toContain(new Date(NOW).toISOString());
    expect(output).toContain("2m ago"); expect(output).toContain("not live confirmation"); expect(output).toContain("10% used");
});

async function nativeSwitch(run: ReturnType<typeof rig>, model: { provider: string; id: string }) {
    const { AgentSession } = await import("@earendil-works/pi-coding-agent");
    const methods = AgentSession.prototype as any;
    const receiver: any = { agent: { state: { model: run.ctx.model } }, get model() { return this.agent.state.model; },
        _modelRuntime: { checkAuth: async () => true }, sessionManager: { appendModelChange() {} },
        _getThinkingLevelForModelSwitch: () => "high", setThinkingLevel() {},
        _extensionRunner: { emit: async (event: any) => { run.ctx.model = receiver.agent.state.model; await run.emit(event.type, event); } },
        _emitModelSelect: methods._emitModelSelect };
    run.ctx.isIdle = () => false; // Native setModel must remain valid while a request is busy.
    await methods.setModel.call(receiver, model);
}
test("late old-provider message after native busy model switch cannot refresh, rewrite or re-arm", async () => {
    const p = setup(), run = rig(p.a); run.ctx.model = { provider: "claude-bridge", id: "old-model" }; run.exhaust();
    await run.emit("session_start"); await nativeSwitch(run, { provider: "openai-codex", id: "test" });
    const message = { role: "assistant", provider: "claude-bridge", model: "old-model", stopReason: "error", errorMessage: "Claude subscription quota exceeded" };
    const count = run.polls(), result = await run.emit("message_end", { message });
    expect(result).toBeUndefined(); expect(run.polls()).toBe(count); expect(loadSchedules(p.canonical)).toEqual([]);
    expect(message.errorMessage).toBe("Claude subscription quota exceeded");
});
test("late same-provider old-model response cannot be attributed to newly selected model", async () => {
    const p = setup(), run = rig(p.a); run.ctx.model.id = "old-model"; run.exhaust(); await run.emit("session_start");
    await nativeSwitch(run, { provider: "openai-codex", id: "test" });
    const message = { role: "assistant", provider: "openai-codex", model: "old-model", stopReason: "error", errorMessage: "Subscription Sharing usage limit reached" };
    const count = run.polls(); expect(await run.emit("message_end", { message })).toBeUndefined();
    expect(run.polls()).toBe(count); expect(loadSchedules(p.canonical)).toEqual([]);
});
test("model change during selected quota refresh preserves original finalized diagnostic", async () => {
    const p = setup(), run = rig(p.a); run.exhaust(); await run.emit("session_start"); const release = run.hold();
    const message = { role: "assistant", provider: "openai-codex", model: "test", stopReason: "error", errorMessage: "Subscription Sharing usage limit reached" };
    const response = run.emit("message_end", { message }); await Promise.resolve();
    expect(run.polls()).toBe(2); await nativeSwitch(run, { provider: "openai-codex", id: "new-model" }); release();
    expect(await response).toBeUndefined(); expect(loadSchedules(p.canonical)).toEqual([]);
    expect(message.errorMessage).toBe("Subscription Sharing usage limit reached");
});

test("automatic cancellation on model change cannot be resurrected by a stale sibling write", async () => {
    const p = setup(), a = rig(p.a), b = rig(p.b); a.exhaust(); b.exhaust(); await a.emit("session_start");
    await a.emit("message_end", { message: { role: "assistant", provider: "openai-codex", model: "test", stopReason: "error", errorMessage: "Subscription Sharing usage limit reached" } });
    const job = loadSchedules(p.canonical).find(x => x.automatic)!; expect(job).toBeDefined(); await b.emit("session_start");
    await nativeSwitch(a, { provider: "openai-codex", id: "new-model" }); await b.commands.schedule.handler("remind 2m unrelated", b.ctx);
    await b.advance(3_661_000); expect([...a.sent, ...b.sent]).toEqual([]); expect(loadSchedules(p.canonical).some(x => x.automatic)).toBe(false);
    expect(JSON.parse(readFileSync(join(p.canonical, "quota-schedules.json"), "utf8")).retired[job.id]).toBe(job.at);
});
test("malformed finalized messages without provider/model identity are not treated as current", async () => {
    const p = setup(), run = rig(p.a); run.exhaust(); await run.emit("session_start"); const count = run.polls();
    for (const identity of [{}, { provider: "openai-codex" }, { provider: "openai-codex", model: {} }]) {
        expect(await run.emit("message_end", { message: { role: "assistant", stopReason: "error", errorMessage: "quota exceeded", ...identity } })).toBeUndefined();
    }
    expect(run.polls()).toBe(count); expect(loadSchedules(p.canonical)).toEqual([]);
});

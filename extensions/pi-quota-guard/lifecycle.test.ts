import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import createQuotaGuard from "./index";

const roots: string[] = [];
const cleanups: Function[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const NOW = Date.parse("2026-11-02T12:00:00Z");
const RESET = NOW / 1000 + 3600;
const headers = (used = "1") => ({
    "anthropic-ratelimit-unified-5h-utilization": used,
    "anthropic-ratelimit-unified-5h-reset": String(RESET),
});

function harness(extra: Record<string, unknown> = {}) {
    const root = mkdtempSync(join(tmpdir(), "quota-lifecycle-")); roots.push(root);
    const handlers: Record<string, Function> = {};
    const commands: Record<string, any> = {};
    const entries: any[] = [];
    const timers: Array<{ callback: Function; ms: number; cleared?: boolean }> = [];
    const notifications: string[] = [];
    const ctx = {
        model: { provider: "claude-bridge" },
        ui: { setStatus() {}, notify: (text: string) => notifications.push(text) },
        sessionManager: { getBranch: () => entries },
    };
    createQuotaGuard({
        events: {},
        on: (event: string, handler: Function) => { handlers[event] = handler; },
        registerCommand: (name: string, command: unknown) => { commands[name] = command; },
        appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
    }, {
        agentDir: root, env: {}, now: () => NOW,
        // Never touch the network from a unit test: the live fetchers are injected.
        fetchCommandCode: () => Promise.resolve(undefined),
        fetchQuotas: () => Promise.resolve({
            commandcode: { provider: "commandcode", label: "Command Code", windows: [], fetchedAt: NOW, unavailable: "test" },
            claude: { provider: "claude", label: "Claude", windows: [], fetchedAt: NOW, unavailable: "test" },
            chatgpt: { provider: "chatgpt", label: "ChatGPT", windows: [], fetchedAt: NOW, unavailable: "test" },
        }),
        setTimer: (callback, ms) => { const timer = { callback, ms }; timers.push(timer); return timer; },
        clearTimer: (timer) => { timer.cleared = true; },
        ...extra,
    });
    cleanups.push(() => handlers.session_shutdown?.());
    return { root, timers, entries, notifications, ctx, commands,
        emit: async (event: string, data: unknown = {}) => handlers[event]?.(data, ctx) };
}

test("manual cancellation keeps currently verified provider reset reminders after resume", async () => {
    const run = harness({ fetchQuotas: async () => ({
        commandcode: { provider: "commandcode", label: "Command Code", windows: [], fetchedAt: NOW, unavailable: "test" },
        claude: { provider: "claude", label: "Claude", windows: [{ id: "5h", label: "5h", usedPct: 100, resetAt: RESET }], fetchedAt: NOW },
        chatgpt: { provider: "chatgpt", label: "ChatGPT", windows: [], fetchedAt: NOW, unavailable: "test" },
    }) });
    await run.emit("session_start");
    await run.emit("after_provider_response", { headers: headers() });
    await run.commands.quota.handler("cancel", run.ctx);
    await run.emit("session_start");
    expect(run.timers.filter(t => !t.cleared && t.ms === 3600_000)).toHaveLength(1);
    await run.emit("session_shutdown");
});

test("malformed v2 cache entries cannot break quota startup", async () => {
    const run = harness();
    writeFileSync(join(run.root, "quota-snapshots.json"), JSON.stringify({
        version: 2, snapshots: { claude: { family: "claude", windows: null, fetchedAt: NOW } },
    }));
    await expect(run.emit("session_start")).resolves.toBeUndefined();
    await run.emit("session_shutdown");
});

// Exercise the production file import, not a mock registration or test-only loader seam.
function delayedAtelier(root: string) {
    let entered!: () => void, release!: () => void;
    const ready = new Promise<void>(done => { entered = done; });
    const wait = new Promise<void>(done => { release = done; });
    const panels = new Map<string, any>();
    const key = `quota-test:${root}`;
    const state = { entered, wait, panels, fail: false };
    (globalThis as any)[key] = state;
    const directory = join(root, "npm/node_modules/pi-atelier/extensions");
    mkdirSync(directory, { recursive: true });
    const path = join(directory, "index.ts");
    writeFileSync(path, `const state = globalThis[${JSON.stringify(key)}];
state.entered(); await state.wait;
export function registerSidebarPanel(_pi, panel) {
    if (state.fail) throw new Error("fixture publisher unavailable");
    state.panels.set(panel.id, panel);
    return { update(next) { state.panels.set(next.id, next); }, dispose() { state.panels.delete(panel.id); } };
}`);
    return { ready, panels, state, async finish() {
        release(); await import(pathToFileURL(path).href);
        await Promise.resolve(); await Promise.resolve();
        delete (globalThis as any)[key];
    } };
}

test("delayed Atelier import cannot resurrect publishers after shutdown", async () => {
    const run = harness();
    const atelier = delayedAtelier(run.root);
    await run.emit("session_start"); await atelier.ready;
    await run.emit("session_shutdown");
    await atelier.finish();
    expect(atelier.panels.size).toBe(0);
});

test("publisher errors become a visible warning instead of an unhandled rejection", async () => {
    const run = harness();
    const atelier = delayedAtelier(run.root);
    await run.emit("session_start"); await atelier.ready;
    atelier.state.fail = true;
    await atelier.finish();
    expect(run.notifications.join("\n")).toContain("Unable to publish quota sidebar");
    await run.emit("session_shutdown");
});

// 2026-12-11: a full /tmp quota made jiti's cache write throw during the Atelier import; the guard
// swallowed it and the quota sidebar stayed missing for the rest of the session.
test("a failed Atelier import is logged and retried instead of losing the sidebar for the session", async () => {
    let clock = NOW;
    const logs: Array<{ level: string; event: string; fields: any }> = [];
    const run = harness({ now: () => clock, log: (level: string, event: string, fields: any) => logs.push({ level, event, fields }) });
    const key = `quota-retry:${run.root}`;
    const state: any = { panels: new Map<string, any>() };
    (globalThis as any)[key] = state;
    const directory = join(run.root, "npm/node_modules/pi-atelier/extensions");
    mkdirSync(directory, { recursive: true });
    // Live binding: the first import sees no publisher (as with an empty/failed transpile); a later one does.
    writeFileSync(join(directory, "index.ts"), `const state = globalThis[${JSON.stringify(key)}];
export let registerSidebarPanel;
state.enable = () => { registerSidebarPanel = (_pi, panel) => {
    state.panels.set(panel.id, panel);
    return { update(next) { state.panels.set(next.id, next); }, dispose() { state.panels.delete(panel.id); } };
}; };`);
    const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); await new Promise(done => setTimeout(done, 20)); };
    await run.emit("session_start"); await settle();
    expect(state.panels.size).toBe(0);
    expect(logs.filter(l => l.event === "quota.sidebar_unavailable")).toHaveLength(1);
    state.enable();
    // Within the retry window nothing is re-imported; after it, the next repaint publishes.
    clock += 31_000;
    const live = () => run.timers.filter(t => !t.cleared).at(-1)!;
    await live().callback(); await settle();
    expect(state.panels.size).toBeGreaterThan(0);
    expect(logs.filter(l => l.event === "quota.sidebar_ready")).toHaveLength(1);
    delete (globalThis as any)[key];
    await run.emit("session_shutdown");
});

test("the sidebar panels appear at session start, before the first fetch finishes, and say they are checking", async () => {
    let release!: (value: any) => void;
    const pending = new Promise<any>(done => { release = done; });
    const run = harness({ fetchQuotas: () => pending });
    const key = `quota-early:${run.root}`;
    const state: any = { panels: new Map<string, any>() };
    (globalThis as any)[key] = state;
    const directory = join(run.root, "npm/node_modules/pi-atelier/extensions");
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "index.ts"), `const state = globalThis[${JSON.stringify(key)}];
export function registerSidebarPanel(_pi, panel) {
    state.panels.set(panel.id, panel);
    return { update(next) { state.panels.set(next.id, next); }, dispose() { state.panels.delete(panel.id); } };
}`);
    const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); await new Promise(done => setTimeout(done, 20)); };
    const started = run.emit("session_start");
    await settle();
    const ids = [...state.panels.keys()];
    expect(ids.some(id => /quota/i.test(id))).toBe(true);
    expect(ids.some(id => /schedul/i.test(id))).toBe(true);
    const text = JSON.stringify([...state.panels.values()]);
    expect(text).toContain("checking");
    expect(text).not.toContain("no native credentials");
    release({
        commandcode: { provider: "commandcode", label: "Command Code", windows: [], fetchedAt: NOW, unavailable: "HTTP 503 from the usage endpoint" },
        claude: { provider: "claude", label: "Claude", windows: [{ id: "5h", label: "5h", usedPct: 40, resetAt: RESET }], fetchedAt: NOW },
        chatgpt: { provider: "chatgpt", label: "ChatGPT", windows: [], fetchedAt: NOW, unavailable: "test" },
    });
    await started; await settle();
    const after = JSON.stringify([...state.panels.values()]);
    expect(after).not.toContain("checking");
    expect(after).toContain("!503");
    delete (globalThis as any)[key];
    await run.emit("session_shutdown");
});

test("the merged quota panel renders live fetches", async () => {
    const run = harness({
        fetchQuotas: () => Promise.resolve({
            commandcode: { provider: "commandcode", label: "Command Code", windows: [], fetchedAt: NOW, unavailable: "test" },
            claude: {
                provider: "claude", label: "Claude", fetchedAt: NOW,
                windows: [{ id: "5h", label: "5h", usedPct: 75, resetAt: RESET }],
            },
            chatgpt: { provider: "chatgpt", label: "ChatGPT", windows: [], fetchedAt: NOW, unavailable: "test" },
        }),
    });
    const atelier = delayedAtelier(run.root);
    await run.emit("session_start"); await atelier.ready;
    await atelier.finish();
    await new Promise(resolve => setTimeout(resolve, 150));
    const panel = atelier.panels.get("quota:all");
    const rows = (panel?.rows ?? []).map((row: any) => (typeof row === "string" ? row : row.text));
    expect(rows.join("\n")).toContain("75%");
    expect(rows.join("\n")).toContain("25% left");
    await run.emit("session_shutdown");
    expect(atelier.panels.size).toBe(0);
});

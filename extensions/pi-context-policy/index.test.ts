import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CONTEXT_CAP, decideWindow, effectiveWindow, installContextPolicy, type WindowDecisionReason } from "./index.ts";

type FakeModel = {
    provider: string;
    id: string;
    contextWindow: number;
    maxTokens: number;
    api: string;
    baseUrl: string;
    headers: Record<string, string>;
    cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
};

function fakeModel(overrides: Partial<FakeModel> = {}): FakeModel {
    return {
        provider: "openai",
        id: "synthetic",
        contextWindow: 1050000,
        maxTokens: 128000,
        api: "openai-responses",
        baseUrl: "https://invalid.example",
        headers: { "x-fixture": "1" },
        cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.25 },
        ...overrides,
    };
}

type FailMode = "none" | "false" | "throw";

/**
 * Host double that mirrors the real Pi session semantics: a window-only rebind
 * of the same provider/id does NOT emit `model_select`, so a test that re-emits
 * for a clone would hide ordering bugs behind a filter Pi never runs.
 */
async function createHost(initial: FakeModel, catalogWindow: number | undefined, failMode: FailMode = "none", entries: Array<{ type: string; customType?: string; data?: unknown }> = []) {
    const handlers = new Map<string, Function>();
    const commands = new Map<string, Function>();
    const completions = new Map<string, Function>();
    const notices: Array<{ message: string; type?: string }> = [];
    const writes: FakeModel[] = [];
    const session: { model: FakeModel | undefined; thinking: string } = { model: { ...initial }, thinking: "xhigh" };
    let catalog = catalogWindow;
    const catalogById = new Map<string, number | undefined>();
    const context = () => ({
        hasUI: true,
        model: session.model,
        sessionManager: { getBranch: () => entries },
        ui: {
            notify: (message: string, type?: string) => { notices.push({ message, type }); },
        },
        modelRegistry: {
            find: (provider: string, id: string) => {
                const key = `${provider}/${id}`;
                const window = catalogById.has(key) ? catalogById.get(key) : catalog;
                if (window === undefined) return undefined;
                return { ...fakeModel({ provider, id }), contextWindow: window };
            },
        },
    }) as unknown as ExtensionContext;
    const emit = async (event: string, payload: unknown = {}) => {
        const handler = handlers.get(event);
        if (handler) await handler(payload, context());
    };
    const pi = {
        on: (name: string, handler: Function) => { handlers.set(name, handler); },
        appendEntry: (customType: string, data: unknown) => { entries.push({ type: "custom", customType, data }); },
        registerCommand: (name: string, options: { handler: Function; getArgumentCompletions?: Function }) => {
            commands.set(name, options.handler);
            if (options.getArgumentCompletions) completions.set(name, options.getArgumentCompletions);
        },
        getThinkingLevel: () => session.thinking,
        setThinkingLevel: (level: string) => { session.thinking = level; },
        setModel: async (next: FakeModel) => {
            if (failMode === "throw") throw new Error("synthetic setModel failure");
            if (failMode === "false") return false;
            const previous = session.model;
            writes.push(next);
            session.model = next;
            session.thinking = "medium";   // like Pi: setModel applies the default thinking level
            if (previous && (previous.provider !== next.provider || previous.id !== next.id)) {
                await handlers.get("model_select")?.({ model: next, previousModel: previous }, context());
            }
            return true;
        },
    } as unknown as ExtensionAPI;
    return {
        handlers,
        emit,
        notices,
        writes,
        session,
        entries,
        context,
        pi,
        command: (name: string, args: string) => commands.get(name)?.(args, context()),
        complete: (name: string, prefix: string) => completions.get(name)?.(prefix),
        switchModel: async (next: FakeModel) => {
            const previous = session.model;
            catalogById.set(`${next.provider}/${next.id}`, next.contextWindow);
            session.model = next;
            await handlers.get("model_select")?.({ model: next, previousModel: previous }, context());
        },
        setCatalogWindow: (value: number | undefined) => { catalog = value; },
    };
}

async function withPolicyDir<T>(
    body: (directory: string, host: Awaited<ReturnType<typeof createHost>>) => Promise<T>,
    options: { policy?: { enabled: boolean; cap?: number }; initial?: FakeModel; catalogWindow?: number | undefined; failMode?: FailMode } = {},
): Promise<T> {
    const directory = await mkdtemp(join(tmpdir(), "context-policy-"));
    const host = await createHost(
        options.initial ?? fakeModel(),
        "catalogWindow" in options ? options.catalogWindow : (options.initial ?? fakeModel()).contextWindow,
        options.failMode,
    );
    try {
        if (options.policy) {
            await writeFile(join(directory, "context-policy.json"), `${JSON.stringify(options.policy)}\n`);
        }
        await installContextPolicy(host.pi, directory);
        return await body(directory, host);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

test("the requested cap is exactly 272K and old 500K sessions converge to it", async () => {
    expect(CONTEXT_CAP).toBe(272000);
    expect(effectiveWindow(272001, true)).toBe(272000);
    expect(decideWindow({ native: 1050000, current: 500000, enabled: true, maxTokens: 128000 }))
        .toEqual({ window: 272000, reason: "cap" });
    await withPolicyDir(async (_directory, host) => {
        await host.emit("input", { type: "input", text: "fixture", images: [], source: "interactive" });
        expect(host.session.model?.contextWindow).toBe(272000);
        expect(host.writes).toHaveLength(1);
    }, { initial: fakeModel({ contextWindow: 500000 }), catalogWindow: 1050000 });
});

test("cap is lower-only and off restores the source, never doubles a smaller model", () => {
    expect(effectiveWindow(1050000, true)).toBe(CONTEXT_CAP);
    expect(effectiveWindow(200000, true)).toBe(200000);
    expect(effectiveWindow(262144, true)).toBe(262144);
    expect(effectiveWindow(1050000, false)).toBe(1050000);
});

test("decideWindow follows the authoritative catalog window, never a pricing tier", () => {
    const rows: Array<{
        name: string;
        native: number | undefined;
        current: number | undefined;
        enabled: boolean;
        maxTokens?: number;
        expected: number | undefined;
        reason: WindowDecisionReason;
    }> = [
        { name: "verified 1.05M model with cap on", native: 1050000, current: 1050000, enabled: true, maxTokens: 128000, expected: CONTEXT_CAP, reason: "cap" },
        { name: "cap off restores our own cap", native: 1050000, current: 500000, enabled: false, maxTokens: 128000, expected: 1050000, reason: "restore" },
        { name: "native 272K catalog remains unchanged", native: 272000, current: 272000, enabled: true, maxTokens: 128000, expected: undefined, reason: "already-effective" },
        { name: "cap off converges a legacy raised window down to the catalog value", native: 272000, current: 1050000, enabled: false, maxTokens: 128000, expected: 272000, reason: "restore" },
        { name: "cap on lowers a legacy extended window to the catalog value", native: 272000, current: 1050000, enabled: true, maxTokens: 128000, expected: 272000, reason: "cap" },
        { name: "discovered 1M gateway route converges a legacy 500K window to the cap", native: 1000000, current: 500000, enabled: true, maxTokens: 128000, expected: CONTEXT_CAP, reason: "cap" },
        { name: "larger gateway route already at 272K stays unchanged", native: 1000000, current: 272000, enabled: true, maxTokens: 128000, expected: undefined, reason: "already-effective" },
        { name: "272K cap cannot undercut a larger output allowance", native: 1050000, current: 1050000, enabled: true, maxTokens: 300000, expected: undefined, reason: "below-output-limit" },
        { name: "claude bridge 200K stays 200K", native: 200000, current: 200000, enabled: true, maxTokens: 32000, expected: undefined, reason: "already-effective" },
        { name: "local 196608 stays untouched", native: 196608, current: 196608, enabled: true, maxTokens: 32768, expected: undefined, reason: "already-effective" },
        { name: "missing catalog metadata never invents capacity", native: undefined, current: 1050000, enabled: true, maxTokens: 128000, expected: undefined, reason: "unknown-source" },
        { name: "zero catalog metadata is unknown, not capacity", native: 0, current: 500000, enabled: true, maxTokens: 128000, expected: undefined, reason: "unknown-source" },
        { name: "a window equal to the output allowance is legal", native: 32768, current: 32768, enabled: true, maxTokens: 32768, expected: undefined, reason: "already-effective" },
        { name: "a window smaller than the output allowance is refused", native: 40000, current: 1050000, enabled: true, maxTokens: 65536, expected: undefined, reason: "below-output-limit" },
        { name: "cap off refuses an inconsistent small catalog row", native: 40000, current: 1000000, enabled: false, maxTokens: 65536, expected: undefined, reason: "below-output-limit" },
        { name: "small model still re-caps an oversized session", native: 32768, current: 500000, enabled: true, maxTokens: 32768, expected: 32768, reason: "cap" },
        { name: "cap off converges a stale window up to the catalog value", native: 1050000, current: 1000000, enabled: false, maxTokens: 128000, expected: 1050000, reason: "restore" },
        { name: "cap off converges an arbitrarily small stale window up", native: 1050000, current: 200000, enabled: false, maxTokens: 128000, expected: 1050000, reason: "restore" },
        { name: "cap off at the catalog window writes nothing", native: 1050000, current: 1050000, enabled: false, maxTokens: 128000, expected: undefined, reason: "already-effective" },
    ];
    for (const row of rows) {
        const decision = decideWindow({
            native: row.native,
            current: row.current,
            enabled: row.enabled,
            maxTokens: row.maxTokens,
        });
        expect({ name: row.name, window: decision.window, reason: decision.reason })
            .toEqual({ name: row.name, window: row.expected, reason: row.reason });
    }
});

test("cap applies on session start, input, and model selection from the catalog window", async () => {
    await withPolicyDir(async (_directory, host) => {
        await host.emit("session_start");
        expect(host.session.model?.contextWindow).toBe(CONTEXT_CAP);
        expect(host.writes).toHaveLength(1);

        // Same provider/id: a window-only rebind must not be re-announced, so the
        // handler count is the evidence that apply did not loop.
        expect(host.handlers.get("model_select")).toBeDefined();
        await host.emit("input", { type: "input", text: "hi", images: [], source: "interactive" });
        expect(host.session.model?.contextWindow).toBe(CONTEXT_CAP);
        expect(host.writes).toHaveLength(1);

        await host.switchModel(fakeModel({ id: "small", contextWindow: 200000, maxTokens: 32000 }));
        expect(host.session.model?.contextWindow).toBe(200000);
    }, { policy: { enabled: true } });
});

test("cap off restores the catalog window instead of leaving our own cap in place", async () => {
    await withPolicyDir(async (_directory, host) => {
        await host.emit("session_start");
        expect(host.session.model?.contextWindow).toBe(CONTEXT_CAP);
        await host.command("context-cap", "off");
        expect(host.session.model?.contextWindow).toBe(1050000);
        await host.emit("input", { type: "input", text: "hi", images: [], source: "interactive" });
        await host.emit("before_agent_start", { type: "before_agent_start" });
        expect(host.session.model?.contextWindow).toBe(1050000);
    }, { policy: { enabled: true } });
});

test("a persisted cap-off restores our own capped window on session start", async () => {
    await withPolicyDir(async (_directory, host) => {
        // A previous session left this policy's 500K value on the model.
        await host.emit("session_start");
        expect(host.session.model?.contextWindow).toBe(1050000);
        expect(host.writes).toHaveLength(1);
        await host.emit("input", { type: "input", text: "hi", images: [], source: "interactive" });
        expect(host.writes).toHaveLength(1);
    }, {
        policy: { enabled: false },
        initial: fakeModel({ contextWindow: 500000 }),
        catalogWindow: 1050000,
    });
});

test("cap off converges a legacy window raised above the catalog value", async () => {
    await withPolicyDir(async (_directory, host) => {
        // Legacy /extended-context left 1.05M on a 272K catalog route.
        await host.emit("session_start");
        await host.emit("input", { type: "input", text: "hi", images: [], source: "interactive" });
        await host.emit("before_agent_start", { type: "before_agent_start" });
        expect(host.session.model?.contextWindow).toBe(272000);
        expect(host.writes).toHaveLength(1);
    }, {
        policy: { enabled: false },
        initial: fakeModel({ provider: "openai-codex", id: "gpt-5.6-sol", contextWindow: 1050000 }),
        catalogWindow: 272000,
    });
});

test("cap off converges an arbitrarily stale window up to the catalog value", async () => {
    await withPolicyDir(async (_directory, host) => {
        expect(host.session.model?.contextWindow).toBe(128000);
        await host.emit("session_start");
        expect(host.session.model?.contextWindow).toBe(1050000);
        expect(host.writes).toHaveLength(1);
    }, {
        policy: { enabled: false },
        initial: fakeModel({ contextWindow: 128000 }),
        catalogWindow: 1050000,
    });
});

test("cap off follows the latest catalog window after a provider refresh", async () => {
    await withPolicyDir(async (_directory, host) => {
        await host.emit("session_start");
        expect(host.session.model?.contextWindow).toBe(CONTEXT_CAP);
        await host.command("context-cap", "off");
        expect(host.session.model?.contextWindow).toBe(1050000);
        // The provider refreshed and now reports a smaller verified window.
        host.setCatalogWindow(800000);
        await host.emit("input", { type: "input", text: "hi", images: [], source: "interactive" });
        expect(host.session.model?.contextWindow).toBe(800000);
        // And a larger one converges upward again.
        host.setCatalogWindow(1200000);
        await host.emit("input", { type: "input", text: "hi", images: [], source: "interactive" });
        expect(host.session.model?.contextWindow).toBe(1200000);
    }, { policy: { enabled: true } });
});

test("session_tree reconciles a restored branch window", async () => {
    await withPolicyDir(async (_directory, host) => {
        expect(host.handlers.get("session_tree")).toBeDefined();
        // A restored branch carries the previous session's capped window.
        host.session.model = fakeModel({ contextWindow: 500000 });
        await host.emit("session_tree");
        expect(host.session.model?.contextWindow).toBe(1050000);
        expect(host.writes).toHaveLength(1);
    }, { policy: { enabled: false } });
});

test("missing catalog metadata leaves the window untouched and reports it truthfully", async () => {
    await withPolicyDir(async (_directory, host) => {
        await host.emit("session_start");
        expect(host.session.model?.contextWindow).toBe(1050000);
        expect(host.writes).toHaveLength(0);
        await host.command("context-cap", "status");
        const message = host.notices.at(-1)?.message ?? "";
        expect(message).toContain("Catalog window unknown");
        expect(message).toContain("1,050,000");
        expect(message).toContain("left unchanged");
    }, { policy: { enabled: true }, catalogWindow: undefined });
});

test("status reports the configured cap, not a hard-coded value", async () => {
    await withPolicyDir(async (_directory, host) => {
        await host.emit("session_start");
        await host.command("context-cap", "status");
        const message = host.notices.at(-1)?.message ?? "";
        expect(message).toContain(`ON (${CONTEXT_CAP.toLocaleString("en-US")})`);
        expect(message).toContain("Provider/catalog window: 1,050,000");
        expect(message).toContain("Session window: 272,000");
        expect(message).toContain("account/runtime restrictions still apply");
    }, { policy: { enabled: true } });
});

test("rebinding preserves output, cost, and transport metadata", async () => {
    await withPolicyDir(async (_directory, host) => {
        const before = host.session.model;
        await host.emit("session_start");
        const after = host.session.model;
        assert(before && after);
        expect(after.contextWindow).toBe(CONTEXT_CAP);
        expect(after.maxTokens).toBe(before.maxTokens);
        expect(after.api).toBe(before.api);
        expect(after.baseUrl).toBe(before.baseUrl);
        expect(after.headers).toEqual(before.headers);
        expect(after.cost).toEqual(before.cost);
        expect(after.provider).toBe(before.provider);
        expect(after.id).toBe(before.id);
    }, { policy: { enabled: true } });
});

test.skipIf(process.platform === "win32")("a profile-view toggle updates the shared policy without replacing its symlink", async () => {
    const root = await mkdtemp(join(tmpdir(), "context-shared-"));
    try {
        const shared = join(root, "context-policy.json");
        await writeFile(shared, JSON.stringify({ enabled: true }));
        for (const name of ["first", "second"]) {
            const view = join(root, name);
            await mkdir(view);
            await symlink(shared, join(view, "context-policy.json"));
        }
        const first = await createHost(fakeModel({ contextWindow: 872000 }), 872000);
        await installContextPolicy(first.pi, join(root, "first"));
        await first.command("context-cap", "off");
        expect(JSON.parse(await readFile(shared, "utf8"))).toEqual({ enabled: false });
        expect((await lstat(join(root, "first/context-policy.json"))).isSymbolicLink()).toBe(true);
        const second = await createHost(fakeModel({ contextWindow: CONTEXT_CAP }), 872000);
        await installContextPolicy(second.pi, join(root, "second"));
        await second.emit("session_start");
        expect(second.session.model?.contextWindow).toBe(872000);
        await second.command("context-cap", "on");
        expect(JSON.parse(await readFile(shared, "utf8"))).toEqual({ enabled: true });
        expect((await lstat(join(root, "second/context-policy.json"))).isSymbolicLink()).toBe(true);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("command persists on/off atomically and reapplies", async () => {
    await withPolicyDir(async (directory, host) => {
        await host.emit("session_start");
        expect(host.session.model?.contextWindow).toBe(CONTEXT_CAP);
        await host.command("context-cap", "off");
        expect(host.session.model?.contextWindow).toBe(1050000);
        expect(JSON.parse(await readFile(join(directory, "context-policy.json"), "utf8")).enabled).toBe(false);
        await host.command("context-cap", "on");
        expect(host.session.model?.contextWindow).toBe(CONTEXT_CAP);
        expect(JSON.parse(await readFile(join(directory, "context-policy.json"), "utf8")).enabled).toBe(true);
        await host.command("context-cap", "wat");
        expect(host.notices.at(-1)?.message).toContain("on|off|status");
        const before = host.writes.length;
        await host.command("context-cap", "status");
        expect(host.writes).toHaveLength(before);
    }, { policy: { enabled: true } });
});

test("a rejected or throwing rebind reports once and leaves the window and policy untouched", async () => {
    for (const failMode of ["false", "throw"] as const) {
        await withPolicyDir(async (directory, host) => {
            await host.emit("session_start");
            expect(host.session.model?.contextWindow).toBe(1050000);
            expect(host.writes).toHaveLength(0);
            const errors = host.notices.filter((notice) => notice.type === "error");
            expect(errors).toHaveLength(1);
            expect(errors[0]?.message).toContain("Could not bind the effective context window");
            expect(JSON.parse(await readFile(join(directory, "context-policy.json"), "utf8")).enabled).toBe(true);
            // A no-op toggle needs no rebind, so it legitimately persists its new state.
            await host.command("context-cap", "off");
            expect(JSON.parse(await readFile(join(directory, "context-policy.json"), "utf8")).enabled).toBe(false);
        }, { policy: { enabled: true }, failMode });
    }
});

test("a toggle that needs a rebind rolls the cap back when the rebind fails", async () => {
    await withPolicyDir(async (directory, host) => {
        await host.command("context-cap", "on");
        expect(host.session.model?.contextWindow).toBe(1050000);
        expect(host.notices.filter((notice) => notice.type === "error")).toHaveLength(1);
        expect(JSON.parse(await readFile(join(directory, "context-policy.json"), "utf8")).enabled).toBe(false);
    }, { policy: { enabled: false }, failMode: "throw" });
});

test("corrupt policy is reported without silently replacing it", async () => {
    const root = await mkdtemp(join(tmpdir(), "context-invalid-"));
    try {
        await writeFile(join(root, "context-policy.json"), "corrupt");
        await assert.rejects(installContextPolicy({} as ExtensionAPI, root), /context-policy.json/);
        expect(await readFile(join(root, "context-policy.json"), "utf8")).toBe("corrupt");
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("a missing policy file means the cap is on, documented by the status text", async () => {
    await withPolicyDir(async (_directory, host) => {
        expect(host.handlers.size).toBeGreaterThan(0);
        await host.emit("session_start");
        expect(host.session.model?.contextWindow).toBe(CONTEXT_CAP);
        await host.command("context-cap", "status");
        expect(host.notices.at(-1)?.message).toContain("ON (272,000)");
    });
});

// --- /context-cap v2: any cap, remembered across off/on, shared live between sessions ---------------
test("a custom cap binds min(catalog, cap), persists {enabled, cap}, and off/on keep the remembered cap", async () => {
    await withPolicyDir(async (directory, host) => {
        await host.emit("session_start");
        await host.command("context-cap", "500k");
        expect(host.session.model?.contextWindow).toBe(500_000);
        const saved = () => JSON.parse(readFileSync(join(directory, "context-policy.json"), "utf8"));
        expect(saved()).toEqual({ enabled: true, cap: 500_000 });
        expect(host.notices.at(-1)?.message).toContain("ON (500,000)");
        await host.command("context-cap", "off");
        expect(host.session.model?.contextWindow).toBe(1_050_000);
        expect(saved()).toEqual({ enabled: false, cap: 500_000 });
        expect(host.notices.at(-1)?.message).toContain("OFF (last cap 500,000)");
        await host.command("context-cap", "on");
        expect(host.session.model?.contextWindow).toBe(500_000);
        await host.command("context-cap", "1.5m");
        expect(host.session.model?.contextWindow).toBe(1_050_000);
        expect(saved()).toEqual({ enabled: true, cap: 1_500_000 });
        await host.command("context-cap", "350,000");
        expect(host.session.model?.contextWindow).toBe(350_000);
    }, { policy: { enabled: true } });
});

test("invalid values are refused with guidance and change nothing", async () => {
    await withPolicyDir(async (directory, host) => {
        await host.emit("session_start");
        for (const value of ["5k", "20m", "1.5", "lots"]) {
            const writes = host.writes.length;
            await host.command("context-cap", value);
            expect(host.notices.at(-1)?.type).toBe("warning");
            expect(host.writes).toHaveLength(writes);
        }
        expect(JSON.parse(readFileSync(join(directory, "context-policy.json"), "utf8"))).toEqual({ enabled: true });
    }, { policy: { enabled: true } });
});

test("a v1 policy file means the 272K default; an out-of-range saved cap is refused, not replaced", async () => {
    await withPolicyDir(async (_directory, host) => {
        await host.emit("session_start");
        expect(host.session.model?.contextWindow).toBe(CONTEXT_CAP);
    }, { policy: { enabled: true } });
    const root = await mkdtemp(join(tmpdir(), "context-badcap-"));
    try {
        await writeFile(join(root, "context-policy.json"), JSON.stringify({ enabled: true, cap: 5 }));
        await assert.rejects(installContextPolicy({} as ExtensionAPI, root), /context-policy.json/);
        expect(JSON.parse(await readFile(join(root, "context-policy.json"), "utf8"))).toEqual({ enabled: true, cap: 5 });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("another session's change becomes the default for the next session start, not a live resize", async () => {
    const root = await mkdtemp(join(tmpdir(), "context-live-"));
    try {
        await writeFile(join(root, "context-policy.json"), JSON.stringify({ enabled: true }));
        const first = await createHost(fakeModel(), 1_050_000);
        const second = await createHost(fakeModel(), 1_050_000);
        await installContextPolicy(first.pi, root);
        await installContextPolicy(second.pi, root);
        await first.emit("session_start");
        await second.emit("session_start");
        expect(second.session.model?.contextWindow).toBe(CONTEXT_CAP);
        await new Promise((resolve) => setTimeout(resolve, 20));
        await first.command("context-cap", "800k");
        await second.emit("input", { type: "input", text: "hi", images: [], source: "interactive" });
        expect(second.session.model?.contextWindow).toBe(CONTEXT_CAP);
        await second.command("context-cap", "status");
        expect(second.notices.at(-1)?.message).toContain("Default for new sessions: ON (800,000)");
        await second.emit("session_start");
        expect(second.session.model?.contextWindow).toBe(800_000);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("Tab completion previews every preset on the selected model and marks the current one", async () => {
    await withPolicyDir(async (_directory, host) => {
        await host.emit("session_start");
        const all = host.complete("context-cap", "") as Array<{ value: string; label: string; description: string }>;
        const byValue = new Map(all.map((item) => [item.value, item]));
        expect(byValue.get("272k")?.label).toBe("● 272K");
        expect(byValue.get("500k")?.description).toContain("→ 500K · 48% of 1.05M catalog");
        expect(byValue.get("none")?.description).toContain("→ 1.05M (full catalog)");
        expect(byValue.get("128k")?.description).toContain("→ 128K");
        expect([...byValue.keys()]).toEqual(expect.arrayContaining(["status", "on", "off"]));
        const typed = (host.complete("context-cap", "6") as Array<{ value: string }>).map((item) => item.value);
        expect(typed).toEqual(["60k", "600k", "6m"]);
        const bad = host.complete("context-cap", "xyz") as Array<{ description: string }>;
        expect(bad[0]?.description).toContain("Enter a token count");
    }, { policy: { enabled: true } });
});

test("without a TUI, /context-cap with no arguments reports status instead of opening the board", async () => {
    await withPolicyDir(async (_directory, host) => {
        await host.emit("session_start");
        await host.command("context-cap", "");
        expect(host.notices.at(-1)?.message).toContain("Context cap (this session): ON (272,000)");
    }, { policy: { enabled: true } });
});

test("a context rebind keeps the session's thinking level (Pi's setModel would reset it to the default)", async () => {
    await withPolicyDir(async (_directory, host) => {
        host.session.thinking = "xhigh";
        await host.emit("session_start", { type: "session_start" });
        expect(host.writes).toHaveLength(1);
        expect(host.session.model?.contextWindow).toBe(272000);
        expect(host.session.thinking).toBe("xhigh");
    }, { initial: fakeModel({ contextWindow: 524288 }), catalogWindow: 524288 });
});

// 2026-12-11: one session saved a 1M cap, every later session started at 1M, then a 500K set elsewhere resized
// the first session on its next message (overflow, compaction). The file is now only the new-session default.
test("a running session keeps its window when another session changes the shared default", async () => {
    const root = await mkdtemp(join(tmpdir(), "context-session-"));
    try {
        await writeFile(join(root, "context-policy.json"), JSON.stringify({ enabled: true, cap: 1000000 }));
        const first = await createHost(fakeModel({ contextWindow: 1050000 }), 1050000);
        await installContextPolicy(first.pi, root);
        await first.emit("session_start");
        expect(first.session.model?.contextWindow).toBe(1000000);
        const second = await createHost(fakeModel({ contextWindow: 1050000 }), 1050000);
        await installContextPolicy(second.pi, root);
        await second.emit("session_start");
        await second.command("context-cap", "500k");
        expect(second.session.model?.contextWindow).toBe(500000);
        expect(JSON.parse(await readFile(join(root, "context-policy.json"), "utf8"))).toEqual({ enabled: true, cap: 500000 });
        // The first session is not resized behind its back...
        await first.emit("input", { type: "input", text: "hi", images: [], source: "interactive" });
        await first.emit("before_agent_start", { type: "before_agent_start" });
        expect(first.session.model?.contextWindow).toBe(1000000);
        // ...and a session that starts now takes the new default.
        const third = await createHost(fakeModel({ contextWindow: 1050000 }), 1050000);
        await installContextPolicy(third.pi, root);
        await third.emit("session_start");
        expect(third.session.model?.contextWindow).toBe(500000);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("a session's own /context-cap choice is recorded and restored on resume, ahead of the default", async () => {
    const root = await mkdtemp(join(tmpdir(), "context-resume-"));
    try {
        await writeFile(join(root, "context-policy.json"), JSON.stringify({ enabled: true, cap: 500000 }));
        const first = await createHost(fakeModel({ contextWindow: 1050000 }), 1050000);
        await installContextPolicy(first.pi, root);
        await first.emit("session_start");
        await first.command("context-cap", "600k");
        expect(first.entries.at(-1)).toEqual({ type: "custom", customType: "context-cap", data: { enabled: true, cap: 600000 } });
        // Another session moves the default; resuming the first session restores its own 600K.
        await writeFile(join(root, "context-policy.json"), JSON.stringify({ enabled: true, cap: 1000000 }));
        const resumed = await createHost(fakeModel({ contextWindow: 1050000 }), 1050000, "none", [...first.entries]);
        await installContextPolicy(resumed.pi, root);
        await resumed.emit("session_start");
        expect(resumed.session.model?.contextWindow).toBe(600000);
        // Malformed entries are ignored in favour of the default.
        const odd = await createHost(fakeModel({ contextWindow: 1050000 }), 1050000, "none", [{ type: "custom", customType: "context-cap", data: { cap: "big" } }]);
        await installContextPolicy(odd.pi, root);
        await odd.emit("session_start");
        expect(odd.session.model?.contextWindow).toBe(1000000);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

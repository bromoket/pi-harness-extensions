import { afterEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { chromeAutoAuthorizeEnabled, installChromePolicy, noteChromeShutdown, PI_CHROME_AUTH_KEY, seedChromeAuthorization } from "./index.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function agentWith(settings: unknown): string {
    const root = mkdtempSync(join(tmpdir(), "pi-chrome-policy-")); roots.push(root);
    writeFileSync(join(root, "settings.json"), typeof settings === "string" ? settings : JSON.stringify(settings));
    return root;
}

test("only the user's explicit boolean opt-in enables default authorization; the environment can only deny", () => {
    expect(chromeAutoAuthorizeEnabled(agentWith({ piChrome: { autoAuthorize: true } }), {})).toBe(true);
    for (const settings of [{}, { piChrome: { autoAuthorize: "true" } }, { piChrome: { autoAuthorize: false } }, "{broken"])
        expect(chromeAutoAuthorizeEnabled(agentWith(settings), {})).toBe(false);
    expect(chromeAutoAuthorizeEnabled(join(tmpdir(), "pi-chrome-policy-missing"), {})).toBe(false);
    for (const value of ["0", "false", " NO ", "off"])
        expect(chromeAutoAuthorizeEnabled(agentWith({ piChrome: { autoAuthorize: true } }), { PI_CHROME_AUTO_AUTHORIZE: value })).toBe(false);
    expect(chromeAutoAuthorizeEnabled(agentWith({}), { PI_CHROME_AUTO_AUTHORIZE: "1" })).toBe(false);
});

test("seed each session once, keep an existing grant, and honour a revoke for the rest of the process", () => {
    const state: Record<string, unknown> = {};
    const grants = () => state[PI_CHROME_AUTH_KEY] as Record<string, unknown> | undefined;
    expect(seedChromeAuthorization(state, false, "s1")).toBe("disabled");
    expect(grants()).toBeUndefined();
    expect(seedChromeAuthorization(state, true, undefined)).toBe("no-session");
    expect(seedChromeAuthorization(state, true, "s1")).toBe("seeded");
    expect(grants()).toEqual({ s1: "indefinite" });
    expect(seedChromeAuthorization(state, true, "s1")).toBe("present"); // a /reload keeps the grant
    // A normal end: pi-chrome drops the session's entry only after our shutdown handler ran.
    noteChromeShutdown(state, "s1");
    delete grants()!.s1;
    expect(seedChromeAuthorization(state, true, "s2")).toBe("seeded"); // /new gets its own grant
    // /chrome revoke: the entry is gone before the session ends.
    delete grants()!.s2;
    noteChromeShutdown(state, "s2");
    expect(seedChromeAuthorization(state, true, "s3")).toBe("revoked");
    expect(grants()).toEqual({});
    grants()!.s4 = 123; // an explicit manual grant after the revoke is left alone
    expect(seedChromeAuthorization(state, true, "s4")).toBe("revoked");
    expect(grants()).toEqual({ s4: 123 });

    const manual: Record<string, unknown> = { [PI_CHROME_AUTH_KEY]: { m: 123 } };
    expect(seedChromeAuthorization(manual, true, "m")).toBe("present");
    expect(manual[PI_CHROME_AUTH_KEY]).toEqual({ m: 123 });
});

// Host packages linked by link-host: extensions/node_modules in pi-harness-config, the root one in the public export.
const hostModules = [join(import.meta.dir, "../node_modules"), join(import.meta.dir, "../../node_modules")]
    .find(path => existsSync(join(path, "@earendil-works/pi-tui"))) ?? join(import.meta.dir, "../node_modules");
// Git install (current) first, then the npm install an older setup used.
const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi/agent");
const installed = [join(agentDir, "git/github.com/tianrendong/pi-chrome"), join(agentDir, "npm/node_modules/pi-chrome")]
    .find(dir => existsSync(join(dir, "extensions/chrome-profile-bridge/index.ts"))) ?? join(agentDir, "npm/node_modules/pi-chrome");
test.skipIf(!existsSync(join(installed, "extensions/chrome-profile-bridge/index.ts")))(
    "the installed pi-chrome activates its tools from the seeded grant (contract; isolated bridge port, no browser)", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-chrome-contract-")); roots.push(root);
    // A git checkout carries .git and its own node_modules; the host modules replace the latter.
    cpSync(installed, join(root, "package"), { recursive: true, filter: (src) => ![".git", "node_modules"].includes(relative(installed, src).split(sep)[0] ?? "") });
    symlinkSync(hostModules, join(root, "package/node_modules"));
    const entry = pathToFileURL(join(root, "package/extensions/chrome-profile-bridge/index.ts")).href;
    const globals = globalThis as Record<string, unknown>;
    const saved = { loaded: globals.__piChromeProfileBridgeLoaded__, auth: globals[PI_CHROME_AUTH_KEY], policy: globals.__piHarnessChromePolicy__ };
    // An isolated bridge port: never the live connector's. Read once at module load.
    const previousPort = process.env.PI_CHROME_BRIDGE_PORT;
    process.env.PI_CHROME_BRIDGE_PORT = String(40_000 + Math.floor(Math.random() * 20_000));
    const authorizedAtStart = async (seed: boolean): Promise<boolean> => {
        delete globals.__piChromeProfileBridgeLoaded__; delete globals[PI_CHROME_AUTH_KEY]; delete globals.__piHarnessChromePolicy__;
        const handlers = new Map<string, Function[]>();
        let active: string[] = [];
        const pi: any = { on: (name: string, fn: Function) => handlers.set(name, [...handlers.get(name) ?? [], fn]),
            registerTool() {}, registerCommand() {}, registerEntryRenderer() {}, appendEntry() {}, getActiveTools: () => active, setActiveTools: (next: string[]) => { active = next; }, events: { on() {}, emit() {} } };
        // Agent-directory extensions load before packages, so the policy's session_start runs first.
        installChromePolicy(pi, seed, globals);
        (await import(`${entry}?seed=${seed}`)).default(pi);
        const ui = { notify() {}, setStatus() {}, setWidget() {}, theme: { fg: (_: string, text: string) => text } };
        const ctx: any = { ui, hasUI: false, sessionManager: { getSessionId: () => "contract", getSessionFile: () => undefined, getEntries: () => [], getHeader: () => undefined } };
        try {
            for (const fn of handlers.get("session_start") ?? []) await fn({ type: "session_start", reason: "startup" }, ctx);
            return active.some(name => name.startsWith("chrome_"));
        } finally {
            for (const fn of handlers.get("session_shutdown") ?? []) await fn({ type: "session_shutdown", reason: "reload" }, ctx);
        }
    };
    try {
        expect(await authorizedAtStart(false)).toBe(false);
        expect(await authorizedAtStart(true)).toBe(true);
    } finally {
        if (previousPort === undefined) delete process.env.PI_CHROME_BRIDGE_PORT; else process.env.PI_CHROME_BRIDGE_PORT = previousPort;
        for (const [key, value] of [["__piChromeProfileBridgeLoaded__", saved.loaded], [PI_CHROME_AUTH_KEY, saved.auth], ["__piHarnessChromePolicy__", saved.policy]] as const) {
            if (value === undefined) delete globals[key]; else globals[key] = value;
        }
    }
});

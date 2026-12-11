import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKittyClient, findKittenExecutable } from "./kitten.ts";
import { createKittyInspectorPlugin } from "./plugin.ts";
import { bindingPath, readKittyInspectorBinding, writeKittyInspectorBinding } from "./binding.ts";
import { installKittyInspector } from "./index.ts";
import { INSPECTOR_REGISTER_EVENT } from "./types.ts";
import type { InspectorContext, InspectorLaunch, InspectorRegistrationRequest } from "./types.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// kitty has no native Windows build; the inspector is for Linux and macOS.
const NO_KITTY = process.platform === "win32";

/**
 * The stub is a real executable on PATH, so every test exercises the same
 * spawn path production uses: argv goes through the kernel unchanged, and a
 * wrong flag or a lost argument cannot be hidden by an in-process fake.
 */
const STUB = `#!/bin/sh
log="$KITTY_FAKE_LOG"
if [ -n "$log" ]; then
  {
    printf 'CALL %s\\n' "$#"
    for a in "$@"; do printf 'ARG %s\\n' "$a"; done
  } >> "$log"
fi
if [ -n "$KITTY_FAKE_SLEEP" ]; then sleep "$KITTY_FAKE_SLEEP"; fi
if [ -n "$KITTY_FAKE_STDERR" ]; then printf '%s\\n' "$KITTY_FAKE_STDERR" >&2; fi
if [ -n "$KITTY_FAKE_EXIT" ]; then exit "$KITTY_FAKE_EXIT"; fi
case " $* " in
  *" ls "*) if [ -n "$KITTY_FAKE_LS_FILE" ]; then cat "$KITTY_FAKE_LS_FILE"; fi ;;
  *" launch "*) printf '%s\\n' "\${KITTY_FAKE_LAUNCH_ID:-7}" ;;
esac
exit 0
`;

let workspace = "";
let binDir = "";

beforeAll(() => {
    workspace = mkdtempSync(join(tmpdir(), "pi-kitty-inspector-"));
    binDir = join(workspace, "bin");
    mkdirSync(binDir, { recursive: true });
    const stub = join(binDir, "kitten");
    writeFileSync(stub, STUB, "utf8");
    chmodSync(stub, 0o755);
});

afterAll(() => {
    if (workspace) rmSync(workspace, { recursive: true, force: true });
});

let caseDir = "";
beforeEach(() => {
    caseDir = mkdtempSync(join(workspace, "case-"));
});

function env(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
    const base: NodeJS.ProcessEnv = {
        PATH: `${binDir}:/usr/bin:/bin`,
        KITTY_WINDOW_ID: "1",
        KITTY_PID: "4242",
        KITTY_LISTEN_ON: "unix:/tmp/kitty-stub",
        KITTY_FAKE_LOG: join(caseDir, "calls.log"),
    };
    const merged: NodeJS.ProcessEnv = { ...base, ...overrides };
    for (const [key, value] of Object.entries(merged)) {
        if (value === undefined) delete merged[key];
    }
    return merged;
}

function lsFile(windows: Array<{ id: number; userVars?: Record<string, string>; omitUserVars?: boolean }>, name = "ls.json"): string {
    const tree = [
        {
            id: 1,
            tabs: [
                {
                    id: 1,
                    title: "tab",
                    windows: windows.map((window) => ({
                        id: window.id,
                        title: "window",
                        ...(window.userVars !== undefined && window.omitUserVars !== true ? { user_vars: window.userVars } : {}),
                    })),
                },
            ],
        },
    ];
    const path = join(caseDir, name);
    writeFileSync(path, JSON.stringify(tree), "utf8");
    return path;
}

function calls(): string[][] {
    const logPath = join(caseDir, "calls.log");
    if (!existsSync(logPath)) return [];
    const parsed: string[][] = [];
    let current: string[] | undefined;
    for (const line of readFileSync(logPath, "utf8").split("\n")) {
        if (line.startsWith("CALL ")) {
            current = [];
            parsed.push(current);
            continue;
        }
        if (line.startsWith("ARG") && current) current.push(line.slice(4));
    }
    return parsed;
}

function context(options: {
    env: NodeJS.ProcessEnv;
    asyncDir?: string;
    index?: number;
    cwd?: string;
    state?: string;
    signal?: AbortSignal;
}): InspectorContext {
    return {
        cwd: options.cwd ?? caseDir,
        env: options.env,
        ...(options.signal ? { signal: options.signal } : {}),
        now: () => new Date("2026-01-02T03:04:05.000Z"),
        target: {
            runId: "run-alpha",
            asyncDir: options.asyncDir ?? join(caseDir, "async"),
            ...(options.index === undefined ? {} : { index: options.index }),
            status: { cwd: options.cwd ?? "/tmp/work", state: options.state ?? "running" },
        },
    };
}

function launch(overrides: Partial<InspectorLaunch> = {}): InspectorLaunch {
    return {
        executable: "/home/user/.pi/agent/npm/node_modules/pi-subagents/bundle/index.js",
        argv: ["--target", "/tmp/async/run-alpha", "--index", "0", "--allow-steer", "--allow-stop", "--session-root", "/tmp/root with space"],
        displayCommand: "node bundle/index.js --target /tmp/async/run-alpha",
        allowSteer: true,
        allowStop: true,
        sessionRoots: ["/tmp/root with space"],
        ...overrides,
    };
}

function plugin(deps: Parameters<typeof createKittyInspectorPlugin>[0] = {}) {
    return createKittyInspectorPlugin(deps);
}

describe.skipIf(NO_KITTY)("findKittenExecutable", () => {
    test("finds kitten on PATH", () => {
        expect(findKittenExecutable(env())).toBe(join(binDir, "kitten"));
    });

    test("PI_KITTY_BIN wins and must be executable", () => {
        const explicit = join(caseDir, "kitten-custom");
        writeFileSync(explicit, STUB, "utf8");
        chmodSync(explicit, 0o755);
        expect(findKittenExecutable(env({ PI_KITTY_BIN: explicit }))).toBe(explicit);

        const notExecutable = join(caseDir, "kitten-plain");
        writeFileSync(notExecutable, STUB, "utf8");
        chmodSync(notExecutable, 0o644);
        expect(findKittenExecutable(env({ PI_KITTY_BIN: notExecutable }))).toBeUndefined();
    });

    test("returns undefined when PATH has no kitten", () => {
        const empty = join(caseDir, "empty-path");
        mkdirSync(empty, { recursive: true });
        expect(findKittenExecutable(env({ PATH: empty }))).toBeUndefined();
    });
});

describe.skipIf(NO_KITTY)("available", () => {
    const instantiate = () => plugin();

    test("requires KITTY_WINDOW_ID", async () => {
        expect(await instantiate().available(context({ env: env({ KITTY_WINDOW_ID: undefined }) }))).toBe(false);
    });

    test("requires KITTY_LISTEN_ON so no tty fallback is possible", async () => {
        expect(await instantiate().available(context({ env: env({ KITTY_LISTEN_ON: undefined }) }))).toBe(false);
    });

    test("requires the kitten executable", async () => {
        const empty = join(caseDir, "empty-path");
        mkdirSync(empty, { recursive: true });
        expect(await instantiate().available(context({ env: env({ PATH: empty }) }))).toBe(false);
    });

    test("is available inside kitty with remote control and kitten present", async () => {
        expect(await instantiate().available(context({ env: env() }))).toBe(true);
    });

    test("is never available on win32", async () => {
        expect(await plugin({ platform: "win32" }).available(context({ env: env() }))).toBe(false);
    });
});

describe.skipIf(NO_KITTY)("open", () => {
    test("passes the exact argv through kitty launch without shell interpolation", async () => {
        const ctx = context({ env: env() });
        const tricky = launch({
            executable: "/opt/pi with space/bin/runner",
            argv: ["--target", "/tmp/a b/run", "--label", "it's $HOME `x`; rm -rf /", "--empty", "", "--glob", "*"],
        });
        const response = await plugin().open(ctx, tricky, {});
        expect(response.isError).toBeUndefined();
        expect(response.content[0]?.text).toContain("Opened read-only kitty inspector window 7");

        const [call] = calls();
        expect(call).toEqual([
            "@",
            "--to",
            "unix:/tmp/kitty-stub",
            "launch",
            "--type=window",
            "--location=vsplit",
            "--cwd=/tmp/work",
            "--title=Pi inspector run-alpha",
            "--var=pi_inspector=pi-subagents-run-alpha-0",
            "--keep-focus",
            "--",
            "/opt/pi with space/bin/runner",
            "--target",
            "/tmp/a b/run",
            "--label",
            "it's $HOME `x`; rm -rf /",
            "--empty",
            "",
            "--glob",
            "*",
        ]);
    });

    test("focus omits --keep-focus and keep-focus is the default", async () => {
        await plugin().open(context({ env: env() }), launch(), { focus: true });
        expect(calls()[0]).not.toContain("--keep-focus");

        rmSync(join(caseDir, "calls.log"));
        await plugin().open(
            context({ env: env(), asyncDir: join(caseDir, "async-2") }),
            launch(),
            {},
        );
        expect(calls()[0]).toContain("--keep-focus");
    });

    test("records a binding with the window id, owner marker and kitty pid", async () => {
        const ctx = context({ env: env(), index: 2 });
        await plugin().open(ctx, launch(), {});
        const binding = readKittyInspectorBinding(ctx.target.asyncDir, 2);
        expect(binding?.windowId).toBe(7);
        expect(binding?.userVar).toBe("pi-subagents-run-alpha-2");
        expect(binding?.kittyPid).toBe("4242");
        expect(binding?.runId).toBe("run-alpha");
        expect(binding?.childIndex).toBe(2);
        expect(binding?.openedAt).toBe("2026-01-02T03:04:05.000Z");
        expect(bindingPath(ctx.target.asyncDir, 2).endsWith("inspectors/kitty-2.json")).toBe(true);
    });

    test("reuses a live binding and only focuses it", async () => {
        const ctx = context({ env: env({ KITTY_FAKE_LS_FILE: "" }) });
        await plugin().open(ctx, launch(), {});
        rmSync(join(caseDir, "calls.log"));

        writeKittyInspectorBinding(ctx.target.asyncDir, undefined, {
            schemaVersion: 1,
            kind: "kitty-inspector",
            runId: "run-alpha",
            asyncDir: ctx.target.asyncDir,
            windowId: 7,
            userVar: "pi-subagents-run-alpha-0",
            openedAt: "2026-01-02T03:04:05.000Z",
            command: "cmd",
        });
        const live = env({ KITTY_FAKE_LS_FILE: lsFile([{ id: 7, userVars: { pi_inspector: "pi-subagents-run-alpha-0" } }]) });
        const again = context({ env: live, asyncDir: ctx.target.asyncDir });
        const response = await plugin().open(again, launch(), { focus: true });
        expect(response.isError).toBeUndefined();
        expect(response.content[0]?.text).toContain("already open");
        const issued = calls();
        expect(issued.filter((call) => call.includes("launch"))).toHaveLength(0);
        expect(issued.at(-1)).toEqual(["@", "--to", "unix:/tmp/kitty-stub", "focus-window", "--match", "id:7"]);
    });

    test("reports a launch failure as an error and writes no binding", async () => {
        const ctx = context({ env: env({ KITTY_FAKE_EXIT: "3", KITTY_FAKE_STDERR: "Remote control is disabled" }) });
        const response = await plugin().open(ctx, launch(), {});
        expect(response.isError).toBe(true);
        expect(response.content[0]?.text).toContain("KITTY_UNAVAILABLE");
        expect(response.content[0]?.text).toContain("Remote control is disabled");
        expect(readKittyInspectorBinding(ctx.target.asyncDir)).toBeUndefined();
    });

    test("reports a launch timeout instead of hanging", async () => {
        // `open` passes its own per-call deadline, so clamp it rather than relying on the client default.
        const slow = plugin({
            createClient: (bin, clientEnv) => {
                const client = createKittyClient({ bin, env: clientEnv });
                return { run: (args, options = {}) => client.run(args, { ...options, timeoutMs: 150 }) };
            },
        });
        const response = await slow.open(context({ env: env({ KITTY_FAKE_SLEEP: "2" }) }), launch(), {});
        expect(response.isError).toBe(true);
        expect(response.content[0]?.text).toContain("TIMEOUT");
    });

    test("rejects a malformed inspector launch command", async () => {
        const response = await plugin().open(context({ env: env() }), launch({ executable: "" }), {});
        expect(response.isError).toBe(true);
        expect(calls()).toHaveLength(0);
    });

    test("rejects a launch that returns no window id", async () => {
        const response = await plugin().open(context({ env: env({ KITTY_FAKE_LAUNCH_ID: "not-a-number" }) }), launch(), {});
        expect(response.isError).toBe(true);
        expect(response.content[0]?.text).toContain("no window id");
    });
});

describe.skipIf(NO_KITTY)("status and close", () => {
    async function openThen(lsWindows: Parameters<typeof lsFile>[0], omitUserVars = false) {
        const ctx = context({ env: env() });
        await plugin().open(ctx, launch(), {});
        const listing = join(caseDir, "ls-status.json");
        writeFileSync(
            listing,
            JSON.stringify([
                {
                    id: 1,
                    tabs: [
                        {
                            id: 1,
                            windows: lsWindows.map((window) => ({
                                id: window.id,
                                ...(window.userVars === undefined || omitUserVars ? {} : { user_vars: window.userVars }),
                            })),
                        },
                    ],
                },
            ]),
            "utf8",
        );
        const bound = context({ env: env({ KITTY_FAKE_LS_FILE: listing }), asyncDir: ctx.target.asyncDir });
        rmSync(join(caseDir, "calls.log"));
        return bound;
    }

    test("owns reports the recorded binding", async () => {
        const ctx = context({ env: env() });
        const instance = plugin();
        expect(instance.owns(ctx)).toBe(false);
        await instance.open(ctx, launch(), {});
        expect(instance.owns(ctx)).toBe(true);
    });

    test("status reports an open window and close closes exactly that window", async () => {
        const ctx = await openThen([{ id: 7, userVars: { pi_inspector: "pi-subagents-run-alpha-0" } }]);
        const instance = plugin();
        const statusResponse = await instance.status!(ctx);
        expect(statusResponse.content[0]?.text).toContain("window 7 is open");

        const closeResponse = await instance.close!(ctx);
        expect(closeResponse.isError).toBeUndefined();
        expect(closeResponse.content[0]?.text).toContain("Closed kitty inspector window 7");
        expect(calls().at(-1)).toEqual(["@", "--to", "unix:/tmp/kitty-stub", "close-window", "--match", "id:7"]);
        expect(readKittyInspectorBinding(ctx.target.asyncDir)).toBeUndefined();
    });

    test("a vanished window is reported and its binding dropped without closing anything", async () => {
        const ctx = await openThen([{ id: 9, userVars: { pi_inspector: "pi-subagents-run-alpha-0" } }]);
        const instance = plugin();
        expect((await instance.status!(ctx)).content[0]?.text).toContain("no longer exists");
        const closeResponse = await instance.close!(ctx);
        expect(closeResponse.content[0]?.text).toContain("no longer exists");
        expect(calls().filter((call) => call.includes("close-window"))).toHaveLength(0);
        expect(readKittyInspectorBinding(ctx.target.asyncDir)).toBeUndefined();
    });

    test("refuses to close a window whose owner marker is missing", async () => {
        const ctx = await openThen([{ id: 7, userVars: { pi_inspector: "someone-else" } }]);
        const instance = plugin();
        expect((await instance.status!(ctx)).content[0]?.text).toContain("does not carry this run's inspector marker");
        const closeResponse = await instance.close!(ctx);
        expect(closeResponse.isError).toBeUndefined();
        expect(closeResponse.content[0]?.text).toContain("without closing the window");
        expect(calls().filter((call) => call.includes("close-window"))).toHaveLength(0);
        expect(readKittyInspectorBinding(ctx.target.asyncDir)).toBeUndefined();
    });

    test("closes a window kitty reports without user_vars (older kitty output)", async () => {
        const ctx = await openThen([{ id: 7 }], true);
        const closeResponse = await plugin().close!(ctx);
        expect(closeResponse.isError).toBeUndefined();
        expect(calls().at(-1)).toContain("close-window");
    });

    test("status without a binding is explicit and read-only", async () => {
        const response = await plugin().status!(context({ env: env() }));
        expect(response.content[0]?.text).toContain("No kitty inspector binding exists");
        expect(calls()).toHaveLength(0);
    });

    test("close after a kitty restart refuses to touch a foreign window", async () => {
        const ctx = await openThen([{ id: 7, userVars: { pi_inspector: "pi-subagents-run-alpha-0" } }]);
        // A different kitty instance cannot own this binding even with the same window id.
        const foreign = context({
            env: env({
                KITTY_PID: "9999",
                KITTY_FAKE_LS_FILE: lsFile([{ id: 7, userVars: { pi_inspector: "pi-subagents-run-alpha-0" } }], "ls-restart.json"),
            }),
            asyncDir: ctx.target.asyncDir,
        });
        const closeResponse = await plugin().close!(foreign);
        expect(closeResponse.content[0]?.text).toContain("kitty instance changed");
        expect(calls().filter((call) => call.includes("close-window"))).toHaveLength(0);
    });
});

describe("registration", () => {
    function fakeHost(behaviour: "accept" | "silent" | "reject") {
        const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
        const requests: InspectorRegistrationRequest[] = [];
        const notices: string[] = [];
        let disposals = 0;
        const host = {
            on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
                handlers.set(name, handler);
                return () => {};
            },
            events: {
                on: () => () => {},
                emit: (channel: string, data: unknown) => {
                    if (channel !== INSPECTOR_REGISTER_EVENT) return;
                    const request = data as InspectorRegistrationRequest;
                    requests.push(request);
                    if (behaviour === "accept") {
                        request.result = { ok: true, registration: { dispose: () => { disposals += 1; } } };
                    } else if (behaviour === "reject") {
                        request.result = { ok: false, error: new Error("Inspector plugin 'kitty' is already registered.") };
                    }
                },
            },
        };
        const ctx = { ui: { notify: (message: string) => { notices.push(message); } } };
        return {
            host: host as unknown as ExtensionAPI,
            ctx,
            requests,
            notices,
            disposals: () => disposals,
            emit: async (event: string) => {
                await handlers.get(event)?.( {}, ctx);
            },
        };
    }

    test("emits the documented registration envelope and disposes on shutdown", async () => {
        const fake = fakeHost("accept");
        installKittyInspector(fake.host);
        await fake.emit("session_start");

        expect(fake.requests).toHaveLength(1);
        const [request] = fake.requests;
        expect(request?.version).toBe(1);
        expect(request?.plugin.name).toBe("kitty");
        expect(typeof request?.plugin.available).toBe("function");
        expect(typeof request?.plugin.open).toBe("function");
        expect(request?.result?.ok).toBe(true);

        await fake.emit("session_start");
        expect(fake.requests).toHaveLength(2);
        expect(fake.disposals()).toBe(1);

        await fake.emit("session_shutdown");
        expect(fake.disposals()).toBe(2);
        expect(fake.notices).toEqual([]);
    });

    test("stays silent when pi-subagents is not loaded", async () => {
        const fake = fakeHost("silent");
        installKittyInspector(fake.host);
        await fake.emit("session_start");
        expect(fake.requests).toHaveLength(1);
        expect(fake.requests[0]?.result).toBeUndefined();
        expect(fake.notices).toEqual([]);
    });

    test("warns once when pi-subagents rejects the registration", async () => {
        const fake = fakeHost("reject");
        installKittyInspector(fake.host);
        await fake.emit("session_start");
        await fake.emit("session_start");
        expect(fake.notices).toHaveLength(1);
        expect(fake.notices[0]).toContain("already registered");
    });
});

import type { KittyClient, KittyError } from "./kitten.ts";
import {
    OWNER_VAR,
    bindingPath,
    ownerTag,
    readKittyInspectorBindingForTarget,
    removeKittyInspectorBinding,
    writeKittyInspectorBinding,
    type KittyInspectorBinding,
} from "./binding.ts";
import type { InspectorContext, InspectorLaunch, InspectorToolResult } from "./types.ts";

const LS_TIMEOUT_MS = 10_000;
const LAUNCH_TIMEOUT_MS = 15_000;
const FOCUS_TIMEOUT_MS = 5_000;
const CLOSE_TIMEOUT_MS = 10_000;

export function result(text: string, isError = false): InspectorToolResult {
    return {
        content: [{ type: "text", text }],
        details: { mode: "management", results: [] },
        ...(isError ? { isError: true } : {}),
    };
}

function errorText(error: KittyError): string {
    return `kitty inspector error (${error.code}): ${error.message}`;
}

/** `kitten @` remote prefix; `--to` is only omitted when kitty exposes no address. */
function remote(args: string[], env: NodeJS.ProcessEnv): string[] {
    const address = env.KITTY_LISTEN_ON?.trim();
    return address ? ["@", "--to", address, ...args] : ["@", ...args];
}

type Probe =
    | { state: "alive"; windowId: number }
    | { state: "gone" }
    | { state: "stale"; reason: string }
    | { state: "error"; error: KittyError };

interface WindowRecord {
    record: Record<string, unknown>;
    /** kitty reports `user_vars` only when a window has any; absence is not proof of foreign ownership. */
    userVars: Record<string, unknown> | undefined;
}

function collectWindows(node: unknown, found: WindowRecord[], id: number): void {
    if (!Array.isArray(node)) return;
    for (const osWindow of node) {
        if (!osWindow || typeof osWindow !== "object") continue;
        const tabs = (osWindow as { tabs?: unknown }).tabs;
        if (!Array.isArray(tabs)) continue;
        for (const tab of tabs) {
            if (!tab || typeof tab !== "object") continue;
            const windows = (tab as { windows?: unknown }).windows;
            if (!Array.isArray(windows)) continue;
            for (const window of windows) {
                if (!window || typeof window !== "object") continue;
                const record = window as Record<string, unknown>;
                if (record.id !== id) continue;
                const vars = record.user_vars;
                found.push({
                    record,
                    userVars: vars && typeof vars === "object" && !Array.isArray(vars) ? (vars as Record<string, unknown>) : undefined,
                });
            }
        }
    }
}

/**
 * Confirm the binding still owns a live kitty window.
 *
 * kitty window ids are per-instance and monotonically increasing, so an id can
 * only be reused after kitty restarts — which also kills this Pi process. The
 * ownership marker is therefore a second, cheap check: when kitty returns the
 * window's `user_vars`, a missing or different marker means the window is not
 * ours and must never be closed.
 */
async function probeWindow(client: KittyClient, binding: KittyInspectorBinding, context: InspectorContext): Promise<Probe> {
    const listed = await client.run(remote(["ls"], context.env), { timeoutMs: LS_TIMEOUT_MS, signal: context.signal });
    if (!listed.ok) {
        if (listed.error.code === "NO_MATCH" || listed.error.code === "WINDOW_GONE") return { state: "gone" };
        return { state: "error", error: listed.error };
    }
    let tree: unknown;
    try {
        tree = JSON.parse(listed.data);
    } catch {
        return { state: "error", error: { code: "KITTY_ERROR", message: "kitten returned unparsable JSON from ls." } };
    }
    const matches: WindowRecord[] = [];
    collectWindows(tree, matches, binding.windowId);
    if (matches.length === 0) return { state: "gone" };
    const [match] = matches;
    const marker = match?.userVars?.[OWNER_VAR];
    if (match?.userVars !== undefined && marker !== binding.userVar) {
        return { state: "stale", reason: `window ${binding.windowId} does not carry this run's inspector marker` };
    }
    const currentPid = context.env.KITTY_PID?.trim();
    if (binding.kittyPid && currentPid && binding.kittyPid !== currentPid) {
        return { state: "stale", reason: `kitty instance changed (${binding.kittyPid} -> ${currentPid})` };
    }
    return { state: "alive", windowId: binding.windowId };
}

/** Strip control characters so a run id can never inject a title or a kitty search expression. */
function inspectorTitle(runId: string, index: number | undefined): string {
    const shortId = runId.replace(/[^\w.-]/gu, "").slice(0, 12) || "run";
    return `Pi inspector ${shortId}${index === undefined ? "" : ` child ${index}`}`.slice(0, 80);
}

async function closeWindow(client: KittyClient, windowId: number, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<KittyError | undefined> {
    const closed = await client.run(remote(["close-window", "--match", `id:${windowId}`], env), {
        timeoutMs: CLOSE_TIMEOUT_MS,
        ...(signal ? { signal } : {}),
    });
    if (closed.ok || closed.error.code === "NO_MATCH" || closed.error.code === "WINDOW_GONE") return undefined;
    return closed.error;
}

export async function openKittyInspector(
    context: InspectorContext,
    launch: InspectorLaunch,
    focus: boolean,
    client: KittyClient,
): Promise<InspectorToolResult> {
    if (!launch.executable || !Array.isArray(launch.argv) || launch.argv.some((argument) => typeof argument !== "string")) {
        return result("kitty inspector error: the inspector launch command is malformed.", true);
    }

    const existing = readKittyInspectorBindingForTarget(context.target);
    if (existing) {
        const probe = await probeWindow(client, existing, context);
        if (probe.state === "alive") {
            if (focus) {
                const focused = await client.run(remote(["focus-window", "--match", `id:${existing.windowId}`], context.env), {
                    timeoutMs: FOCUS_TIMEOUT_MS,
                    signal: context.signal,
                });
                if (!focused.ok) return result(errorText(focused.error), true);
            }
            return result(
                `kitty inspector window ${existing.windowId} is already open for async run ${context.target.runId}. Closing the window does not stop the run.`,
            );
        }
        // A gone or stale binding falls through to a fresh split; a real kitty
        // failure must not silently open a duplicate window.
        if (probe.state === "error") return result(errorText(probe.error), true);
    }

    const cwd = context.target.status.cwd ?? context.cwd;
    const userVar = ownerTag(context.target.runId, context.target.index);
    const args = remote(
        [
            "launch",
            "--type=window",
            "--location=vsplit",
            `--cwd=${cwd}`,
            `--title=${inspectorTitle(context.target.runId, context.target.index)}`,
            `--var=${OWNER_VAR}=${userVar}`,
            ...(focus ? [] : ["--keep-focus"]),
            "--",
            launch.executable,
            ...launch.argv,
        ],
        context.env,
    );
    const launched = await client.run(args, { timeoutMs: LAUNCH_TIMEOUT_MS, signal: context.signal });
    if (!launched.ok) return result(errorText(launched.error), true);
    const windowId = Number.parseInt(launched.data, 10);
    if (!/^\d+$/u.test(launched.data) || !Number.isSafeInteger(windowId)) {
        return result(errorText({ code: "KITTY_ERROR", message: `kitten launch returned no window id ('${launched.data}').` }), true);
    }

    if (context.signal?.aborted) {
        await closeWindow(client, windowId, context.env);
        return result(errorText({ code: "TIMEOUT", message: "kitty inspector open was aborted." }), true);
    }

    const binding: KittyInspectorBinding = {
        schemaVersion: 1,
        kind: "kitty-inspector",
        runId: context.target.runId,
        asyncDir: context.target.asyncDir,
        ...(context.target.index === undefined ? {} : { childIndex: context.target.index }),
        windowId,
        userVar,
        ...(context.env.KITTY_PID?.trim() ? { kittyPid: context.env.KITTY_PID.trim() } : {}),
        openedAt: (context.now?.() ?? new Date()).toISOString(),
        command: launch.displayCommand,
    };
    try {
        writeKittyInspectorBinding(context.target.asyncDir, context.target.index, binding);
    } catch (error) {
        // Without a binding, status and close cannot find the window, so remove it
        // before reporting the failure.
        await closeWindow(client, windowId, context.env);
        throw error;
    }

    return result(
        `Opened read-only kitty inspector window ${windowId} for async run ${context.target.runId}. Closing the window does not stop the run.\n`
        + "Controls inside the window: steer <message>, stop, status. Ctrl-C closes the window.",
    );
}

export async function statusKittyInspector(context: InspectorContext, client: KittyClient): Promise<InspectorToolResult> {
    const binding = readKittyInspectorBindingForTarget(context.target);
    const label = context.target.index === undefined ? "" : ` child ${context.target.index}`;
    if (!binding) {
        return result(`No kitty inspector binding exists for async run ${context.target.runId}${label}.`);
    }
    const probe = await probeWindow(client, binding, context);
    const tail = `Binding: ${bindingPath(context.target.asyncDir, context.target.index)}\nRun state remains authoritative: ${context.target.status.state}.`;
    switch (probe.state) {
        case "error":
            return result(errorText(probe.error), true);
        case "alive":
            return result(`kitty inspector window ${binding.windowId} is open for async run ${context.target.runId}${label}.\n${tail}`);
        case "stale":
            return result(
                `kitty inspector window ${binding.windowId} (run ${context.target.runId}${label}) exists but ${probe.reason}; it may belong to other work after a kitty restart.\n${tail}`,
            );
        case "gone":
            return result(`kitty inspector window ${binding.windowId} (run ${context.target.runId}${label}) no longer exists.\n${tail}`);
    }
}

export async function closeKittyInspector(context: InspectorContext, client: KittyClient): Promise<InspectorToolResult> {
    const binding = readKittyInspectorBindingForTarget(context.target);
    if (!binding) return result(`No kitty inspector binding exists for async run ${context.target.runId}.`);
    const probe = await probeWindow(client, binding, context);
    if (probe.state === "error") return result(errorText(probe.error), true);
    if (probe.state === "stale") {
        removeKittyInspectorBinding(context.target.asyncDir, context.target.index);
        return result(
            `kitty inspector window ${binding.windowId} ${probe.reason}; removed the stale binding without closing the window. The subagent run was not stopped.`,
        );
    }
    if (probe.state === "gone") {
        removeKittyInspectorBinding(context.target.asyncDir, context.target.index);
        return result(`kitty inspector window ${binding.windowId} no longer exists. Removed the stale binding. The subagent run was not stopped.`);
    }
    const failure = await closeWindow(client, binding.windowId, context.env, context.signal);
    if (failure) return result(errorText(failure), true);
    removeKittyInspectorBinding(context.target.asyncDir, context.target.index);
    return result(`Closed kitty inspector window ${binding.windowId} for async run ${context.target.runId}. The subagent run was not stopped.`);
}

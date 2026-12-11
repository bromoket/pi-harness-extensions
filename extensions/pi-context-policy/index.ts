import { readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createHarnessLogger } from "../pi-harness-logging/logger.ts";
import { registerRequestDiagnostics } from "./diagnostics.ts";
import { terminalSafetyBlock, transientUpstreamFailure } from "./provider-failure.ts";
import {
    activeCap, capCompletions, CONTEXT_CAP, MAX_CAP, MIN_CAP, parseCapArgs,
    type CapState, type ModelInfo,
} from "./cap-args.ts";
import { capBoard } from "./cap-board.ts";

export { CONTEXT_CAP } from "./cap-args.ts";

/** Session entry recording a session's own /context-cap choice, restored on resume ahead of the shared default. */
const SESSION_ENTRY = "context-cap";

/** Lower-only cap on the authoritative catalog window. */
export function effectiveWindow(native: number, enabled: boolean, cap: number = CONTEXT_CAP): number {
    return enabled ? Math.min(native, cap) : native;
}

/** Validate a saved policy: `{enabled}` (v1, cap = default) or `{enabled, cap}` (v2). */
export function parsePolicy(saved: unknown): CapState {
    if (!saved || typeof saved !== "object" || !("enabled" in saved) || typeof saved.enabled !== "boolean") throw new Error("expected enabled:boolean");
    const cap = (saved as { cap?: unknown }).cap;
    if (cap === undefined) return { enabled: saved.enabled };
    if (typeof cap !== "number" || !Number.isSafeInteger(cap) || cap < MIN_CAP || cap > MAX_CAP) {
        throw new Error(`expected cap: whole number of tokens between ${MIN_CAP} and ${MAX_CAP}`);
    }
    return { enabled: saved.enabled, cap };
}

export type WindowDecisionReason =
    /** The session already carries the effective window. */
    | "already-effective"
    /** No provider/catalog window is known, so capacity is never invented. */
    | "unknown-source"
    /** The effective window would fall below the model's own output allowance. */
    | "below-output-limit"
    /** Cap on: bind min(catalog, cap). */
    | "cap"
    /** Cap off: restore the catalog window. */
    | "restore";

export interface WindowDecision {
    /** Window to bind, or undefined to leave the session model untouched. */
    window: number | undefined;
    reason: WindowDecisionReason;
}

export interface WindowDecisionInput {
    /** Window the provider registry reports for this exact model; the only capacity source. */
    native: number | undefined;
    /** Window the session model currently carries. */
    current: number | undefined;
    /** Persisted /context-cap state shared by profile views. */
    enabled: boolean;
    cap?: number;
    /** The same model's output allowance; a window is never bound below it. */
    maxTokens?: number;
}

/**
 * Single owner of the effective context window.
 *
 * Only the provider registry/catalog window counts as capacity: a pricing tier,
 * a legacy extended value or a discovered-without-metadata default is never
 * treated as one. With the cap on the window is min(catalog, cap); with it off
 * the window is the catalog value, so a stale, capped or legacy-raised window
 * always converges to whatever the provider currently reports.
 */
export function decideWindow(input: WindowDecisionInput): WindowDecision {
    const cap = input.cap ?? CONTEXT_CAP;
    const native = validWindow(input.native);
    if (native === undefined) return { window: undefined, reason: "unknown-source" };
    const current = validWindow(input.current);
    const maxTokens = validWindow(input.maxTokens);
    const target = input.enabled ? Math.min(native, cap) : native;
    if (maxTokens !== undefined && target < maxTokens) return { window: undefined, reason: "below-output-limit" };
    if (current === target) return { window: undefined, reason: "already-effective" };
    return { window: target, reason: input.enabled ? "cap" : "restore" };
}

function validWindow(value: number | undefined): number | undefined {
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

const formatWindow = (value: number | undefined): string => value?.toLocaleString("en-US") ?? "unknown";
const describe = (cap: CapState): string => cap.enabled ? `ON (${formatWindow(activeCap(cap))})` : `OFF${cap.cap !== undefined ? ` (last cap ${formatWindow(cap.cap)})` : ""}`;

/**
 * Only the selected model is rebound; provider auth, transports and catalog
 * refresh remain owned by Pi. A missing `context-policy.json` means the cap is
 * on, which is the documented default for every profile and child.
 */
export async function installContextPolicy(pi: ExtensionAPI, directory: string): Promise<void> {
    // Profile-switch views symlink this file to the shared agent directory. Atomic rename must
    // replace the target inode, not the view's symlink, or a toggle becomes profile-private.
    const requested = join(directory,"context-policy.json");
    const file = await realpath(requested).catch((error: unknown) => {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return requested;
        throw error;
    });
    const log = createHarnessLogger("context-policy", { agentDir: directory });
    /**
     * `defaultState` is the shared file: the cap a new session starts with. `state` is this session's cap,
     * fixed at session start (its own recorded /context-cap choice, else the default then) so another session
     * changing the default never resizes this one mid-conversation.
     */
    let defaultState: CapState = { enabled: true };
    let state: CapState = defaultState;
    let loadedMtime: number | undefined;
    const isMissing = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT";
    try {
        loadedMtime = (await stat(file)).mtimeMs;
        defaultState = state = parsePolicy(JSON.parse(await readFile(file,"utf8")));
    } catch (error) {
        if (!isMissing(error)) {
            log("error", "context.config_failed", { error });
            throw new Error("Cannot read context-policy.json; repair it before loading the context policy",{cause:error});
        }
    }
    /**
     * Another session or profile view may change the shared default; pick it up for the next session start.
     * A file that became unreadable keeps the last good state and is reported once, never replaced.
     */
    let reportedReloadFailure = false;
    const refresh = async () => {
        try {
            const mtime = (await stat(file)).mtimeMs;
            if (mtime === loadedMtime) return;
            defaultState = parsePolicy(JSON.parse(await readFile(file,"utf8")));
            loadedMtime = mtime;
            reportedReloadFailure = false;
            log("info", "context.setting_reloaded", { enabled: defaultState.enabled, cap: defaultState.cap });
        } catch (error) {
            if (isMissing(error) || reportedReloadFailure) return;
            reportedReloadFailure = true;
            log("error", "context.reload_failed", { error });
        }
    };
    registerRequestDiagnostics(pi, log);
    // After diagnostics, which record the provider's original failure first.
    pi.on("message_end", (event) => {
        const message = event.message;
        if (message.role !== "assistant") return;
        const replacement = terminalSafetyBlock(message);
        if (replacement) {
            log("warn", "request.safety_block_terminal", { provider: message.provider, model: message.model });
            return { message: replacement };
        }
        // Unrecognised transient upstream text (gateway bad_response, Chinese hub messages) would end the
        // turn; normalise it so Pi's own session retry restarts the turn with its normal budget/backoff.
        const transient = transientUpstreamFailure(message);
        if (!transient) return;
        log("warn", "request.transient_upstream_retry", { provider: message.provider, model: message.model });
        return { message: transient };
    });
    let rebinding = false;
    const catalogWindow = (ctx: ExtensionContext): number | undefined => {
        if (!ctx.model) return undefined;
        return ctx.modelRegistry.find(ctx.model.provider,ctx.model.id)?.contextWindow;
    };
    const decisionFor = (ctx: ExtensionContext) => decideWindow({
        native: catalogWindow(ctx),
        current: ctx.model?.contextWindow,
        enabled: state.enabled,
        cap: activeCap(state),
        maxTokens: ctx.model?.maxTokens,
    });
    const modelInfo = (ctx: ExtensionContext | undefined): ModelInfo => ({
        ...(ctx?.model ? { name: `${ctx.model.provider}/${ctx.model.id}` } : {}),
        ...(ctx ? { catalog: catalogWindow(ctx) } : {}),
        ...(ctx?.model?.maxTokens ? { maxTokens: ctx.model.maxTokens } : {}),
    });
    /** Last context seen, so Tab completion (which gets no context) can preview the selected model. */
    let lastContext: ExtensionContext | undefined;
    /** Bind the effective window, reporting rather than throwing so hooks stay non-fatal. */
    const bind = async (ctx: ExtensionContext): Promise<"bound" | "unchanged" | "error"> => {
        lastContext = ctx;
        if (!ctx.model || rebinding) return "unchanged";
        const decision = decisionFor(ctx);
        if (decision.window === undefined) return "unchanged";
        rebinding = true;
        try {
            // Pi's setModel re-applies the default thinking level as for a model switch; a context rebind keeps the
            // same model, so the session's (or --thinking's) level must survive it.
            const thinking = pi.getThinkingLevel?.();
            if (!await pi.setModel({...ctx.model,contextWindow:decision.window})) {
                throw new Error("Pi rejected the effective context window");
            }
            if (thinking !== undefined && pi.getThinkingLevel() !== thinking) pi.setThinkingLevel(thinking);
            log("info", "context.bound", { provider: ctx.model.provider, model: ctx.model.id, window: decision.window, reason: decision.reason });
            return "bound";
        } catch (error) {
            log("error", "context.bind_failed", { error, provider: ctx.model?.provider, model: ctx.model?.id });
            const message = error instanceof Error ? error.message : String(error);
            ctx.ui.notify(`Could not bind the effective context window: ${message}`,"error");
            return "error";
        } finally { rebinding = false; }
    };
    const status = (ctx: ExtensionContext) => {
        const native = catalogWindow(ctx);
        const decision = decisionFor(ctx);
        const detail = (() => {
            switch (decision.reason) {
                case "unknown-source": return "Catalog window unknown: the session window is left unchanged.";
                case "below-output-limit": return `Not applied: the window would fall below the ${formatWindow(ctx.model?.maxTokens)}-token output allowance.`;
                case "already-effective": return "Already at the effective window.";
                case "cap": return `Binding ${formatWindow(decision.window)} (cap).`;
                case "restore": return `Restoring ${formatWindow(decision.window)} (cap off).`;
            }
        })();
        ctx.ui.notify(
            `Context cap (this session): ${describe(state)}\n`
            + (describe(defaultState) !== describe(state) ? `Default for new sessions: ${describe(defaultState)}\n` : "")
            + `Model: ${ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "none"}\n`
            + `Provider/catalog window: ${formatWindow(native)}\n`
            + `Session window: ${formatWindow(ctx.model?.contextWindow)}\n`
            + `${detail}\n`
            + "Output/reasoning reserves, provider maximum-input limits and account/runtime restrictions still apply.",
            "info",
        );
    };
    // `input` fires before Pi decides on compaction, so the effective window is in
    // place for the current turn instead of the next one.
    /** This session's latest recorded /context-cap choice on the current branch, if any. */
    const recordedChoice = (ctx: ExtensionContext): CapState | undefined => {
        const entries = (ctx.sessionManager as { getBranch?: () => Array<{ type?: string; customType?: string; data?: unknown }> } | undefined)?.getBranch?.() ?? [];
        for (let index = entries.length - 1; index >= 0; index--) {
            const entry = entries[index];
            if (entry?.type !== "custom" || entry.customType !== SESSION_ENTRY) continue;
            try { return parsePolicy(entry.data); } catch { /* malformed: keep looking, then fall back to the default */ }
        }
        return undefined;
    };
    const adopt = async (ctx: ExtensionContext) => {
        await refresh();
        state = recordedChoice(ctx) ?? defaultState;
    };
    pi.on("input",async (_event,ctx) => { await bind(ctx); });
    pi.on("session_start",async (_event,ctx) => { await adopt(ctx); await bind(ctx); });
    pi.on("session_tree",async (_event,ctx) => { await adopt(ctx); await bind(ctx); });
    pi.on("model_select",async (_event,ctx) => { await bind(ctx); });
    pi.on("before_agent_start",async (_event,ctx) => { await bind(ctx); });
    /** Persist and apply a new state; a failed rebind rolls both back. */
    const apply = async (next: CapState, ctx: ExtensionContext) => {
        const previous = state;
        const temporary = `${file}.${randomUUID()}.tmp`;
        state = next;
        try {
            if (await bind(ctx) === "error") {
                state = previous;
                await bind(ctx);
                return;
            }
            await writeFile(temporary,JSON.stringify(state,null,2)+"\n",{flag:"wx"});
            await rename(temporary,file);
            loadedMtime = (await stat(file)).mtimeMs;
            defaultState = state;
            pi.appendEntry?.(SESSION_ENTRY, { ...state });
            log("info", "context.setting_saved", { enabled: state.enabled, cap: state.cap });
        } catch (error) {
            log("error", "context.setting_failed", { error });
            state = previous;
            await bind(ctx);
            throw error;
        } finally { await rm(temporary,{force:true}); }
        status(ctx);
    };
    pi.registerCommand("context-cap",{
        description:"Lower-only context cap for this session, also the default for new sessions: opens a board with per-model previews; or on|off|status|none|128k…1m|<tokens> (e.g. 600k, 1.5m)",
        getArgumentCompletions: (prefix: string) => capCompletions(prefix, state, modelInfo(lastContext)),
        handler:async (args,ctx) => {
            lastContext = ctx;
            await refresh();
            let command = parseCapArgs(args, state);
            if (command.action === "board") {
                const custom = ctx.mode === "tui" ? ctx.ui.custom : undefined;
                if (!custom) { status(ctx); return; }
                const chosen = await custom<string | undefined>((tui, theme, _keys, done) =>
                    capBoard(tui, theme, state, modelInfo(ctx), ctx.model?.contextWindow, done));
                if (chosen === undefined) return;
                command = parseCapArgs(chosen, state);
            }
            if (command.action === "status") { status(ctx); return; }
            if (command.action === "error") { ctx.ui.notify(command.message,"warning"); return; }
            if (command.action === "board") return;
            await apply(command.state, ctx);
        },
    });
}
export default async function contextPolicy(pi: ExtensionAPI): Promise<void> {
    await installContextPolicy(pi,getAgentDir());
}

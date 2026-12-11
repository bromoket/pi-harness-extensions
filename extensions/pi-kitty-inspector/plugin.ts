import type { KittyClient } from "./kitten.ts";
import { createKittyClient, findKittenExecutable } from "./kitten.ts";
import { readKittyInspectorBindingForTarget, removeKittyInspectorBinding } from "./binding.ts";
import { closeKittyInspector, openKittyInspector, result, statusKittyInspector } from "./actions.ts";
import type { InspectorContext, InspectorLaunch, InspectorPlugin } from "./types.ts";

export interface KittyPluginDeps {
    platform?: NodeJS.Platform;
    /** Resolve the `kitten` client binary for this action's environment. */
    resolveKitten?: (env: NodeJS.ProcessEnv) => string | undefined;
    /** Build the client used for one action; tests override it to bound timeouts. */
    createClient?: (bin: string, env: NodeJS.ProcessEnv) => KittyClient;
}

function clientFor(deps: Required<Pick<KittyPluginDeps, "resolveKitten" | "createClient">>, env: NodeJS.ProcessEnv): KittyClient | undefined {
    const bin = deps.resolveKitten(env);
    return bin ? deps.createClient(bin, env) : undefined;
}

/**
 * kitty inspector: opens the read-only inspector runner in a vertical split of
 * the current kitty OS window and records the window as this run's binding.
 *
 * Availability is env-driven so dispatch stays cheap and truthful. Remote
 * control must be enabled in kitty.conf:
 *
 *     allow_remote_control socket-only
 *     listen_on unix:@kitty-{kitty_pid}
 *
 * Without `listen_on`, `KITTY_LISTEN_ON` is unset in the child environment and a
 * tty-based fallback is deliberately not attempted: it cannot target a specific
 * kitty instance and would silently control the wrong terminal.
 */
export function createKittyInspectorPlugin(deps: KittyPluginDeps = {}): InspectorPlugin {
    const platform = deps.platform ?? process.platform;
    const resolveKitten = deps.resolveKitten ?? ((env: NodeJS.ProcessEnv) => findKittenExecutable(env));
    const createClient = deps.createClient ?? ((bin: string, env: NodeJS.ProcessEnv): KittyClient => createKittyClient({ bin, env }));

    return {
        name: "kitty",
        available: (context) => {
            if (platform === "win32") return false;
            if (!context.env.KITTY_WINDOW_ID?.trim()) return false;
            if (!context.env.KITTY_LISTEN_ON?.trim()) return false;
            return resolveKitten(context.env) !== undefined;
        },
        owns: (context) => readKittyInspectorBindingForTarget(context.target) !== undefined,
        open: async (context: InspectorContext, launch: InspectorLaunch, params) => {
            const client = clientFor({ resolveKitten, createClient }, context.env);
            if (!client) {
                return result(
                    "kitty inspector error (KITTY_UNAVAILABLE): kitten is not on PATH. Set PI_KITTY_BIN or install kitty.",
                    true,
                );
            }
            return openKittyInspector(context, launch, params.focus === true, client);
        },
        status: async (context) => {
            const client = clientFor({ resolveKitten, createClient }, context.env);
            if (!client) return result("kitty inspector error (KITTY_UNAVAILABLE): kitten is not on PATH.", true);
            return statusKittyInspector(context, client);
        },
        close: async (context) => {
            const client = clientFor({ resolveKitten, createClient }, context.env);
            if (!client) {
                // Without a client the window cannot be probed or closed; dropping the
                // binding would hide a pane that may still be open.
                return result("kitty inspector error (KITTY_UNAVAILABLE): kitten is not on PATH.", true);
            }
            return closeKittyInspector(context, client);
        },
    };
}

/** Remove a binding without touching the window; exported for operator tooling and tests. */
export { removeKittyInspectorBinding };

import { createHarnessLogger } from "../pi-harness-logging/logger.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createKittyInspectorPlugin, type KittyPluginDeps } from "./plugin.ts";
import { INSPECTOR_REGISTER_EVENT, type InspectorRegistration, type InspectorRegistrationRequest } from "./types.ts";

/**
 * Register the kitty inspector with pi-subagents.
 *
 * Registration is re-issued on every `session_start` (including `/reload`, which
 * emits it with reason "reload"): pi-subagents clears registrations when its
 * last runtime on the event bus goes away, and disposing first keeps the
 * duplicate-name check from rejecting the second attempt.
 *
 * When nothing on the bus answers the request, pi-subagents is simply not loaded
 * in this profile: that is normal, so it stays silent.
 */
export function installKittyInspector(pi: ExtensionAPI, deps: KittyPluginDeps = {}): void {
    const log = createHarnessLogger("kitty-inspector");
    const events = pi.events;
    if (!events || typeof events.emit !== "function") return;
    const plugin = createKittyInspectorPlugin(deps);
    let registration: InspectorRegistration | undefined;
    let warned = false;

    const warn = (ctx: ExtensionContext | undefined, message: string): void => {
        if (warned) return;
        warned = true;
        try {
            ctx?.ui.notify(message, "warning");
        } catch {
            // A notification failure must never break session startup.
        }
    };

    const register = (ctx?: ExtensionContext): void => {
        registration?.dispose();
        registration = undefined;
        const request: InspectorRegistrationRequest = { version: 1, plugin };
        try {
            events.emit(INSPECTOR_REGISTER_EVENT, request);
        } catch (error) {
            log("warn", "registration.failed", { error });
            warn(ctx, `kitty inspector registration failed: ${error instanceof Error ? error.message : String(error)}`);
            return;
        }
        const outcome = request.result;
        if (!outcome) { log("debug", "registration.no_host"); return; }
        if (outcome.ok) {
            registration = outcome.registration;
            log("debug", "registration.ready");
            return;
        }
        log("warn", "registration.rejected", { error: outcome.error });
        const reason = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
        warn(ctx, `kitty inspector registration was rejected: ${reason}`);
    };

    pi.on("session_start", (_event, ctx) => {
        register(ctx);
    });
    pi.on("session_shutdown", () => {
        registration?.dispose();
        registration = undefined;
        log("debug", "registration.disposed");
    });
}

export default function kittyInspector(pi: ExtensionAPI): void {
    installKittyInspector(pi);
}

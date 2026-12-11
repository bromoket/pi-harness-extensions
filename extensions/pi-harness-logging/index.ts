import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createHarnessLogger, harnessLogStatus, setHarnessLogSession, type HarnessLogOptions } from "./logger.ts";

/** Public lifecycle observations only. No request transforms, hidden messages or background loops. */
export default function installLogging(pi: ExtensionAPI, options: HarnessLogOptions = {}): void {
    const env = options.env ?? process.env;
    let sessionId: string | undefined;
    const settings = { ...options, env, sessionId: () => sessionId };
    const log = createHarnessLogger("harness", settings);
    let observedRequests = 0;
    pi.on("session_start", (event, ctx) => {
        try {
            sessionId = ctx.sessionManager?.getSessionId?.();
            setHarnessLogSession(sessionId);
            log("info", "session.start", { reason: event.reason, mode: ctx.mode, provider: ctx.model?.provider, model: ctx.model?.id,
                debug: harnessLogStatus(settings).debug });
        } catch { /* observation must not fail startup */ }
    });
    pi.on("session_shutdown", (event) => { log("info", "session.shutdown", { reason: event.reason }); });
    pi.on("session_tree", (_event, ctx) => {
        try { sessionId = ctx.sessionManager?.getSessionId?.(); setHarnessLogSession(sessionId); log("info", "session.tree", { provider: ctx.model?.provider, model: ctx.model?.id }); }
        catch { /* stale context */ }
    });
    pi.on("model_select", (event) => { log("info", "model.selected", { provider: event.model.provider, model: event.model.id, source: event.source }); });
    pi.on("before_provider_request", (_event, ctx) => {
        // Do not read the payload at all. This ordinal is observation identity, NOT wire correlation.
        observedRequests += 1;
        log("debug", "request.observed", { observation: observedRequests, provider: ctx.model?.provider, model: ctx.model?.id });
    });
    pi.on("after_provider_response", (event, ctx) => {
        try {
            const headers = event.headers ?? {};
            log(event.status >= 400 ? "warn" : "debug", "response.observed", {
                status: event.status, provider: ctx.model?.provider, model: ctx.model?.id,
                requestId: headers["request-id"] ?? headers["x-request-id"], retryAfter: headers["retry-after"],
            });
        } catch { /* diagnostics do not replace transport outcomes */ }
    });
    pi.registerCommand("harness-debug", {
        description: "Harness file diagnostics — on|off|status; off keeps info/warn/error, never logs request contents",
        getArgumentCompletions: prefix => ["on", "off", "status"].filter(value => value.startsWith(prefix.trim())).map(value => ({ value, label: value })),
        handler: async (args, ctx) => {
            const action = args.trim() || "status";
            if (!["on", "off", "status"].includes(action)) {
                ctx.ui.notify("Usage: /harness-debug on|off|status. Example: /harness-debug off keeps info/warn/error while hiding debug events.", "warning");
                return;
            }
            if (action !== "status") env.PI_HARNESS_DEBUG = action === "on" ? "1" : "0";
            const status = harnessLogStatus(settings);
            log("info", "logging.setting", { debug: status.debug, action });
            ctx.ui.notify(`Harness debug: ${status.debug ? "ON" : "OFF (info/warn/error retained)"}\n`
                + `Log target: ${status.path || "unavailable"}\n`
                + "File writes are best effort; an existing target is not proof that the latest write succeeded.\n"
                + "Process-local setting, inherited by future children; restart defaults to PI_HARNESS_DEBUG (on if unset).\n"
                + "No prompts, image bytes, credentials, or raw tool arguments are recorded.\n"
                + "Examples: /harness-debug on · /harness-debug off · /harness-debug status", "info");
        },
    });
}

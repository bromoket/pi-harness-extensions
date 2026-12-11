import type { HarnessLogger } from "../pi-harness-logging/logger.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isProviderSafetyBlock } from "./provider-failure.ts";

type RecordValue = Record<string, any>;
const record = (value: unknown): RecordValue => value && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : {};

/** Shape/counts only: never serialize prompts, image bytes, tool arguments, schemas or auth headers. */
function summarize(value: unknown) {
    const payload = record(value);
    const input = Array.isArray(payload.input) ? payload.input : Array.isArray(payload.messages) ? payload.messages : [];
    let textChars = 0, images = 0, calls = 0, outputs = 0;
    for (const item of input.slice(0, 512)) {
        const message = record(item);
        if (message.type === "function_call") calls += 1;
        if (message.type === "function_call_output") outputs += 1;
        if (typeof message.content === "string") textChars += message.content.length;
        if (typeof message.text === "string") textChars += message.text.length;
        for (const content of Array.isArray(message.content) ? message.content.slice(0, 128) : []) {
            const part = record(content);
            if (typeof part.text === "string") textChars += part.text.length;
            if (["input_image", "image", "image_url"].includes(part.type)) images += 1;
        }
    }
    const names: string[] = [];
    for (const item of Array.isArray(payload.tools) ? payload.tools.slice(0, 512) : []) {
        const tool = record(item);
        const definitions = tool.type === "namespace" && Array.isArray(tool.tools) ? tool.tools.slice(0, 512) : [tool];
        for (const definition of definitions) {
            const candidate = record(definition), name = candidate.name ?? record(candidate.function).name;
            if (typeof name === "string") names.push(`${tool.type === "namespace" ? `${String(tool.name).slice(0, 120)}.` : ""}${name.slice(0, 120)}`);
        }
    }
    const seen = new Set<string>(), duplicates = new Set<string>();
    for (const name of names) { if (seen.has(name)) duplicates.add(name); seen.add(name); }
    return { payloadKeys: Object.keys(payload).slice(0, 32), requestModel: typeof payload.model === "string" ? payload.model.slice(0, 160) : undefined,
        inputMessages: input.length, inputScanTruncated: input.length > 512, textChars, images, calls, outputs,
        toolDefinitions: names.length, duplicateToolNames: [...duplicates].slice(0, 8), stream: typeof payload.stream === "boolean" ? payload.stream : undefined };
}

/** Passive failure receipts, not retries or request transforms. "Latest observed" is not wire correlation. */
export function registerRequestDiagnostics(pi: ExtensionAPI, log: HarnessLogger = () => {}): void {
    if (typeof pi.appendEntry !== "function") return;
    const latest = new Map<string, { at: number; summary: ReturnType<typeof summarize> }>();
    const key = (provider: string, model: string, ctx: ExtensionContext) => `${ctx.sessionManager?.getSessionId?.() ?? "unknown"}\0${provider}\0${model}`;
    const streamFailures = new Map<string, { type: string; code?: string; requestId?: string }>();
    const safeId = (value: unknown): string | undefined => typeof value === "string" && /^(?:req_|resp_)[a-zA-Z0-9_-]{1,150}$/.test(value) ? value : undefined;
    pi.on("provider_stream_event", (event, ctx) => {
        try {
            const data = record(event.data);
            if (data.type !== "error" && data.type !== "response.failed") return;
            const error = record(data.error ?? record(data.response).error);
            const code = data.code ?? error.code;
            const id = key(event.provider, event.model, ctx);
            streamFailures.delete(id);
            streamFailures.set(id, { type: data.type,
                code: typeof code === "string" && /^[a-zA-Z_][a-zA-Z0-9_.-]{0,79}$/.test(code) ? code : undefined,
                requestId: safeId(data.request_id ?? error.request_id) });
            if (streamFailures.size > 8) {
                const first = streamFailures.keys().next().value;
                if (first !== undefined) streamFailures.delete(first);
            }
        } catch { /* Inspect terminal metadata only; never change stream events or throw. */ }
    });
    pi.on("before_provider_request", (event, ctx) => {
        try {
            if (!ctx.model) return;
            const id = key(ctx.model.provider, ctx.model.id, ctx);
            streamFailures.delete(id);
            latest.delete(id); latest.set(id, { at: Date.now(), summary: summarize(event.payload) });
            if (latest.size > 8) latest.delete(latest.keys().next().value!);
        } catch { try { log("debug", "request.metadata_unavailable"); } catch { /* observer only */ } }
    });
    pi.on("message_end", (event, ctx) => {
        const message = event.message;
        if (message?.role !== "assistant" || message.stopReason !== "error" || typeof message.provider !== "string" || typeof message.model !== "string") return;
        const category = isProviderSafetyBlock(message.errorMessage ?? "") ? "safety_block"
            : /bad[ _-]?request|\b400\b/i.test(message.errorMessage ?? "") ? "bad_request" : undefined;
        if (!category) return;
        try {
            const observed = latest.get(key(message.provider, message.model, ctx));
            const streamFailure = streamFailures.get(key(message.provider, message.model, ctx));
            const responseId = safeId(message.responseId);
            log("warn", `request.${category}`, { provider: message.provider, model: message.model, responseId, streamFailure,
                observedAt: observed?.at, messageCount: observed?.summary.inputMessages, imageCount: observed?.summary.images,
                textCharCount: observed?.summary.textChars, toolCount: observed?.summary.toolDefinitions,
                duplicateToolCount: observed?.summary.duplicateToolNames.length });
            pi.appendEntry("pi-request-failure", { at: Date.now(), category, provider: message.provider, model: message.model,
                responseId, streamFailure, latestObserved: observed });
        } catch { /* Diagnostics must never replace or mask the original provider failure. */ }
    });
}

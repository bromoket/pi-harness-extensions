import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Keeps local-model thinking intact in the transcript sent to the model.
 *
 * 1. Model switches. Pi drops thinking from assistant turns whose provider/api/model differ from the current model
 *    (pi-ai transform-messages: "Thinking from another model is dropped"). For hosted models that protects signed or
 *    encrypted reasoning; local reasoning is plain text that every local chat template replays. Dropping it hurt:
 *    with Qwen's `preserve_thinking` template each such turn renders as an empty `<think></think>`, and the model
 *    imitates the history. 2026-12-05 (qwen4 -strata -> -long, ~100 stripped turns) and 2026-12-08 (garnet session,
 *    Flash-Next Q2_0 -> Qwen4: 17 stripped turns, then 57 Qwen4 turns with no reasoning at effort high) both ended
 *    with a model that stopped thinking. Every earlier `local` turn on the same API is therefore relabelled to the
 *    current id so its reasoning is replayed, whichever local model wrote it.
 * 2. Gateway banner. llama-swap's `sendLoadingState` streams "llama-swap loading model ..." through the reasoning
 *    channel while a model loads; Pi stores it as the model's thinking. It is removed before replay.
 *
 * 3. Effort-only templates. Inkling 2's template has no on/off switch: without `reasoning_effort` it thinks at 0.9.
 *    Pi sends no kwargs when thinking is off, so for those models the request gets `reasoning_effort: "none"`.
 *
 * Only `local` provider messages are touched; the session file is never modified.
 */

const LOCAL_PROVIDER = "local";
const BANNER = /━{3,}\s*\nllama-swap loading model:[\s\S]*?━{3,}[ \t]*\n?\s*/g;

export function stripLoadingBanner(text: string): string {
    return text.replace(BANNER, "");
}

interface ModelRef { provider?: string; api?: string; id?: string }
type Block = { type?: string; thinking?: string; [key: string]: unknown };
type Message = { role?: string; provider?: string; api?: string; model?: string; content?: unknown; [key: string]: unknown };

/** Returns a rewritten copy, or undefined when nothing needed changing. */
export function rewriteLocalThinking<T extends Message>(messages: readonly T[], model: ModelRef | undefined): T[] | undefined {
    if (!model?.id || model.provider !== LOCAL_PROVIDER) return undefined;
    let changed = false;
    const out = messages.map((message) => {
        if (message.role !== "assistant" || message.provider !== LOCAL_PROVIDER) return message;
        let next: T = message;
        if (message.model && message.model !== model.id && message.api === model.api) {
            next = { ...next, model: model.id };
        }
        if (Array.isArray(message.content) && message.content.some((b: Block) => b?.type === "thinking" && typeof b.thinking === "string" && b.thinking.includes("llama-swap loading model:"))) {
            const content = (message.content as Block[]).flatMap((b) => {
                if (b?.type !== "thinking" || typeof b.thinking !== "string") return [b];
                const thinking = stripLoadingBanner(b.thinking);
                return thinking.trim() ? [{ ...b, thinking }] : [];
            });
            next = { ...next, content };
        }
        if (next !== message) changed = true;
        return next;
    });
    return changed ? out : undefined;
}

/** Local model ids whose template defaults to thinking unless `reasoning_effort` says otherwise. */
const EFFORT_DEFAULT_ON = [/^inkling/];

type Payload = { model?: string; chat_template_kwargs?: Record<string, unknown>; [key: string]: unknown };

/** Thinking off (no reasoning_effort sent) becomes reasoning_effort "none" for effort-only templates. */
export function effortOffPayload(payload: Payload, model: ModelRef | undefined): Payload | undefined {
    if (model?.provider !== LOCAL_PROVIDER || !model.id || !EFFORT_DEFAULT_ON.some((re) => re.test(model.id!))) return undefined;
    if (payload.chat_template_kwargs?.reasoning_effort !== undefined) return undefined;
    return { ...payload, chat_template_kwargs: { ...payload.chat_template_kwargs, reasoning_effort: "none" } };
}

export default function installLocalThinking(pi: ExtensionAPI): void {
    pi.on("before_provider_request", (event, ctx) => effortOffPayload(event.payload as Payload, ctx.model as ModelRef | undefined));
    pi.on("context_with_system", (event, ctx) => {
        const messages = rewriteLocalThinking(event.messages as Message[], ctx.model as ModelRef | undefined);
        return messages ? { messages: messages as typeof event.messages } : undefined;
    });
}

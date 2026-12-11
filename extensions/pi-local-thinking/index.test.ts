import { describe, expect, test } from "bun:test";
import { effortOffPayload, rewriteLocalThinking, stripLoadingBanner } from "./index.ts";

const LONG = { provider: "local", api: "openai-completions", id: "qwen4-35b-a3b-uncensored-q4km-strata-long" };
const BASE = { ...LONG, id: "qwen4-35b-a3b-uncensored-q4km-strata" };
const BANNER = "━━━━━\nllama-swap loading model: qwen4-35b-a3b-uncensored-q4km-strata-long\n\nLoading... .......\nDone! (14.28s)\n━━━━━\n \n";
const assistant = (model: string, thinking: string, provider = "local") => ({
    role: "assistant", provider, api: "openai-completions", model,
    content: [{ type: "thinking", thinking }, { type: "text", text: "ok" }],
});

describe("pi-local-thinking", () => {
    test("sibling turns are relabelled to the current id so Pi keeps their thinking", () => {
        const turn = assistant(BASE.id, "reasoning");
        const msgs: Record<string, unknown>[] = [{ role: "system", content: "s" }, { role: "user", content: "q" }, turn];
        const out = rewriteLocalThinking(msgs, LONG)!;
        expect(out[2]).toEqual({ ...turn, model: LONG.id });
        expect(turn.model).toBe(BASE.id); // input untouched
        expect(rewriteLocalThinking([assistant(LONG.id, "r")], BASE)![0]).toMatchObject({ model: BASE.id });
    });

    test("a turn from any other local model keeps its reasoning after a model switch", () => {
        const q2 = assistant("qwen38-flash-next-ablit-q2_0", "flash-next reasoning");
        expect(rewriteLocalThinking([q2], BASE)![0]).toEqual({ ...q2, model: BASE.id });
        expect(rewriteLocalThinking([assistant("bonsai-2.5-27b-uncensored-ptq1", "r")], LONG)![0]).toMatchObject({ model: LONG.id });
        const otherApi = { ...assistant("gemma4-26b-a4b-huihui-ablit-q4k-strata", "r"), api: "openai-responses" };
        expect(rewriteLocalThinking([otherApi], BASE)).toBeUndefined();
    });

    test("hosted providers and non-local current models are left alone", () => {
        expect(rewriteLocalThinking([assistant(BASE.id, "r", "openai-codex")], LONG)).toBeUndefined();
        expect(rewriteLocalThinking([assistant(BASE.id, "r")], { ...LONG, provider: "openai-codex" })).toBeUndefined();
        expect(rewriteLocalThinking([assistant(LONG.id, "r")], LONG)).toBeUndefined();
    });

    test("thinking off sends reasoning_effort none to effort-only templates", () => {
        const INK = { provider: "local", api: "openai-completions", id: "inkling2-mini-unbound-v3.1-q4km-strata" };
        expect(effortOffPayload({ model: INK.id, temperature: 1 }, INK)).toEqual(
            { model: INK.id, temperature: 1, chat_template_kwargs: { reasoning_effort: "none" } });
        expect(effortOffPayload({ chat_template_kwargs: { reasoning_effort: "high" } }, INK)).toBeUndefined();
        expect(effortOffPayload({ chat_template_kwargs: { foo: 1 } }, INK)).toEqual({ chat_template_kwargs: { foo: 1, reasoning_effort: "none" } });
        expect(effortOffPayload({}, LONG)).toBeUndefined();
        expect(effortOffPayload({}, { ...INK, provider: "openai-codex" })).toBeUndefined();
    });

    test("the llama-swap loading banner is removed from thinking", () => {
        expect(stripLoadingBanner(BANNER + "real thought")).toBe("real thought");
        const out = rewriteLocalThinking([assistant(LONG.id, BANNER)], LONG)!;
        expect(out[0]!.content).toEqual([{ type: "text", text: "ok" }]);
        const kept = rewriteLocalThinking([assistant(LONG.id, BANNER + "plan: read the file")], LONG)!;
        expect(kept[0]!.content).toEqual([{ type: "thinking", thinking: "plan: read the file" }, { type: "text", text: "ok" }]);
    });
});

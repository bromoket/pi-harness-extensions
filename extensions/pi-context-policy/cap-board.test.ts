import { expect, test } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { capBoard } from "./cap-board.ts";
import { capArgument, capCompletions, parseCapArgs, parseCapValue, previewCap, type CapState, type ModelInfo } from "./cap-args.ts";

const theme = { fg: (_role: string, text: string) => text };
const model: ModelInfo = { name: "openai-codex/gpt-6.1-terra", catalog: 1_050_000, maxTokens: 128_000 };
const DOWN = "\x1b[B", ENTER = "\r", ESC = "\x1b";

function open(state: CapState, info: ModelInfo = model) {
    let result: string | undefined | null = null;
    let renders = 0;
    const board = capBoard({ requestRender: () => { renders++; } }, theme, state, info, 272_000, (value) => { result = value; });
    const text = () => board.render(100).map((line) => stripVTControlCharacters(line)).join("\n");
    /** Move to the Custom row (the list wraps, so count presses instead of assuming a start). */
    const toCustom = () => {
        for (let i = 0; i < 20 && !text().includes("Custom cap"); i++) board.handleInput(DOWN);
        expect(text()).toContain("Custom cap");
    };
    return { board, text, toCustom, result: () => result, renders: () => renders };
}

test("the board shows the model, the current setting and a preview for every preset", () => {
    const { text } = open({ enabled: true });
    const screen = text();
    expect(screen).toContain("CONTEXT CAP · ON 272K");
    expect(screen).toContain("catalog 1.05M · session window 272K · output 128K");
    expect(screen).toMatch(/● 272K\s+→ 272K · 26% of 1.05M catalog/);
    expect(screen).toMatch(/No limit\s+→ 1.05M \(full catalog\)/);
    expect(screen).toMatch(/500K\s+→ 500K · 48% of 1.05M catalog/);
    expect(screen).toContain("Custom…");
    expect(screen).toContain("This model: → 272K · 26% of 1.05M catalog");
});

test("Enter on a preset resolves with its argument; Esc resolves with nothing", () => {
    const picked = open({ enabled: true });
    picked.board.handleInput(DOWN);
    expect(picked.text()).toContain("400K · Long sessions");
    picked.board.handleInput(ENTER);
    expect(picked.result()).toBe("400k");
    const closed = open({ enabled: true });
    closed.board.handleInput(ESC);
    expect(closed.result()).toBeUndefined();
});

test("Custom switches to a text field with a live preview, rejects bad values, and resolves a typed one", () => {
    const { board, text, result, toCustom } = open({ enabled: false });
    toCustom();
    board.handleInput(ENTER);
    expect(text()).toContain("Type a value to preview it.");
    for (const key of "600k") board.handleInput(key);
    expect(text()).toContain("600,000 tokens · this model: → 600K · 57% of 1.05M catalog");
    board.handleInput("\x7f"); board.handleInput("\x7f"); board.handleInput("\x7f");
    expect(text()).toContain("Caps below 8K tokens are not useful");
    board.handleInput(ENTER);
    expect(result()).toBeNull();
    for (const key of ".5m") board.handleInput(key);
    expect(text()).toContain("6,500,000 tokens · this model: → 1.05M · no effect");
    board.handleInput(ENTER);
    expect(result()).toBe("6.5m");
});

test("Esc in the text field returns to the presets instead of closing", () => {
    const { board, text, result, toCustom } = open({ enabled: true });
    toCustom();
    board.handleInput(ENTER);
    board.handleInput(ESC);
    expect(result()).toBeNull();
    expect(text()).toContain("↑↓ move · Enter apply · Esc close");
});

test("a current custom cap gets its own marked row, and caps below the output allowance say so", () => {
    const { text } = open({ enabled: true, cap: 350_000 });
    expect(text()).toMatch(/● 350K\s+→ 350K · 33% of 1.05M catalog · current custom/);
    const small = open({ enabled: true }, { ...model, maxTokens: 300_000 });
    expect(small.text()).toMatch(/128K\s+not applied: below the 300K output allowance/);
});

test("parsing, argument forms and previews", () => {
    expect(parseCapValue("272k")).toBe(272_000);
    expect(parseCapValue("1.5m")).toBe(1_500_000);
    expect(parseCapValue(" 350,000 ")).toBe(350_000);
    expect(parseCapValue("1.5")).toContain("suffix");
    expect(parseCapValue("6")).toContain("below");
    expect(parseCapValue("20m")).toContain("exceed");
    expect(capArgument(2_720_000)).toBe("2.72m");
    expect(capArgument(350_001)).toBe("350001");
    expect(capArgument(1_000_000)).toBe("1m");
    expect(parseCapArgs("", { enabled: true })).toEqual({ action: "board" });
    expect(parseCapArgs("on", { enabled: false, cap: 500_000 })).toEqual({ action: "set", state: { enabled: true, cap: 500_000 } });
    expect(parseCapArgs("none", { enabled: true, cap: 500_000 })).toEqual({ action: "set", state: { enabled: false, cap: 500_000 } });
    expect(previewCap(500_000, { catalog: 400_000 }).text).toContain("no effect");
    expect(previewCap(272_000, {}).applied).toBe(false);
});

test("completions for typed digits offer plausible caps and partial words match presets and commands", () => {
    const state: CapState = { enabled: true };
    expect(capCompletions("27", state, model).map((item) => item.value)).toEqual(["272k", "27k", "270k", "2.7m"]);
    expect(capCompletions("o", state, model).map((item) => item.value)).toEqual(["on", "off"]);
    expect(capCompletions("5", state, model).map((item) => item.value)).toEqual(["500k", "50k", "5m"]);
});

import { Input, SelectList, truncateToWidth, wrapTextWithAnsi, type Component, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";
import {
    activeCap, CAP_PRESETS, capArgument, CONTEXT_CAP, describeState, formatTokens, parseCapValue, previewCap,
    type CapState, type ModelInfo,
} from "./cap-args.ts";

type BoardRole = "accent" | "muted" | "dim" | "text" | "warning" | "success";
type Theme = { fg(role: BoardRole, text: string): string };

const CUSTOM = "custom";

/**
 * Temporary keyboard board for `/context-cap`, the same pattern as `/schedule`: presets with a per-model
 * preview, and a Custom entry that switches to a text field with a live preview. Resolves with the
 * argument to apply (`none`, `500k`, `350000`) or undefined. Never takes over the editor/footer.
 */
export function capBoard(
    tui: { requestRender(): void },
    theme: Theme,
    state: CapState,
    model: ModelInfo,
    sessionWindow: number | undefined,
    done: (value: string | undefined) => void,
): Component & { handleInput(data: string): void; handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined } {
    const current = (cap: number | undefined) => (cap === undefined ? !state.enabled : state.enabled && activeCap(state) === cap);
    const items = [
        ...CAP_PRESETS.map(preset => ({
            value: preset.value,
            label: `${current(preset.cap) ? "● " : "  "}${preset.label}`,
            description: previewCap(preset.cap, model).text,
        })),
        { value: CUSTOM, label: "  Custom…", description: "type any value; live preview" },
    ];
    // A current custom cap that is not a preset gets its own row so the board shows what is active.
    if (state.enabled && !CAP_PRESETS.some(preset => preset.cap === activeCap(state))) {
        items.splice(items.length - 1, 0, { value: capArgument(activeCap(state)), label: `● ${formatTokens(activeCap(state))}`, description: `${previewCap(activeCap(state), model).text} · current custom` });
    }
    const list = new SelectList(items, 10, {
        selectedPrefix: text => theme.fg("accent", text), selectedText: text => theme.fg("accent", text),
        description: text => theme.fg("muted", text), scrollInfo: text => theme.fg("dim", text), noMatch: text => theme.fg("dim", text),
    }, { minPrimaryColumnWidth: 14, maxPrimaryColumnWidth: 18 });
    const start = items.findIndex(item => item.label.startsWith("●"));
    if (start >= 0) list.setSelectedIndex(start);

    let mode: "list" | "custom" = "list";
    let error: string | undefined;
    const input = new Input({ prompt: "Cap: ", placeholder: "e.g. 600k, 1.5m, 350000" });
    input.onSubmit = (value) => {
        const parsed = parseCapValue(value);
        if (typeof parsed === "string") { error = parsed; tui.requestRender(); return; }
        done(capArgument(parsed));
    };
    input.onEscape = () => { mode = "list"; error = undefined; input.focused = false; tui.requestRender(); };
    list.onSelect = (item) => {
        if (item.value !== CUSTOM) { done(item.value); return; }
        mode = "custom";
        input.focused = true;
        if (state.cap !== undefined) input.setValue(capArgument(state.cap));
        tui.requestRender();
    };
    list.onCancel = () => done(undefined);

    let listOffset = 0, listRows = 0;
    return {
        render(width) {
            const safe = Math.max(1, Math.floor(Number.isFinite(width) ? width : 1));
            const wrap = (text: string, role: BoardRole) => wrapTextWithAnsi(text, safe).map(line => theme.fg(role, truncateToWidth(line, safe, "")));
            const rows = [
                ...wrap(`✦ CONTEXT CAP · ${describeState(state)} · this session, and the default for new ones`, "accent"),
                ...wrap(`${model.name ?? "no model"} · catalog ${model.catalog ? formatTokens(model.catalog) : "unknown"} · session window ${sessionWindow ? formatTokens(sessionWindow) : "unknown"}${model.maxTokens ? ` · output ${formatTokens(model.maxTokens)}` : ""}`, "dim"),
                theme.fg("dim", "─".repeat(safe)),
            ];
            if (mode === "list") {
                listOffset = rows.length;
                const choices = list.render(safe); listRows = choices.length;
                rows.push(...choices, "");
                const selected = list.getSelectedItem()?.value;
                const preset = CAP_PRESETS.find(item => item.value === selected);
                if (selected === CUSTOM) {
                    rows.push(...wrap("Custom cap", "accent"), ...wrap("Enter any token count: 600k, 1.5m or a plain number. The preview updates as you type.", "muted"));
                } else if (selected) {
                    const cap = preset ? preset.cap : parseCapValue(selected);
                    const tokens = typeof cap === "number" ? cap : undefined;
                    const preview = previewCap(tokens, model);
                    rows.push(
                        ...wrap(preset ? `${preset.label} · ${preset.note}` : `${formatTokens(tokens ?? CONTEXT_CAP)} · current custom cap`, "accent"),
                        ...wrap(`This model: ${preview.text}`, preview.applied ? "success" : "warning"),
                        ...wrap(`Example: /context-cap ${selected}`, "text"),
                    );
                }
                rows.push(
                    ...wrap("Lower-only: a cap never raises a model above its catalog window, and never drops below its output allowance.", "dim"),
                    "",
                    ...wrap("↑↓ move · Enter apply · Esc close", "dim"),
                );
            } else {
                listOffset = -1; listRows = 0;
                rows.push(...input.render(safe));
                const value = input.getValue();
                const parsed = value.trim() ? parseCapValue(value) : undefined;
                if (parsed === undefined) rows.push(...wrap("Type a value to preview it.", "muted"));
                else if (typeof parsed === "string") rows.push(...wrap(parsed, "warning"));
                else {
                    const preview = previewCap(parsed, model);
                    rows.push(...wrap(`${parsed.toLocaleString("en-US")} tokens · this model: ${preview.text}`, preview.applied ? "success" : "warning"));
                }
                if (error) rows.push(...wrap(error, "warning"));
                rows.push("", ...wrap("Enter apply · Esc back to presets", "dim"));
            }
            return rows.map(row => truncateToWidth(row, safe, ""));
        },
        handleInput(data) {
            if (mode === "custom") { error = undefined; input.handleInput(data); } else list.handleInput(data);
            tui.requestRender();
        },
        handleMouse(event) {
            if (mode !== "list" || event.y < listOffset || event.y >= listOffset + listRows) return undefined;
            const result = list.handleMouse({ ...event, y: event.y - listOffset });
            if (result?.handled) tui.requestRender();
            return result;
        },
        invalidate() { list.invalidate(); input.invalidate(); },
    };
}

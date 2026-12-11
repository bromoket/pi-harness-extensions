/**
 * `/context-cap` v2: cap values, presets, argument parsing, per-model previews and completions.
 * Pure (no Pi imports) so the command, the board and Tab completion share one definition.
 */

/** Default cap when the cap is on and no value was ever chosen. */
export const CONTEXT_CAP = 272_000;
/** Floor for caps: below this a window is useless for any real model. */
export const MIN_CAP = 8_000;
/** Ceiling: above any known provider window. */
export const MAX_CAP = 10_000_000;

/** A cap state: the shared new-session default (context-policy.json) or one session's own choice. `cap` is remembered while the cap is off, for `on`. */
export interface CapState {
    enabled: boolean;
    cap?: number;
}

export const activeCap = (state: CapState): number => state.cap ?? CONTEXT_CAP;

/** 272K, 1.05M, 350K: compact token counts for labels. */
export function formatTokens(tokens: number): string {
    if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(2))}M`;
    if (tokens >= 1_000) return `${Number((tokens / 1_000).toFixed(1))}K`;
    return String(tokens);
}

/** Argument form of a cap: 272k, 1.5m, 350001. Round thousands/millions use the short form. */
export function capArgument(tokens: number): string {
    if (tokens % 1_000_000 === 0) return `${tokens / 1_000_000}m`;
    if (tokens >= 1_000_000 && tokens % 10_000 === 0) return `${tokens / 1_000_000}m`;
    if (tokens % 1_000 === 0) return `${tokens / 1_000}k`;
    return String(tokens);
}

export interface CapPreset {
    value: string;
    /** undefined = no limit. */
    cap: number | undefined;
    label: string;
    note: string;
}

export const CAP_PRESETS: readonly CapPreset[] = [
    { value: "none", cap: undefined, label: "No limit", note: "Follow the provider catalog window" },
    { value: "128k", cap: 128_000, label: "128K", note: "Small; fast, cheap requests, frequent compaction" },
    { value: "200k", cap: 200_000, label: "200K", note: "Classic large-model window" },
    { value: "272k", cap: CONTEXT_CAP, label: "272K", note: "Harness default; lower prompt cost" },
    { value: "400k", cap: 400_000, label: "400K", note: "Long sessions, moderate cost" },
    { value: "500k", cap: 500_000, label: "500K", note: "Large sessions" },
    { value: "800k", cap: 800_000, label: "800K", note: "Very large models only" },
    { value: "1m", cap: 1_000_000, label: "1M", note: "Million-token routes" },
];

const NUMBER = /^(\d+(?:\.\d+)?)([km])?$/;

/** Parse `272k`, `1.5m`, `350000`, `350,000`. Returns tokens or an error message. */
export function parseCapValue(text: string): number | string {
    const trimmed = text.trim().toLowerCase().replace(/[,_\s]/g, "");
    const match = NUMBER.exec(trimmed);
    if (!match) return "Enter a token count like 272k, 1.5m or 350000";
    const [, digits, suffix] = match;
    if (digits!.includes(".") && !suffix) return "Use a k or m suffix with decimals (1.5m), or a whole token count";
    const scale = suffix === "k" ? 1_000 : suffix === "m" ? 1_000_000 : 1;
    const tokens = Math.round(Number(digits) * scale);
    if (!Number.isSafeInteger(tokens)) return "That is not a usable token count";
    if (tokens < MIN_CAP) return `Caps below ${formatTokens(MIN_CAP)} tokens are not useful`;
    if (tokens > MAX_CAP) return `Caps above ${formatTokens(MAX_CAP)} exceed any known provider window`;
    return tokens;
}

export type CapCommand =
    | { action: "board" }
    | { action: "status" }
    | { action: "set"; state: CapState }
    | { action: "error"; message: string };

export const CAP_USAGE = "Usage: /context-cap [on|off|status|none|<preset>|<tokens>]  e.g. 500k, 1.5m, 350000";

/** Full argument parser. Empty opens the board; `on` restores the remembered cap. */
export function parseCapArgs(args: string, current: CapState): CapCommand {
    const action = args.trim().toLowerCase();
    if (!action) return { action: "board" };
    if (action === "status") return { action: "status" };
    if (action === "off" || action === "none") return { action: "set", state: { enabled: false, ...(current.cap === undefined ? {} : { cap: current.cap }) } };
    if (action === "on") return { action: "set", state: { enabled: true, ...(current.cap === undefined ? {} : { cap: current.cap }) } };
    const parsed = parseCapValue(action);
    if (typeof parsed === "string") return { action: "error", message: `${parsed}. ${CAP_USAGE}` };
    return { action: "set", state: { enabled: true, cap: parsed } };
}

/** What the selected model would get for a choice; the same rule as `decideWindow`. */
export interface ModelInfo {
    name?: string;
    /** Provider/catalog window: the only capacity source. */
    catalog?: number;
    /** The model's own output allowance; a window is never bound below it. */
    maxTokens?: number;
}

export interface CapPreview {
    window: number | undefined;
    applied: boolean;
    text: string;
}

export function previewCap(cap: number | undefined, model: ModelInfo): CapPreview {
    const catalog = model.catalog;
    if (!catalog || catalog <= 0) return { window: undefined, applied: false, text: "catalog window unknown; no change" };
    if (cap === undefined) return { window: catalog, applied: true, text: `→ ${formatTokens(catalog)} (full catalog)` };
    const target = Math.min(catalog, cap);
    if (model.maxTokens && target < model.maxTokens) {
        return { window: undefined, applied: false, text: `not applied: below the ${formatTokens(model.maxTokens)} output allowance` };
    }
    if (cap >= catalog) return { window: catalog, applied: true, text: `→ ${formatTokens(catalog)} · no effect (catalog ≤ cap)` };
    return { window: target, applied: true, text: `→ ${formatTokens(target)} · ${Math.round((100 * target) / catalog)}% of ${formatTokens(catalog)} catalog` };
}

export const describeState = (state: CapState): string =>
    state.enabled ? `ON ${formatTokens(activeCap(state))}` : `OFF${state.cap !== undefined ? ` (last ${formatTokens(state.cap)})` : ""}`;

const isCurrent = (cap: number | undefined, state: CapState) =>
    cap === undefined ? !state.enabled : state.enabled && activeCap(state) === cap;

export interface CapCompletion {
    value: string;
    label: string;
    description?: string;
}

/** Digits typed so far → plausible caps: `6` → 60k, 600k, 6m. */
function numberSuggestions(text: string): number[] {
    if (!/^\d+(?:\.\d+)?$/.test(text)) return [];
    const base = Number(text);
    const candidates = [base, base * 1_000, base * 10_000, base * 100_000, base * 1_000_000]
        .map(value => Math.round(value))
        .filter(value => Number.isSafeInteger(value) && value >= MIN_CAP && value <= MAX_CAP);
    return [...new Set(candidates)].slice(0, 4);
}

/** Tab completion for `/context-cap <prefix>`, with a per-model preview on every item. */
export function capCompletions(prefix: string, state: CapState, model: ModelInfo): CapCompletion[] {
    const typed = prefix.trim().toLowerCase();
    const items: CapCompletion[] = [];
    const add = (value: string, label: string, description: string) => {
        if (!items.some(item => item.value === value)) items.push({ value, label, description });
    };
    const mark = (cap: number | undefined) => (isCurrent(cap, state) ? "● " : "");
    for (const preset of CAP_PRESETS) {
        if (!preset.value.startsWith(typed)) continue;
        add(preset.value, `${mark(preset.cap)}${preset.label}`, `${previewCap(preset.cap, model).text} · ${preset.note}`);
    }
    for (const [value, description] of [
        ["status", `Current: ${describeState(state)} · show model, catalog and session windows`],
        ["on", `Turn the cap on at ${formatTokens(activeCap(state))} · ${previewCap(activeCap(state), model).text}`],
        ["off", `No limit · ${previewCap(undefined, model).text}`],
    ] as const) {
        if (value.startsWith(typed)) add(value, value, description);
    }
    if (typed) {
        const exact = parseCapValue(typed);
        if (typeof exact === "number") add(capArgument(exact), `${mark(exact)}${formatTokens(exact)}`, `${previewCap(exact, model).text} · custom`);
        for (const tokens of numberSuggestions(typed)) {
            add(capArgument(tokens), `${mark(tokens)}${formatTokens(tokens)}`, `${previewCap(tokens, model).text} · custom`);
        }
        if (!items.length && typeof exact === "string") add(typed, typed, exact);
    }
    return items;
}

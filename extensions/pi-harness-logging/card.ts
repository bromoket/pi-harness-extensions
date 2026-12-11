/**
 * Shared transcript card for harness notices and reports (a library module beside the shared logger).
 *
 *   ╭─ ◆ Title ──────────────────────────── meta ─╮
 *   │ body line                                   │
 *   ╰───────────────────────────── ctrl+o more ───╯
 *
 * Body lines may carry ANSI styling; they are wrapped, then truncated, so no row exceeds the width.
 * Below MIN_FRAMED columns the frame is dropped and only the glyph, title and body remain.
 */
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

export type CardTone = "accent" | "success" | "warning" | "error";
export type CardTheme = { fg(role: any, text: string): string; bold?(text: string): string };
export type CardSpec = {
    tone: CardTone;
    glyph: string;
    title: string;
    /** Right side of the top rule, e.g. "quota · 21:40"; dropped when the title needs the room. */
    meta?: string;
    /** Bottom rule hint, e.g. "ctrl+o details". */
    hint?: string;
    body: readonly string[];
};

const MIN_FRAMED = 12;

function wrapped(lines: readonly string[], width: number): string[] {
    return lines.flatMap(line => (line === "" ? [""] : wrapTextWithAnsi(line, width).map(part => truncateToWidth(part, width, ""))));
}

export function renderCard(spec: CardSpec, width: number, theme: CardTheme): string[] {
    const safe = Math.max(1, Math.floor(Number.isFinite(width) ? width : 1));
    const bold = (text: string) => theme.bold?.(text) ?? text;
    if (safe < MIN_FRAMED) return wrapped([`${spec.glyph} ${spec.title}`, ...spec.body], safe);
    const frame = (text: string) => theme.fg("borderAccent", text);
    const inner = safe - 4;
    const title = ` ${theme.fg(spec.tone, spec.glyph)} ${bold(theme.fg(spec.tone, truncateToWidth(spec.title, Math.max(1, safe - 8), "…")))} `;
    const metaText = spec.meta ? ` ${theme.fg("dim", spec.meta)} ` : "";
    const meta = metaText && visibleWidth(title) + visibleWidth(metaText) + 5 <= safe ? metaText : "";
    const topFill = Math.max(1, safe - 4 - visibleWidth(title) - visibleWidth(meta));
    const top = truncateToWidth(frame("╭─") + title + frame("─".repeat(topFill)) + meta + frame("─╮"), safe, "");
    const hintText = spec.hint ? ` ${theme.fg("dim", spec.hint)} ` : "";
    const hint = hintText && visibleWidth(hintText) + 4 <= safe ? hintText : "";
    const bottom = frame("╰" + "─".repeat(safe - 3 - visibleWidth(hint))) + hint + frame("─╯");
    const rows = wrapped(spec.body, inner).map(line => `${frame("│")} ${line}${" ".repeat(Math.max(0, inner - visibleWidth(line)))} ${frame("│")}`);
    return [top, ...rows, bottom];
}

/** Expand key label from the host's renderer options, falling back to Pi's default binding. */
export function expandKey(options: unknown): string {
    const keyText = (options as { keyText?: (binding: string) => string } | undefined)?.keyText;
    try {
        return (typeof keyText === "function" && keyText("app.tools.expand")) || "ctrl+o";
    } catch {
        return "ctrl+o";
    }
}

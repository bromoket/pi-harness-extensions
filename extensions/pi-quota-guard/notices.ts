import { stripVTControlCharacters } from "node:util";
import { renderCard } from "../pi-harness-logging/card.ts";
import { ZONE } from "./zone.ts";

type Level = "info" | "warning" | "error" | "success";
type Notice = { level: Level; title: string; body: string; actions?: string[]; at?: number };
type Theme = { fg(role: string, text: string): string; bold?(text: string): string };
type Context = { hasUI?: boolean; ui?: { notify?: (text: string, type: "info" | "warning" | "error") => void } };
const TYPE = "pi-harness-notice";
const levels = {
    info: { tone: "accent", glyph: "◆", title: "Update" },
    warning: { tone: "warning", glyph: "!", title: "Attention" },
    error: { tone: "error", glyph: "✕", title: "Action failed" },
    success: { tone: "success", glyph: "✓", title: "Done" },
} as const;
const clean = (text: string) => stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "").replace(/\t/g, "  ");
const clock = (at: number | undefined) => typeof at === "number" && Number.isFinite(at) && at > 0
    ? new Intl.DateTimeFormat("en-GB", { timeZone: ZONE, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(at) : undefined;

/** Presentation only: entries never become provider messages, prompts, or scheduling authority. */
export function noticeComponent(notice: Notice, theme: Theme) {
    let cached: { width: number; lines: string[] } | undefined;
    return {
        invalidate() { cached = undefined; },
        render(width: number): string[] {
            const safe = Math.max(1, Math.floor(Number.isFinite(width) ? width : 1));
            if (cached?.width === safe) return cached.lines;
            const style = levels[notice.level] ?? levels.info;
            const body = clean(notice.body ?? "").split("\n").map(line => theme.fg("text", line));
            const actions = (notice.actions ?? []).map(action => theme.fg("accent", `→ ${clean(action)}`));
            const lines = renderCard({
                tone: style.tone, glyph: style.glyph, title: clean(notice.title ?? style.title).replace(/\s+/g, " "),
                meta: clock(notice.at), body: [...body, ...actions],
            }, safe, theme);
            cached = { width: safe, lines };
            return lines;
        },
    };
}

/** Public Pi custom-entry API, with exact plain-notification fallback for noninteractive/older hosts. */
export function createNoticePublisher(pi: Record<string, any>, now: () => number = Date.now) {
    const rich = typeof pi.registerEntryRenderer === "function" && typeof pi.appendEntry === "function";
    if (rich) pi.registerEntryRenderer(TYPE, (entry: { data?: Notice }, _options: unknown, theme: Theme) =>
        noticeComponent(entry.data ?? { level: "info", title: "Update", body: "" }, theme));
    return (ctx: Context | undefined, text: string, level: Level = "info", title: string = levels[level].title): void => {
        if (!ctx) return;
        if (rich && ctx.hasUI !== false) {
            try { pi.appendEntry(TYPE, { level, title, body: text, at: now() }); return; }
            catch { /* Preserve the notice through the native fallback if entry persistence fails. */ }
        }
        ctx.ui?.notify?.(text, level === "success" ? "info" : level);
    };
}

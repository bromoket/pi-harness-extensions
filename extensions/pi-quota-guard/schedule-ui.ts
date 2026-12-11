import { stripVTControlCharacters } from "node:util";
import { SelectList, truncateToWidth, wrapTextWithAnsi, type Component, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";
import { countdown, formatResetClock, type s_schedule } from "./panels.ts";
import { ZONE } from "./zone.ts";

const clean = (text: string) => stripVTControlCharacters(text).replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
type BoardRole = "accent" | "muted" | "dim" | "text" | "warning";
const defaultHelp = { title: "Saved schedules", body: "Inspect due time, delivery type and recurrence. Nothing runs just by opening this board.", example: "/schedule list" };
const help: Record<string, { title: string; body: string; example: string }> = {
    list: defaultHelp,
    remind: { title: "Reminder · notification only", body: "Notification only. No model turn, model cost or tool execution. The time is a delay from now.", example: "/schedule remind 30m Take a break" },
    message: { title: "Message · normal agent turn", body: "Queues a normal agent turn. Model cost and tools may apply under this session's permissions; it is not a harmless notification.", example: "/schedule message 2h Review remaining work" },
    every: { title: "Recurring delivery", body: "Repeats until cancelled. Time: an interval (60m) or a quota-reset binding (on <provider> <window>[+60s], repeats at every reset). Delivery: remind (notification), message (agent turn), command (shell), refresh (quota fetch). Cancel by id here or /schedule cancel <id>. (notification only) or message (normal agent turn). Cancel by id in this board or /schedule cancel <id>.", example: "/schedule every 60m remind Check progress" },
    add: { title: "Quota reminder", body: "Legacy notification-only reminder for a named provider/window. It does not fetch quota or start a model turn. Choose Refresh quota to fetch/report available data while respecting cooldowns.", example: "/schedule add claude 5h 30m" },
    refresh: { title: "Quota refresh · no model turn", body: "Fetch and report quota at the chosen time; no model turn. Provider cooldowns still apply, and unavailable data stay labelled unavailable.", example: "/schedule refresh claude 30m" },
};

function scheduleItems(schedules: s_schedule[], nowMs: number) {
    return [
        { value: "list", label: "List schedules", description: "Due times, recurrence and delivery" },
        { value: "remind", label: "Create reminder", description: "Notification only; no model turn" },
        { value: "message", label: "Schedule message", description: "Normal agent turn; cost/tools may apply" },
        { value: "every", label: "Recurring schedule", description: "Repeat until cancelled" },
        { value: "add", label: "Quota reminder", description: "Notification only; no quota fetch" },
        { value: "refresh", label: "Schedule quota refresh", description: "Fetch quota; no model turn" },
        ...[...schedules].sort((a, b) => a.at - b.at).map(entry => ({ value: `cancel ${entry.id}`, label: `${entry.automatic ? "Auto-continue" : clean(entry.note ?? entry.provider)}${entry.interval ? " (repeats)" : ""}`, description: `${formatResetClock(entry.at)} · ${entry.at * 1000 <= nowMs ? "due" : `in ${countdown(entry.at, nowMs)}`} · Enter cancels` })),
    ];
}

function selectionHelp(selected: string, schedules: s_schedule[]) {
    const entry = selected.startsWith("cancel ") ? schedules.find(item => selected === `cancel ${item.id}`) : undefined;
    if (!entry) return { ...(help[selected] ?? defaultHelp), caution: selected === "message" };
    const effect = entry.automatic || entry.kind === "message"
        ? "Delivery is a normal agent turn; model cost and tools may apply." : "No model turn is sent by cancelling.";
    return {
        title: `Cancel ${clean(entry.id)}`, caution: true,
        body: `Enter cancels this saved schedule${entry.interval ? " and its future repetitions" : ""}. It cannot undo a message already dispatched. ${effect}`,
        example: `/schedule cancel ${clean(entry.id)}`,
    };
}

/** Temporary keyboard board; never takes over the persistent editor/footer/sidebar or schedules work. */
export function scheduleBoard(tui: { requestRender(): void }, theme: { fg(role: BoardRole, text: string): string }, schedules: s_schedule[], nowMs: number, done: (value: string | undefined) => void): Component & { handleInput(data: string): void; handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined } {
    const list = new SelectList(scheduleItems(schedules, nowMs), 8, {
        selectedPrefix: text => theme.fg("accent", text), selectedText: text => theme.fg("accent", text),
        description: text => theme.fg("muted", text), scrollInfo: text => theme.fg("dim", text), noMatch: text => theme.fg("dim", text),
    }, { minPrimaryColumnWidth: 24, maxPrimaryColumnWidth: 32 });
    list.onSelect = item => done(item.value);
    list.onCancel = () => done(undefined);
    let listOffset = 0, listRows = 0;
    return {
        render(width) {
            const safe = Math.max(1, Math.floor(Number.isFinite(width) ? width : 1));
            const wrap = (text: string, role: BoardRole) => wrapTextWithAnsi(text, safe).map(line => theme.fg(role, truncateToWidth(line, safe, "")));
            const rows = [...wrap(`✦ SCHEDULES · ${schedules.length} saved`, "accent"), ...wrap(`Times: ${ZONE} · 00:30 = next occurrence · on <provider> <window> binds to quota resets`, "dim")];
            if (!schedules.length) rows.push(...wrap("No schedules yet. Choose an action below; examples follow your selection.", "muted"));
            rows.push(theme.fg("dim", "─".repeat(safe)));
            listOffset = rows.length;
            const choices = list.render(safe); listRows = choices.length;
            rows.push(...choices, "");
            const selectedHelp = selectionHelp(list.getSelectedItem()?.value ?? "list", schedules);
            rows.push(...wrap(selectedHelp.title, "accent"), ...wrap(selectedHelp.body, selectedHelp.caution ? "warning" : "muted"), ...wrap(`Example: ${selectedHelp.example}`, "text"), "",
                ...wrap("↑↓ move · Enter select/cancel · Esc close", "dim"));
            return rows.map(row => truncateToWidth(row, safe, ""));
        },
        handleInput(data) { list.handleInput(data); tui.requestRender(); },
        handleMouse(event) {
            if (event.y < listOffset || event.y >= listOffset + listRows) return undefined;
            const result = list.handleMouse({ ...event, y: event.y - listOffset });
            if (result?.handled) tui.requestRender();
            return result;
        },
        invalidate() { list.invalidate(); },
    };
}

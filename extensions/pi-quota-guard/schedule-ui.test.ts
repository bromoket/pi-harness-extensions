import { ZONE } from "./zone.ts";
import { expect, test } from "bun:test";
import { visibleWidth } from "@earendil-works/pi-tui";
const theme = { fg: (_role: string, text: string) => text };
test("schedule help follows selection and explains examples, recurrence and model side effects", async () => {
    const { scheduleBoard } = await import("./schedule-ui.ts");
    const board = scheduleBoard({ requestRender() {} }, theme, [], Date.parse("2026-11-03T06:00:00Z"), () => {});
    expect(board.render(80).join("\n")).toContain("No schedules yet");
    expect(board.render(80).join("\n")).toContain(ZONE);
    board.handleInput("\x1b[B");
    let text = board.render(80).join("\n");
    expect(text).toContain("/schedule remind 30m Take a break");
    expect(text).toContain("Notification only");
    board.handleInput("\x1b[B"); text = board.render(80).join("\n");
    expect(text).toContain("normal agent turn"); expect(text).toContain("cost"); expect(text).toContain("tools");
    board.handleInput("\x1b[B"); text = board.render(80).join("\n");
    expect(text).toContain("until cancelled"); expect(text).toContain("/schedule every 60m remind");
    board.handleInput("\x1b[B"); text = board.render(80).join("\n");
    expect(text).toContain("notification-only"); expect(text).toMatch(/does not fetch\s+quota/);
    const { parseScheduleArgs } = await import("./panels.ts");
    expect(parseScheduleArgs("add claude 5h 30m", Date.now())).toHaveProperty("schedule.kind", "reset");
    expect(parseScheduleArgs("refresh claude 30m", Date.now())).toHaveProperty("schedule.kind", "check");
    board.handleInput("\x1b[B"); text = board.render(80).join("\n");
    expect(text).toContain("/schedule refresh claude 30m"); expect(text).toContain("no model turn");
    for (const width of [28, 39, 44, 80, 120]) expect(board.render(width).every(row => visibleWidth(row) <= width)).toBe(true);
});

test("schedule mouse hit testing excludes the explanatory header and selects the matching row", async () => {
    const { scheduleBoard } = await import("./schedule-ui.ts");
    let result: string | undefined;
    const board = scheduleBoard({ requestRender() {} }, theme, [], Date.now(), value => { result = value; });
    const rows = board.render(80), y = rows.findIndex(row => row.includes("Schedule quota refresh"));
    const event = { type: "click" as const, button: "left" as const, x: 3, y, screenX: 3, screenY: y, width: 80, height: rows.length, shift: false, alt: false, ctrl: false };
    expect(board.handleMouse({ ...event, y: 0 })).toBeUndefined(); expect(result).toBeUndefined();
    expect(board.handleMouse(event)?.handled).toBe(true); expect(result).toBe("refresh");
});

test("schedule board renders narrow widths and native keyboard selection/cancel", async () => {
    const { scheduleBoard } = await import("./schedule-ui.ts");
    let result: string | undefined, renders = 0;
    const board = scheduleBoard({ requestRender: () => renders++ }, theme, [], Date.now(), value => result = value);
    expect(board.render(30).every(row => visibleWidth(row) <= 30)).toBe(true);
    expect(board.render(80).join("\n")).toContain("SCHEDULES");
    board.handleInput("\x1b[B"); board.handleInput("\x1b[B"); board.handleInput("\r");
    expect(result).toBe("message"); expect(renders).toBeGreaterThan(0);
    const cancelled = scheduleBoard({ requestRender() {} }, theme, [], Date.now(), value => result = value);
    cancelled.handleInput("\x1b"); expect(result).toBeUndefined();
});

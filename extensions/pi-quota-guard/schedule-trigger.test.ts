import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isSchedule, loadSchedules, mutateSchedules, parseScheduleArgs, resolveTriggerSchedule, scheduleTime, WINDOW_SPAN, type s_schedule } from "./panels";

const NOW = Date.parse("2026-11-19T22:00:00Z");            // 23:00 in Budapest (UTC+1, winter)
const schedule = (overrides: Partial<s_schedule> = {}): s_schedule => ({
    id: "s-t", kind: "reminder", provider: "claude", at: NOW / 1000 + 3600, automatic: false, ...overrides,
});

test("scheduleTime: wall clock resolves to the next occurrence in the schedule timezone", () => {
    // NOW = 23:00 Budapest. "22:30" already passed today → tomorrow 22:30 Budapest (21:30Z).
    expect(scheduleTime("22:30", NOW)).toBe(Date.parse("2026-11-20T21:30:00Z") / 1000);
    // "23:30" is later today.
    expect(scheduleTime("23:30", NOW)).toBe(Date.parse("2026-11-19T22:30:00Z") / 1000);
    expect(scheduleTime("00:15", NOW)).toBe(Date.parse("2026-11-19T23:15:00Z") / 1000);
    expect(scheduleTime("07:30:15", NOW)).toBe(Date.parse("2026-11-20T06:30:15Z") / 1000);
    for (const bad of ["24:00", "12:60", "nope", "00:30pm"]) expect(scheduleTime(bad, NOW)).toBeUndefined();
    // Relative seconds still work.
    expect(scheduleTime("150s", NOW)).toBe(NOW / 1000 + 150);
});

test("parseScheduleArgs: relative, absolute and on-binding forms for message/remind/command", () => {
    expect(parseScheduleArgs("remind 150s stretch", NOW)).toMatchObject({ schedule: { kind: "reminder", note: "stretch" } });
    expect(parseScheduleArgs("command 00:30 rsync -a ~/notes /mnt/data_1/", NOW))
        .toMatchObject({ schedule: { kind: "command", note: "rsync -a ~/notes /mnt/data_1/", at: Date.parse("2026-11-19T23:30:00Z") / 1000 } });
    const bound = parseScheduleArgs("message on claude 5h +60s Continue the work", NOW);
    expect(bound).toMatchObject({ schedule: {
        kind: "message", note: "Continue the work", provider: "claude", window: "5h",
        at: NOW / 1000 + WINDOW_SPAN["5h"],
        trigger: { type: "quota-reset", provider: "claude", window: "5h", offsetSeconds: 60, repeat: false },
    } });
    expect(parseScheduleArgs("remind on chatgpt 7d ping", NOW)).toMatchObject({
        schedule: { trigger: { provider: "chatgpt", window: "7d", offsetSeconds: 0 } } });
    expect(parseScheduleArgs("command on claude 5h backup.sh", NOW)).toMatchObject({ schedule: { kind: "command", note: "backup.sh" } });
    expect(parseScheduleArgs("refresh claude on 5h", NOW)).toMatchObject({
        schedule: { kind: "check", provider: "claude", trigger: { offsetSeconds: 60 }, note: undefined } });
    // Legacy forms keep working.
    expect(parseScheduleArgs("add claude 5h 30m", NOW)).toHaveProperty("schedule.kind", "reset");
    expect(parseScheduleArgs("message 2h Review", NOW)).toHaveProperty("schedule.kind", "message");
    expect(parseScheduleArgs("every on claude 5h +2m remind check", NOW)).toMatchObject({
        schedule: { kind: "reminder", interval: WINDOW_SPAN["5h"], trigger: { repeat: true, offsetSeconds: 120 } } });
    expect(parseScheduleArgs("every 60m command snapshot", NOW)).toMatchObject({ schedule: { kind: "command", interval: 3600 } });
    // Errors.
    for (const bad of ["command", "command 2h", "message on evil 5h hi", "message on claude 9h hi", "message on claude 5h +9d hi",
        "refresh all on 5h", "every on claude 5h", "message on claude 5h", "add claude 5h on +999d"])
        expect(parseScheduleArgs(bad, NOW)).toHaveProperty("error");
});

test("isSchedule accepts the new kinds and a valid trigger, rejects malformed ones", () => {
    expect(isSchedule(schedule({ kind: "command", note: "true" }))).toBe(true);
    expect(isSchedule(schedule({ trigger: { type: "quota-reset", provider: "claude", window: "5h", offsetSeconds: 60, repeat: false } }))).toBe(true);
    expect(isSchedule(schedule({ trigger: { type: "quota-reset", provider: "claude", window: "5h", offsetSeconds: 60, repeat: false, boundResetAt: NOW / 1000 + 18000 } }))).toBe(true);
    for (const bad of [
        schedule({ trigger: { type: "quota-reset", provider: "evil" as never, window: "5h", offsetSeconds: 0, repeat: false } }),
        schedule({ trigger: { type: "quota-reset", provider: "claude", window: "9h" as never, offsetSeconds: 0, repeat: false } }),
        schedule({ trigger: { type: "quota-reset", provider: "claude", window: "5h", offsetSeconds: -1, repeat: false } }),
        schedule({ trigger: { type: "quota-reset", provider: "claude", window: "5h", offsetSeconds: 0, repeat: "yes" } as never }),
        schedule({ kind: "chaos" as never }),
    ]) expect(isSchedule(bad)).toBe(false);
});

test("resolveTriggerSchedule: adopt, wait for the bound instant, knowledge gate, fire", () => {
    const bound = NOW / 1000 + 18000;
    const trigger = { type: "quota-reset" as const, provider: "claude" as const, window: "5h" as const, offsetSeconds: 60, repeat: false };
    // No live data yet: wait 5 min, no adoption.
    expect(resolveTriggerSchedule(trigger, { resetAt: undefined, observedAt: undefined }, NOW)).toEqual({ decision: "wait", at: NOW / 1000 + 300 });
    // First sighting adopts the visible reset instant.
    const adopted = resolveTriggerSchedule(trigger, { resetAt: bound, observedAt: NOW / 1000 }, NOW);
    expect(adopted).toMatchObject({ decision: "wait", at: bound + 60, adoptBound: bound });
    // Due + knowledge spans the bound → fire.
    expect(resolveTriggerSchedule({ ...trigger, boundResetAt: bound }, { resetAt: bound, observedAt: bound - 120 }, (bound + 60) * 1000 + 500))
        .toEqual({ decision: "fire" });
    // Knowledge predates the bound by > 5 min → wait for a fresher cache read.
    expect(resolveTriggerSchedule({ ...trigger, boundResetAt: bound }, { resetAt: bound, observedAt: bound - 400 }, (bound + 60) * 1000 + 500))
        .toEqual({ decision: "wait", at: bound + 120.5, adoptBound: undefined });
    // Never fires before the bound + offset.
    expect(resolveTriggerSchedule({ ...trigger, boundResetAt: bound }, { resetAt: bound, observedAt: bound }, (bound + 59) * 1000))
        .toMatchObject({ decision: "wait" });
});

test("store round-trip: trigger schedules persist, repeat entries re-arm after fire, binding updates persist", () => {
    const root = mkdtempSync(join(tmpdir(), "schedule-trigger-"));
    try {
        const bound = NOW / 1000 + 18000;
        const entry = schedule({ id: "trig", kind: "reminder", note: "check", interval: WINDOW_SPAN["5h"],
            trigger: { type: "quota-reset", provider: "claude", window: "5h", offsetSeconds: 60, repeat: true, boundResetAt: bound } }) as s_schedule;
        expect(isSchedule(entry)).toBe(true);
        expect(mutateSchedules(root, { action: "add", schedules: [entry], owner: "sess" }).ok).toBe(true);
        expect(loadSchedules(root)).toHaveLength(1);
        // Fire: the repeat entry is re-added one nominal span after the old bound.
        const fired = mutateSchedules(root, { action: "fire", expected: entry, now: (bound + 60) / 1, owner: "sess" });
        expect(fired.ok).toBe(true);
        const readded = fired.schedules.find(x => x.id === "trig")!;
        expect(readded).toBeDefined();
        // fire re-adds at entry.at + ceil((now - entry.at)/interval) * interval
        expect(readded!.at).toBe(entry.at + WINDOW_SPAN["5h"]);
        expect(readded!.trigger).toMatchObject({ repeat: true });
        // Rebind to the true next reset.
        const nextBound = bound + WINDOW_SPAN["5h"] - 600;
        const rebound = mutateSchedules(root, { action: "reschedule", expected: readded!, at: nextBound + 60, owner: "sess" });
        expect(rebound.ok).toBe(true);
        expect(rebound.schedules.find(x => x.id === "trig")!.at).toBe(nextBound + 60);
        // Adoption round-trip: reschedule with an adopted bound persists it.
        const adopter = schedule({ id: "adopt", trigger: { type: "quota-reset", provider: "claude", window: "7d", offsetSeconds: 0, repeat: false } });
        expect(mutateSchedules(root, { action: "add", schedules: [adopter], owner: "sess" }).ok).toBe(true);
        const adopted = mutateSchedules(root, { action: "reschedule", expected: adopter, at: NOW / 1000 + 7200, owner: "sess" });
        expect(adopted.ok).toBe(true);
        // The stored entry carries the trigger through a reschedule.
        expect(loadSchedules(root).find(x => x.id === "adopt")!.trigger).toBeDefined();
    } finally { rmSync(root, { recursive: true, force: true }); }
});

import { afterEach, expect, test } from "bun:test";
import { rmSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pruneForeignSchedules } from "./panels";
import { mutateSchedules, loadSchedules, readScheduleStoreFull } from "./panels";

const roots: string[] = [];
const cleanup = () => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); };
afterEach(cleanup);

const SESSION_A = "a-session";
const SESSION_B = "b-session";
const FUTURE = 3_000_000_000;
const PAST = 1_000_000_000;
const NOW_SECONDS = 2_000_000_000;
const FUTURE_SECONDS = 4_000_000_000;

const schedule = (overrides: Partial<any> = {}) => ({
    id: overrides.id ?? "s-1", kind: "reminder" as const, provider: "claude" as const,
    at: FUTURE, automatic: false, ...overrides,
});

test("pruneForeignSchedules retires sessionless and foreign-session entries", () => {
    const stored = [
        schedule({ id: "s-own", sessionId: SESSION_A }),
        schedule({ id: "s-foreign", sessionId: SESSION_B }),
        schedule({ id: "s-legacy" }), // sessionless → never surfaces in another process
    ];
    const pruned = pruneForeignSchedules({ schedules: stored }, SESSION_A, NOW_SECONDS);
    // future foreign rows survive (their owning session may still act); past-due foreign rows are ghosts
    expect(pruned.keep.map((s) => s.id)).toEqual(["s-own", "s-foreign"]);
    expect(pruned.retire.map((s) => s.id)).toEqual(["s-legacy"]);

    const expired = pruneForeignSchedules({ schedules: stored }, SESSION_A, FUTURE_SECONDS);
    expect(expired.retire.map((s) => s.id)).toEqual(["s-foreign", "s-legacy"]);
    expect(expired.keep.map((s) => s.id)).toEqual(["s-own"]);
});

test("prune action persists retire entries into the store high-watermark", () => {
    const root = mkdtempSync(join(tmpdir(), "quota-ghost-")); roots.push(root);
    const foreign = schedule({ id: "s-ghost", sessionId: SESSION_B, at: PAST }); // dead session, past due → ghost
    mutateSchedules(root, { action: "add", schedules: [foreign], owner: SESSION_B });
    const storedBefore = loadSchedules(root);
    expect(storedBefore.some((s) => s.id === "s-ghost")).toBe(true);

    const pruned = pruneForeignSchedules({ schedules: storedBefore }, SESSION_A, NOW_SECONDS);
    mutateSchedules(root, { action: "prune", entries: pruned.retire, owner: SESSION_A });
    const storedAfter = loadSchedules(root);
    expect(storedAfter.some((s) => s.id === "s-ghost")).toBe(false);
    // high-watermark keeps the retired id so transcripts cannot resurrect it
    expect(Object.keys(readScheduleStoreFull(root).retired)).toContain("s-ghost");
});

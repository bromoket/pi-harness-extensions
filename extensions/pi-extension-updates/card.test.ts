import { describe, expect, test } from "bun:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { UpdateResult } from "./check.ts";
import extensionUpdates, { ENTRY, renderCard, type ReportEntry } from "./index.ts";

// Synthetic results in the shapes check.ts produces.
const commit = (sha: string, subject: string) => ({ sha, date: "2026-12-11", subject });
const behind: UpdateResult = {
    name: "nicobailon/pi-subagents", repo: "nicobailon/pi-subagents", branch: "main", kind: "git", installed: commit("06f61ab", "x"),
    behind: 6, commits: Array.from({ length: 6 }, (_, i) => commit(`aaaaa${i}0`, `fix: change ${i}`)), upstreamHead: commit("aaaaa00", "fix: change 0"),
};
const current: UpdateResult = {
    name: "bromoket/pi-atelier", repo: "michaelmjhhhh/pi-atelier", branch: "main", kind: "fork", installed: commit("5dfc8c0", "m"), ours: 8,
    behind: 0, commits: [], upstreamHead: commit("6ebcd02", "up"),
};
const data: ReportEntry = { checkedAt: Date.parse("2026-12-11T20:00:00Z"), results: [current, behind], trigger: "startup" };
const plain = { fg: (_tone: string, text: string) => text };

describe("extension report card", () => {
    test("a framed card: title rule with the summary, inset rows, closing rule with the expand hint", () => {
        const lines = renderCard(data, 140, plain, false, Date.parse("2026-12-11T20:02:00Z"));
        expect(lines[0]).toMatch(/^╭─ ↑ Extensions ─+ 2 packages · 1 with new upstream commits · checked .* ─╮$/);
        expect(lines.at(-1)).toMatch(/^╰─+ ctrl\+o more ─╯$/);
        expect(lines[1]).toMatch(/^│  \+ pi-subagents /);
        expect(lines.filter((l) => /fix: change/.test(l))).toHaveLength(3);
        expect(lines.some((l) => l.includes("... 3 more"))).toBe(true);
        expect(lines.every((l) => visibleWidth(l) <= 140)).toBe(true);
    });

    test("expanded shows up to ten subjects and drops the hint", () => {
        const lines = renderCard(data, 140, plain, true);
        expect(lines.filter((l) => /fix: change/.test(l))).toHaveLength(6);
        expect(lines.at(-1)).toMatch(/^╰─+╯$/);
        expect(renderCard({ ...data, results: [current] }, 140, plain, false)[0]).toMatch(/^╭─ ✓ Extensions /);
    });

    test("narrow terminals stay within the width", () => {
        expect(renderCard(data, 50, plain, false).every((l) => visibleWidth(l) <= 50)).toBe(true);
    });

    test("registers an entry renderer that draws stored entries and ignores malformed ones", () => {
        const renderers = new Map<string, Function>();
        extensionUpdates({
            on() {}, registerCommand() {}, appendEntry() {},
            registerEntryRenderer: (type: string, fn: Function) => renderers.set(type, fn),
        } as never);
        const renderer = renderers.get(ENTRY)!;
        expect(renderer({ data }, { expanded: false }, plain).render(120)[0]).toContain("Extensions");
        expect(renderer({ data: { nope: 1 } }, { expanded: false }, plain).render(120)).toEqual([]);
    });
});

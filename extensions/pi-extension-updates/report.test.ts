import { describe, expect, test } from "bun:test";
import type { UpdateResult } from "./check.ts";
import { displayName, reportLines, type Tone } from "./report.ts";

// Synthetic results in the shapes check.ts produces.
const commit = (sha: string, subject: string) => ({ sha, date: "2026-12-11", subject });
const results: UpdateResult[] = [
    { name: "bromoket/pi-atelier", repo: "michaelmjhhhh/pi-atelier", branch: "main", kind: "fork", installed: commit("5dfc8c0", "merge"), ours: 8,
      behind: 0, commits: [], upstreamHead: commit("6ebcd02", "up"),
      source: { repo: "bromoket/pi-atelier", sha: "5dfc8c0", commits: [commit("aaaaaaa", "fix: one of ours"), commit("bbbbbbb", "fix: another")] } },
    { name: "nicobailon/pi-subagents", repo: "nicobailon/pi-subagents", branch: "main", kind: "git", installed: commit("06f61ab", "x"),
      behind: 5, commits: [commit("bdce6e9", "fix(render): one"), commit("163e69f", "fix(widget): two"), commit("aed2530", "fix(resume): three"), commit("1111111", "four")],
      upstreamHead: commit("bdce6e9", "fix(render): one") },
    { name: "pi-chrome", repo: "tianrendong/pi-chrome", branch: "main", kind: "npm", installed: { ...commit("", ""), version: "0.15.58" },
      behind: 0, commits: [], error: "no tag or release commit for 0.15.58 upstream" },
];
const plain = (_tone: Tone, text: string) => text;

describe("extension report", () => {
    test("summarises, then lists failures first, behind packages next, with installed checkout and upstream head", () => {
        const lines = reportLines(results, 200, plain, { checkedAt: Date.parse("2026-12-11T20:00:00Z"), now: Date.parse("2026-12-11T20:03:00Z") });
        expect(lines[0]).toContain("Extensions · 3 packages · 1 with new upstream commits · 1 unchecked · checked");
        expect(lines[0]).toContain("(3m ago)");
        expect(lines[1]).toMatch(/^ x pi-chrome .*npm 0\.15\.58 .*not checked: no tag/);
        expect(lines[2]).toMatch(/^ \+ pi-subagents .*git 06f61ab .*nicobailon\/pi-subagents@main .*bdce6e9 2026-12-11 5 new upstream$/);
        expect(lines.slice(3, 6)).toEqual([
            "     bdce6e9 2026-12-11  fix(render): one",
            "     163e69f 2026-12-11  fix(widget): two",
            "     aed2530 2026-12-11  fix(resume): three",
        ]);
        expect(lines[6]).toBe("     ... 2 more (/extension-updates)");
        expect(lines[7]).toMatch(/^ = pi-atelier .*fork 5dfc8c0 \+8 ours .*michaelmjhhhh\/pi-atelier@main .*6ebcd02 2026-12-11 current$/);
        // Both sides of a fork: the upstream row above, our repository and commit below it.
        expect(lines[8]).toBe("     ↳ fork bromoket/pi-atelier@5dfc8c0 · +8 ours");
        expect(lines).toHaveLength(9);
    });

    test("all current reads as such, and the subject count is configurable", () => {
        const current = results.filter((r) => !r.error).map((r) => ({ ...r, behind: 0, commits: [] }));
        expect(reportLines(current, 200, plain)[0]).toBe("Extensions · 2 packages · all at upstream head");
        const ten = reportLines(results, 200, plain, { subjects: 10 });
        // Expanded: four upstream subjects, the fork line and our two commits under it.
        expect(ten.filter((l) => l.startsWith("     ") && !l.includes("more"))).toHaveLength(7);
        expect(ten).toContain("         aaaaaaa 2026-12-11  fix: one of ours");
        const single = [{ ...results[0], ours: 1, source: { repo: "bromoket/pi-atelier", sha: "5dfc8c0", commits: [commit("aaaaaaa", "fix: one of ours")] } }];
        expect(reportLines(single, 200, plain)[2]).toBe("     ↳ fork bromoket/pi-atelier@5dfc8c0 · +1 ours: fix: one of ours");
        expect(ten.some((l) => l.includes("more"))).toBe(true);
    });

    test("lines are cut to the width by the supplied fitter; names drop the owner except for npm", () => {
        const lines = reportLines(results, 40, plain, { fit: (line, width) => line.slice(0, width) });
        expect(lines.slice(1).every((l) => l.length <= 40)).toBe(true);
        expect(displayName(results[0])).toBe("pi-atelier");
        expect(displayName(results[2])).toBe("pi-chrome");
    });
});

import { describe, expect, test } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { pendingRelease, renderReleaseCard } from "./index.ts";
import { changelogUrl, checkPiRelease, compareVersions, parseChangelog, plainText, releaseLines, sectionsBetween, LATEST_VERSION_URL, type PiRelease } from "./pi-release.ts";

const CHANGELOG = `# Changelog

## [Unreleased]

### Added

- Not released yet

## [1.10.0] - 2026-12-14

### Breaking Changes

- \`pi.registerTool\` takes an options object; the positional form is gone ([#12700](https://github.com/earendil-works/pi/pull/12700))

### New Features

- **Session bookmarks**: \`/bookmark\` pins a point in the tree and \`/goto\` returns to it.
- **Faster resume**: sessions over 50 MB open in under a second.

### Added

- Added \`/bookmark\` and \`/goto\` for named points in the session tree
- Added a \`--resume-fast\` flag
  that skips the token recount
- Added \`pi.getBookmarks()\`
- Added *italic* handling

### Changed

- The footer shows the bookmark name

### Fixed

- Fixed one
- Fixed two

## [1.9.2] - 2026-12-12

### Fixed

- Fixed the update notice on Bun installs

## [1.9.1] - 2026-12-10

### Fixed

- Already installed
`;

const style = (_tone: string, text: string) => text;

describe("changelog parsing", () => {
    test("sections, groups, bullets and continuations, as plain text", () => {
        const sections = parseChangelog(CHANGELOG);
        expect(sections.map((s) => s.version)).toEqual(["1.10.0", "1.9.2", "1.9.1"]);
        const [latest] = sections;
        expect(latest?.date).toBe("2026-12-14");
        expect(latest?.groups["Breaking Changes"]).toEqual(["`pi.registerTool` takes an options object; the positional form is gone (#12700)"]);
        expect(latest?.groups["New Features"]?.[0]).toBe("Session bookmarks: `/bookmark` pins a point in the tree and `/goto` returns to it.");
        expect(latest?.groups.Added?.[1]).toBe("Added a `--resume-fast` flag that skips the token recount");
        expect(latest?.groups.Added?.[3]).toBe("Added italic handling");
        expect(latest?.groups.Fixed).toHaveLength(2);
    });

    test("plain text keeps link labels and code, drops emphasis", () => {
        expect(plainText("**Bold**: see [the docs](https://x.y) and `code_name`")).toBe("Bold: see the docs and `code_name`");
        expect(plainText("snake_case_name stays")).toBe("snake_case_name stays");
    });

    test("versions compare numerically and the range excludes the installed one", () => {
        expect(compareVersions("1.10.0", "1.9.2")).toBeGreaterThan(0);
        expect(compareVersions("1.9.1", "1.9.1")).toBe(0);
        expect(sectionsBetween(parseChangelog(CHANGELOG), "1.9.1", "1.10.0").map((s) => s.version)).toEqual(["1.10.0", "1.9.2"]);
        expect(sectionsBetween(parseChangelog(CHANGELOG), "1.9.1", "1.9.2").map((s) => s.version)).toEqual(["1.9.2"]);
    });
});

describe("release check", () => {
    function fetcher(routes: Record<string, { status?: number; body: unknown }>) {
        const calls: string[] = [];
        const fn = async (url: string) => {
            calls.push(url);
            const route = routes[url];
            if (!route) throw new Error(`unexpected ${url}`);
            const status = route.status ?? 200;
            return { ok: status < 400, status, json: async () => route.body, text: async () => String(route.body) };
        };
        return { fn, calls };
    }

    test("a newer release reads its changelog from the npm CDN, scoped to the versions in between", async () => {
        const { fn, calls } = fetcher({
            [LATEST_VERSION_URL]: { body: { version: "1.10.0", packageName: "@earendil-works/pi-coding-agent", note: "Big one" } },
            [changelogUrl("@earendil-works/pi-coding-agent", "1.10.0")]: { body: CHANGELOG },
        });
        const release = await checkPiRelease("1.9.1", fn);
        expect(calls).toHaveLength(2);
        expect(release).toMatchObject({ installed: "1.9.1", latest: "1.10.0", note: "Big one" });
        expect(release?.sections.map((s) => s.version)).toEqual(["1.10.0", "1.9.2"]);
        expect(release?.error).toBeUndefined();
    });

    test("the current release reads no changelog", async () => {
        const { fn, calls } = fetcher({ [LATEST_VERSION_URL]: { body: { version: "1.9.1" } } });
        expect(await checkPiRelease("1.9.1", fn)).toEqual({ installed: "1.9.1", latest: "1.9.1", sections: [] });
        expect(calls).toHaveLength(1);
    });

    test("an unreadable changelog still reports the release, with the reason", async () => {
        const { fn } = fetcher({
            [LATEST_VERSION_URL]: { body: { version: "1.10.0" } },
            [changelogUrl("@earendil-works/pi-coding-agent", "1.10.0")]: { status: 404, body: "" },
        });
        const release = await checkPiRelease("1.9.1", fn);
        expect(release?.latest).toBe("1.10.0");
        expect(release?.sections).toEqual([]);
        expect(release?.error).toBe("changelog: HTTP 404");
    });

    test("a failed version request is an error, not a silent 'current'", async () => {
        const { fn } = fetcher({ [LATEST_VERSION_URL]: { status: 503, body: {} } });
        expect(checkPiRelease("1.9.1", fn)).rejects.toThrow("HTTP 503");
    });
});

describe("release card", () => {
    const release = (): PiRelease => ({ installed: "1.9.1", latest: "1.10.0", sections: sectionsBetween(parseChangelog(CHANGELOG), "1.9.1", "1.10.0") });

    test("compact: breaking changes first, then up to three highlights, then counts", () => {
        expect(releaseLines(release(), style, false)).toEqual([
            "1.10.0 · 2026-12-14",
            "  ! `pi.registerTool` takes an options object; the positional form is gone (#12700)",
            "  + Session bookmarks",
            "  + Faster resume",
            "  + Added `/bookmark` and `/goto` for named points in the session tree",
            "    3 more additions · 1 change · 2 fixes",
            "1.9.2 · 2026-12-12",
            "    1 fix",
        ]);
    });

    test("expanded: every addition and change, fixes counted", () => {
        const lines = releaseLines(release(), style, true);
        expect(lines).toContain("  + Added `pi.getBookmarks()`");
        expect(lines).toContain("  + The footer shows the bookmark name");
        expect(lines).toContain("    2 fixes");
    });

    test("the card names the versions and the update command", () => {
        const theme = { fg: (_tone: string, text: string) => text };
        const lines = renderReleaseCard({ checkedAt: 0, release: release() }, 90, theme, false).map((line) => stripVTControlCharacters(line));
        expect(lines[0]).toContain("Pi 1.10.0 available");
        expect(lines[0]).toContain("installed 1.9.1 · pi update");
        expect(lines.at(-1)).toContain("ctrl+o all changes");
        expect(lines.every((line) => line.length <= 90)).toBe(true);
    });

    test("a cached release is pending only while it is newer than the running Pi", () => {
        const cached = release();
        expect(pendingRelease(cached, "1.9.1")).toBe(cached);
        expect(pendingRelease(cached, "1.9.2")?.sections.map((s) => s.version)).toEqual(["1.10.0"]);
        expect(pendingRelease(cached, "1.10.0")).toBeUndefined();
        expect(pendingRelease(undefined, "1.9.1")).toBeUndefined();
    });
});

import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { observeGrants } from "./grant-notices";

test("grant notices: silent on first sight and repeats, announced only when the count rises", () => {
    const root = mkdtempSync(join(tmpdir(), "grant-notices-"));
    try {
        // First observation ever: unknown history, recorded silently (session start must not notify).
        expect(observeGrants(root, "chatgpt", 1, 1)).toEqual({ announce: false, added: 0 });
        // Same count from this or any other session (shared ledger): silent.
        expect(observeGrants(root, "chatgpt", 1, 2)).toEqual({ announce: false, added: 0 });
        expect(observeGrants(root, "chatgpt", 1, 3).announce).toBe(false);
        // A new grant arrives: announced once.
        expect(observeGrants(root, "chatgpt", 2, 4)).toEqual({ announce: true, added: 1 });
        expect(observeGrants(root, "chatgpt", 2, 5).announce).toBe(false);
        // Spent: recorded silently, so a later re-grant is news again.
        expect(observeGrants(root, "chatgpt", 0, 6).announce).toBe(false);
        expect(observeGrants(root, "chatgpt", 1, 7)).toEqual({ announce: true, added: 1 });
        // Providers are independent.
        expect(observeGrants(root, "claude", 3, 8).announce).toBe(false);
        expect(observeGrants(root, "claude", 4, 9).announce).toBe(true);
        // Invalid counts never announce.
        expect(observeGrants(root, "claude", -1, 10).announce).toBe(false);
        expect(observeGrants(root, "claude", Number.NaN, 11).announce).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
});

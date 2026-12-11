import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSharedCache } from "./shared-cache";

const dir = () => mkdtempSync(join(tmpdir(), "shared-cache-"));

test("ten sessions share one fetch per TTL and all see the same body", async () => {
    const root = dir();
    try {
        const path = join(root, "cache.json");
        let clock = 1_000_000, calls = 0;
        const fetcher = async () => { calls++; await new Promise(r => setTimeout(r, 30)); return { v: calls }; };
        const sessions = Array.from({ length: 10 }, () => createSharedCache({ path, now: () => clock }));
        const first = await Promise.all(sessions.map(cache => cache.get("/v1/quota", 1000, fetcher)));
        expect(calls).toBe(1);                                   // one checker request for the whole machine
        expect(new Set(first.map(entry => JSON.stringify(entry?.body)))).toEqual(new Set(['{"v":1}']));
        clock += 500;                                            // still fresh: nobody fetches
        await Promise.all(sessions.map(cache => cache.get("/v1/quota", 1000, fetcher)));
        expect(calls).toBe(1);
        clock += 600;                                            // stale: exactly one session refreshes
        const second = await Promise.all(sessions.map(cache => cache.get("/v1/quota", 1000, fetcher)));
        expect(calls).toBe(2);
        // Sessions that lost the lock show the previous body this tick and the new one next tick.
        expect(second.every(entry => [1, 2].includes((entry?.body as any).v))).toBe(true);
        const third = await Promise.all(sessions.map(cache => cache.get("/v1/quota", 1000, fetcher)));
        expect(third.every(entry => (entry?.body as any).v === 2)).toBe(true);
        expect(calls).toBe(2);
        expect(existsSync(`${path}.lock`)).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a failed fetch keeps serving the last good body; invalidate forces the next read", async () => {
    const root = dir();
    try {
        const path = join(root, "cache.json");
        let clock = 0, fail = false, calls = 0;
        const cache = createSharedCache({ path, now: () => clock });
        const fetcher = async () => { calls++; if (fail) throw new Error("down"); return { n: calls }; };
        expect((await cache.get("k", 1000, fetcher))?.body).toEqual({ n: 1 });
        clock += 5000; fail = true;
        expect((await cache.get("k", 1000, fetcher))?.body).toEqual({ n: 1 });   // stale but real, never invented
        fail = false;
        cache.invalidate("k");
        expect((await createSharedCache({ path, now: () => clock }).get("k", 60_000, fetcher))?.body).toEqual({ n: 3 });
    } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a crashed fetcher's stale lock is reaped; a live lock is respected", async () => {
    const root = dir();
    try {
        const path = join(root, "cache.json");
        let calls = 0;
        const fetcher = async () => ({ n: ++calls });
        // Live lock (fresh mtime) with a cached body: the cached body is served, no fetch.
        const cache = createSharedCache({ path });
        await cache.get("k", 1, fetcher);
        writeFileSync(`${path}.lock`, "999999");
        await new Promise(r => setTimeout(r, 5));
        expect((await cache.get("k", 1, fetcher))?.body).toEqual({ n: 1 });
        expect(calls).toBe(1);
        // Stale lock (owner died 60 s ago): reaped, fetch proceeds, lock removed afterwards.
        const old = (Date.now() - 60_000) / 1000;
        utimesSync(`${path}.lock`, old, old);
        expect((await cache.get("k", 1, fetcher))?.body).toEqual({ n: 2 });
        expect(existsSync(`${path}.lock`)).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
});

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Every test here drives real git processes against local repositories. Git for Windows starts a process in
// about 200 ms, so a test that runs a few dozen of them passes bun's 5 s default there; 60 s still catches a hang.
setDefaultTimeout(60_000);
import { checkUpdates, describeInstalled, formatNotice, gitGlobalSpec, isReleaseSubject, type UpdateResult } from "./check.ts";

// Synthetic: local repositories stand in for GitHub; `urlFor` maps owner/repo to their paths.
const root = mkdtempSync(join(tmpdir(), "ext-updates-"));
const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", ...args], { cwd, encoding: "utf8" }).trim();
function repo(name: string): string {
    const dir = join(root, "remote", name);
    mkdirSync(dir, { recursive: true });
    git(dir, "init", "-q");
    return dir;
}
function commit(dir: string, msg: string): string {
    writeFileSync(join(dir, "f.txt"), `${msg}\n`);
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", msg);
    return git(dir, "rev-parse", "HEAD");
}
function cloneAt(from: string, to: string, sha: string): void {
    mkdirSync(join(to, ".."), { recursive: true });
    git(root, "clone", "-q", from, to);
    git(to, "checkout", "-q", sha);
}

const agentDir = join(root, "agent");
let a1 = "", b1 = "", fork = "", c1 = "";
beforeAll(() => {
    // owner/a: pinned upstream; two commits since the pin.
    const a = repo("owner/a");
    a1 = commit(a, "a1");
    commit(a, "a2: second");
    commit(a, "a3: newest");
    cloneAt(a, join(agentDir, "git/github.com/owner/a"), a1);
    // me/b forks owner/b at b1 with one commit of ours; upstream has one more.
    const b = repo("owner/b");
    b1 = commit(b, "b1");
    commit(b, "b2: upstream only");
    cloneAt(b, join(agentDir, "git/github.com/me/b"), b1);
    fork = commit(join(agentDir, "git/github.com/me/b"), "ours: local fix");
    // me/c-build: a built package naming its upstream commit; upstream owner/c has one commit since.
    const c = repo("owner/c");
    c1 = commit(c, "c1");
    commit(c, "c2: after build");
    const built = repo("me/c-build");
    writeFileSync(join(built, ".pi-harness-source.json"), JSON.stringify({ upstream: "owner/c", commit: c1 }));
    commit(built, "build");
    cloneAt(built, join(agentDir, "git/github.com/me/c-build"), git(built, "rev-parse", "HEAD"));
    // npm d@1.0.0, tagged v1.0.0 upstream, two commits since.
    const d = repo("owner/d");
    commit(d, "d1");
    git(d, "tag", "v1.0.0");
    commit(d, "d2");
    commit(d, "d3: newest");
    const npm = join(agentDir, "npm/node_modules/d");
    mkdirSync(npm, { recursive: true });
    writeFileSync(join(npm, "package.json"), JSON.stringify({ name: "d", version: "1.0.0", repository: { url: "git+https://github.com/owner/d.git" } }));
    // ~40 git processes; hooks take their own timeout (see setDefaultTimeout above).
}, 60_000);
afterAll(() => rmSync(root, { recursive: true, force: true }));

const options = () => ({
    agentDir,
    packages: [`git:github.com/owner/a@${a1}`, `git:github.com/me/b@${fork}`, { source: "git:github.com/me/c-build" }, "npm:d"],
    upstreams: { "me/b": { upstream: "owner/b" } },
    mirrorRoot: join(root, "mirrors"),
    urlFor: (r: string) => join(root, "remote", r),
});
const byName = (results: UpdateResult[]) => Object.fromEntries(results.map((r) => [r.name, r]));

describe("extension update check", () => {
    test("counts upstream commits past each installed base, newest first", async () => {
        const r = byName(await checkUpdates(options()));
        expect(r["owner/a"]).toMatchObject({ repo: "owner/a", branch: "main", behind: 2 });
        expect(Object.values(r).map((x) => x.error)).toEqual([undefined, undefined, undefined, undefined]);
        expect(r["owner/a"].commits.map((c) => c.subject)).toEqual(["a3: newest", "a2: second"]);
        // A fork is measured from where it left upstream: our own commit is not "behind".
        expect(r["me/b"]).toMatchObject({ repo: "owner/b", kind: "fork", behind: 1, ours: 1 });
        expect(r["me/b"].installed?.subject).toBe("ours: local fix");
        expect(describeInstalled(r["me/b"])).toMatch(/^fork [0-9a-f]{7} \+1 ours$/);
        expect(r["owner/a"]).toMatchObject({ kind: "git", installed: { subject: "a1" }, upstreamHead: { subject: "a3: newest" } });
        expect(r["me/b"].commits[0].subject).toBe("b2: upstream only");
        // Our side of the fork: our repository, the installed commit and our own commits.
        expect(r["me/b"].source).toMatchObject({ repo: "me/b", sha: r["me/b"].installed?.sha, commits: [{ subject: "ours: local fix" }] });
        expect(r["me/c-build"].source).toMatchObject({ repo: "me/c-build", commits: [] });
        expect(r["owner/a"].source).toBeUndefined();
        // A built package is measured from the upstream commit it was built from.
        expect(r["me/c-build"]).toMatchObject({ repo: "owner/c", kind: "build", behind: 1, base: c1, baseInfo: { subject: "c1" } });
        // An npm package is measured from its version tag.
        expect(r.d).toMatchObject({ repo: "owner/d", kind: "npm", behind: 2, installed: { version: "1.0.0" } });
    });

    test("second run reuses the mirrors and sees new upstream commits", async () => {
        commit(join(root, "remote/owner/a"), "a4: later");
        const r = byName(await checkUpdates(options()));
        expect(r["owner/a"].behind).toBe(3);
        expect(r["owner/a"].commits[0].subject).toBe("a4: later");
    });

    test("an unrelated-history fork uses its configured base; an untagged npm release its release commit", async () => {
        // me/e was started from a copy of owner/e at e1, so git shares no history with upstream.
        const e = repo("owner/e");
        const e1 = commit(e, "e1");
        commit(e, "e2: upstream later");
        const copy = repo("me/e");
        commit(copy, "Base: owner/e e1");
        cloneAt(copy, join(agentDir, "git/github.com/me/e"), git(copy, "rev-parse", "HEAD"));
        // npm f@2.1.0 is untagged; its release commit names the version.
        const f = repo("owner/f");
        commit(f, "chore: release 2.1.0");
        commit(f, "fix: after 2.1.0 release? no, 2.1.0x is another version");
        commit(f, "feat: newest");
        const npm = join(agentDir, "npm/node_modules/f");
        mkdirSync(npm, { recursive: true });
        writeFileSync(join(npm, "package.json"), JSON.stringify({ name: "f", version: "2.1.0", repository: "github:owner/f" }));
        const opts = { ...options(), packages: ["git:github.com/me/e", "npm:f"], upstreams: { "me/e": { upstream: "owner/e", base: e1 } } };
        const r = byName(await checkUpdates(opts));
        expect(r["me/e"]).toMatchObject({ repo: "owner/e", kind: "fork", behind: 1, base: e1, ours: 0 });
        // "after 2.1.0 release?" only mentions the version; the base is the commit that releases it.
        expect(r.f).toMatchObject({ repo: "owner/f", behind: 2 });
        expect(r.f.commits.map((c) => c.subject)).toEqual(["feat: newest", "fix: after 2.1.0 release? no, 2.1.0x is another version"]);
    });

    test("a git-installed Bun global is measured from its manifest commit, as a fork of its upstream", async () => {
        const g = repo("owner/g");
        commit(g, "g1");
        commit(g, "g2: upstream only");
        const mine = join(root, "remote/me/g");
        git(root, "clone", "-q", g, mine);
        git(mine, "reset", "-q", "--hard", "HEAD~1");
        const merge = commit(mine, "feat: our open PR");
        const dir = join(root, "global/node_modules/g");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "g", version: "0.1.0", repository: "github:owner/g" }));
        const manifest = join(root, "global/package.json");
        writeFileSync(manifest, JSON.stringify({ dependencies: { g: `github:me/g#${merge}` } }));
        const opts = { ...options(), packages: [], extraNpmDirs: [dir], globalManifest: manifest, upstreams: { "me/g": { upstream: "owner/g" } } };
        const [r] = await checkUpdates(opts);
        expect(r).toMatchObject({ name: "me/g", repo: "owner/g", kind: "fork", behind: 1, ours: 1, installed: { subject: "feat: our open PR" } });
        expect(r?.source).toMatchObject({ repo: "me/g", commits: [{ subject: "feat: our open PR" }] });
        expect(r?.error).toBeUndefined();
    });

    test("git global specs: github:, git+https and plain https forms; registry versions are not git", () => {
        const sha = "0123456789abcdef0123456789abcdef01234567";
        expect(gitGlobalSpec(`github:me/pps#${sha}`)).toEqual({ repo: "me/pps", sha });
        expect(gitGlobalSpec(`git+https://github.com/me/pps.git#${sha}`)).toEqual({ repo: "me/pps", sha });
        expect(gitGlobalSpec("0.16.1")).toBeUndefined();
        expect(gitGlobalSpec(undefined)).toBeUndefined();
    });

    test("an unreachable upstream is reported, not thrown, and others still resolve", async () => {
        const opts = options();
        opts.upstreams = { "me/b": { upstream: "owner/missing" } };
        const r = byName(await checkUpdates(opts));
        expect(r["me/b"].error).toBeDefined();
        expect(r["owner/a"].error).toBeUndefined();
    });

    test("the notice lists only packages with new commits, with the latest subject", async () => {
        const results = await checkUpdates(options());
        const text = formatNotice(results)!;
        expect(text).toContain("owner/a");
        expect(text).toContain("is 3 behind owner/a@main");
        expect(text).toContain("a4: later");
        const none = results.map((r) => ({ ...r, behind: 0, commits: [] }));
        expect(formatNotice(none)).toBeUndefined();
    });
});

test("release subjects match the version exactly, not a mention of it", () => {
    for (const subject of ["Release 0.15.58", "Release 0.15.57 (#28)", "chore(main): release 0.16.0 (#87)", "chore: release v2.1.0", "0.17.3: daemon self-heal", "v1.2.0"])
        expect(isReleaseSubject(subject, subject.match(/\d+\.\d+\.\d+/)![0])).toBe(true);
    for (const [subject, version] of [["fix: after 2.1.0 release", "2.1.0"], ["Release 0.15.580", "0.15.58"], ["Release 0.15.58.1", "0.15.58"], ["docs: 1.2.0 notes", "1.2.0"]])
        expect(isReleaseSubject(subject, version)).toBe(false);
});

/**
 * Which installed Pi packages have upstream commits we do not run yet, and what we run instead.
 *
 * Every package is measured against its *original* upstream repository and branch from one base commit:
 *   - a git package pinned to upstream: the installed HEAD;
 *   - a fork (mapped in `upstreams`): where the installed HEAD left the upstream branch (merge-base);
 *     a fork imported without shared history names its upstream commit as `base`;
 *   - a built package (`.pi-harness-source.json` at its root): the upstream commit it was built from;
 *   - an npm package: its `gitHead`, else its version tag (`v<version>`, `<version>`), else the newest
 *     upstream commit whose subject releases that version ("Release 1.2.3", "chore(main): release 1.2.3");
 *   - a Bun global installed from git (`github:owner/repo#sha` in the global manifest): that commit, as a fork
 *     of its mapped upstream when it has one.
 * Forks and builds also report our side: the repository and commit installed, and (forks) our own commits.
 * Upstreams are fetched into blob-less bare mirrors (commits and trees only), reused across runs, so a
 * check is a few small incremental fetches plus local `git rev-list`, with no GitHub API.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type PackageEntry = string | { source: string };
export type UpstreamMap = Record<string, { upstream?: string; branch?: string; base?: string }>;
export type GitRunner = (args: string[], cwd?: string) => Promise<string>;

export interface CheckOptions {
    agentDir: string;
    packages: PackageEntry[];
    /** Extra npm-style package directories outside the agent dir (e.g. bun-global pi-profile-switch). */
    extraNpmDirs?: string[];
    /** The Bun global manifest (`~/.bun/install/global/package.json`): names a git-installed global's commit. */
    globalManifest?: string;
    upstreams?: UpstreamMap;
    mirrorRoot: string;
    urlFor?: (repo: string) => string;
    git?: GitRunner;
    concurrency?: number;
    /** Commit subjects kept per package. */
    keep?: number;
}

export interface CommitInfo { sha: string; date: string; subject: string }

export interface UpdateResult {
    name: string;
    /** The upstream repository the package is measured against (owner/repo). */
    repo: string;
    branch?: string;
    /** How the package is installed: a git checkout, a fork of `repo`, a build of `repo`, or an npm release. */
    kind: "git" | "fork" | "build" | "npm";
    /** What is installed: the checkout commit (git/fork/build repo) or the npm version. */
    installed?: CommitInfo & { version?: string };
    /** Upstream commit the installed code corresponds to. */
    base?: string;
    baseInfo?: CommitInfo;
    /** Our own commits on top of upstream (forks only; merges not counted). */
    ours?: number;
    /** Our side of a fork or build: the repository installed from, its commit, and (forks) our newest commits. */
    source?: { repo: string; sha: string; commits: CommitInfo[] };
    behind: number;
    /** Newest first, at most `keep`. */
    commits: CommitInfo[];
    upstreamHead?: CommitInfo;
    error?: string;
}

type Base =
    | { kind: "commit"; sha: string }
    | { kind: "merge-base"; dir: string }
    /** A fork commit with no local checkout (a git-installed Bun global), fetched from its repository. */
    | { kind: "merge-base-remote"; repo: string; sha: string }
    | { kind: "release"; version: string };
interface Tracked {
    name: string;
    repo: string;
    branch?: string;
    kind: UpdateResult["kind"];
    base: Base;
    dir?: string;
    version?: string;
    /** Fork imported without shared history: count our commits past its root. */
    unrelated?: boolean;
}

const defaultGit: GitRunner = (args, cwd) =>
    new Promise((resolve, reject) => {
        execFile("git", args, { cwd, timeout: 60_000, maxBuffer: 8 << 20, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }, (error, stdout, stderr) => {
            if (error) reject(new Error(`git ${args.find((a) => !a.startsWith("-") && a !== "-C" && !a.includes("/")) ?? args[0]}: ${(stderr || error.message).trim().split("\n").at(-1)}`));
            else resolve(stdout.trim());
        });
    });

function readJson(file: string): Record<string, unknown> | undefined {
    try {
        return JSON.parse(readFileSync(file, "utf8"));
    } catch {
        return undefined;
    }
}

function repoFromPackageJson(pkg: Record<string, unknown>): string | undefined {
    const rep = pkg.repository;
    const url = typeof rep === "string" ? rep : (rep as { url?: string } | undefined)?.url;
    return url?.match(/(?:github\.com[/:]|^github:)([^/]+\/[^/.#]+)/)?.[1];
}

/** `github:owner/repo#sha` (or a git URL with #sha) from the Bun global manifest. */
export function gitGlobalSpec(spec: string | undefined): { repo: string; sha: string } | undefined {
    const m = spec?.match(/^(?:github:|git\+https:\/\/github\.com\/|https:\/\/github\.com\/)([^/#]+\/[^/#.]+)(?:\.git)?#([0-9a-f]{7,40})$/);
    return m ? { repo: m[1] ?? "", sha: m[2] ?? "" } : undefined;
}

function npmTracked(dir: string, upstreams: UpstreamMap, globalDeps: Record<string, string> = {}): Tracked | undefined {
    const pkg = readJson(join(dir, "package.json"));
    if (!pkg) return undefined;
    const git = gitGlobalSpec(globalDeps[String(pkg.name)]);
    if (git) {
        const o = upstreams[git.repo] ?? {};
        return o.upstream
            ? { name: git.repo, repo: o.upstream, branch: o.branch, kind: "fork", base: { kind: "merge-base-remote", repo: git.repo, sha: git.sha } }
            : { name: git.repo, repo: git.repo, branch: o.branch, kind: "git", base: { kind: "commit", sha: git.sha } };
    }
    const repo = repoFromPackageJson(pkg);
    if (!repo) return undefined;
    const override = upstreams[repo] ?? {};
    const version = String(pkg.version ?? "");
    const base: Base = typeof pkg.gitHead === "string" ? { kind: "commit", sha: pkg.gitHead } : { kind: "release", version };
    return { name: String(pkg.name ?? repo), repo: override.upstream ?? repo, branch: override.branch, kind: "npm", base, dir, version };
}

async function resolveTracked(opts: CheckOptions, git: GitRunner): Promise<Tracked[]> {
    const upstreams = opts.upstreams ?? {};
    const tracked: Tracked[] = [];
    for (const entry of opts.packages) {
        const source = typeof entry === "string" ? entry : entry.source;
        if (source.startsWith("git:")) {
            const path = source.slice(4).split("@")[0];
            const dir = join(opts.agentDir, "git", path);
            const own = path.split("/").slice(1).join("/");
            if (!existsSync(dir)) continue;
            const o = upstreams[own] ?? {};
            const built = readJson(join(dir, ".pi-harness-source.json"));
            if (built && typeof built.upstream === "string" && typeof built.commit === "string") {
                tracked.push({ name: own, repo: built.upstream, branch: o.branch, kind: "build", base: { kind: "commit", sha: built.commit }, dir });
            } else if (o.upstream && o.base) {
                tracked.push({ name: own, repo: o.upstream, branch: o.branch, kind: "fork", base: { kind: "commit", sha: o.base }, dir, unrelated: true });
            } else if (o.upstream) {
                tracked.push({ name: own, repo: o.upstream, branch: o.branch, kind: "fork", base: { kind: "merge-base", dir }, dir });
            } else {
                tracked.push({ name: own, repo: own, branch: o.branch, kind: "git", base: { kind: "commit", sha: await git(["rev-parse", "HEAD"], dir) }, dir });
            }
        } else if (source.startsWith("npm:")) {
            const spec = source.slice(4);
            const at = spec.lastIndexOf("@");
            const t = npmTracked(join(opts.agentDir, "npm/node_modules", at > 0 ? spec.slice(0, at) : spec), upstreams);
            if (t) tracked.push(t);
        }
    }
    const globalDeps = (opts.globalManifest ? readJson(opts.globalManifest)?.dependencies : undefined) as Record<string, string> | undefined;
    for (const dir of opts.extraNpmDirs ?? []) {
        const t = npmTracked(dir, upstreams, globalDeps);
        if (t) tracked.push(t);
    }
    return tracked;
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** "Release 1.2.3", "chore: release 1.2.3", "chore(main): release v1.2.3 (#9)", "v1.2.3", "1.2.3: summary". */
export function isReleaseSubject(subject: string, version: string): boolean {
    const v = escapeRegExp(version);
    return new RegExp(`^(?:chore(?:\\([^)]*\\))?:\\s*)?(?:release|bump(?: version)?(?: to)?|version)?\\s*v?${v}(?![\\w.])`, "i").test(subject.trim());
}

function parseCommit(line: string): CommitInfo {
    const [sha, date, ...rest] = line.split("\t");
    return { sha, date, subject: rest.join("\t") };
}

async function checkOne(t: Tracked, opts: CheckOptions, git: GitRunner): Promise<UpdateResult> {
    const urlFor = opts.urlFor ?? ((r: string) => `https://github.com/${r}.git`);
    const url = urlFor(t.repo);
    const result: UpdateResult = { name: t.name, repo: t.repo, branch: t.branch, kind: t.kind, behind: 0, commits: [] };
    const format = "--format=%h%x09%cs%x09%s";
    try {
        if (t.kind === "npm") result.installed = { sha: "", date: "", subject: "", version: t.version };
        else if (t.dir) result.installed = parseCommit(await git(["-C", t.dir, "log", "-1", format]));
        const mirror = join(opts.mirrorRoot, `${t.repo.replace("/", "__")}.git`);
        if (!existsSync(join(mirror, "HEAD"))) {
            mkdirSync(mirror, { recursive: true });
            await git(["init", "--bare", "-q", mirror]);
        }
        const branch = t.branch ?? (await git(["ls-remote", "--symref", url, "HEAD"])).match(/^ref: refs\/heads\/(\S+)\s+HEAD/m)?.[1];
        if (!branch) throw new Error("no default branch");
        result.branch = branch;
        const tracking = `refs/remotes/up/${branch}`;
        await git(["-C", mirror, "fetch", "--quiet", "--filter=blob:none", "--tags", "--force", url, `+refs/heads/${branch}:${tracking}`]);
        result.upstreamHead = parseCommit(await git(["-C", mirror, "log", "-1", format, tracking]));
        let base: string;
        if (t.base.kind === "commit") base = t.base.sha;
        else if (t.base.kind === "release") {
            const version = t.base.version;
            const tags = await Promise.all([`v${version}`, version].map((n) => git(["-C", mirror, "rev-parse", "--verify", "-q", `refs/tags/${n}^{commit}`]).catch(() => "")));
            base = tags.find(Boolean) ?? "";
            if (!base) {
                const log = await git(["-C", mirror, "log", "--format=%H%x09%s", tracking]);
                base = log.split("\n").map((l) => l.split("\t")).find(([, subject]) => subject !== undefined && isReleaseSubject(subject, version))?.[0] ?? "";
            }
            if (!base) throw new Error(`no tag or release commit for ${version} upstream`);
        } else {
            const ref = `refs/installed/${t.name.replace(/[^\w.-]/g, "_")}`;
            if (t.base.kind === "merge-base") await git(["-C", mirror, "fetch", "--quiet", "--force", t.base.dir, `+HEAD:${ref}`]);
            else await git(["-C", mirror, "fetch", "--quiet", "--force", "--filter=blob:none", urlFor(t.base.repo), `+${t.base.sha}:${ref}`]);
            base = await git(["-C", mirror, "merge-base", ref, tracking]);
            result.ours = Number(await git(["-C", mirror, "rev-list", "--count", "--no-merges", `${tracking}..${ref}`]));
            const installed = parseCommit(await git(["-C", mirror, "log", "-1", format, ref]));
            if (!t.dir) result.installed = installed;
            const ours = await git(["-C", mirror, "log", "--no-merges", `-n${opts.keep ?? 10}`, format, `${tracking}..${ref}`]);
            result.source = { repo: t.name, sha: installed.sha, commits: ours ? ours.split("\n").map(parseCommit) : [] };
        }
        if (t.unrelated && t.dir) {
            const roots = (await git(["-C", t.dir, "rev-list", "--max-parents=0", "HEAD"])).split("\n").filter(Boolean);
            result.ours = Number(await git(["-C", t.dir, "rev-list", "--count", "--no-merges", "HEAD", "--not", ...roots]));
            const ours = await git(["-C", t.dir, "log", "--no-merges", `-n${opts.keep ?? 10}`, format, "HEAD", "--not", ...roots]);
            result.source = { repo: t.name, sha: result.installed?.sha ?? "", commits: ours ? ours.split("\n").map(parseCommit) : [] };
        }
        if (t.kind === "build") result.source = { repo: t.name, sha: result.installed?.sha ?? "", commits: [] };
        result.base = base;
        result.baseInfo = parseCommit(await git(["-C", mirror, "log", "-1", format, base]));
        // A git-installed global pinned to upstream has no checkout: what is installed is the base commit.
        result.installed ??= result.baseInfo;
        result.behind = Number(await git(["-C", mirror, "rev-list", "--count", `${base}..${tracking}`]));
        const log = await git(["-C", mirror, "log", `-n${opts.keep ?? 10}`, format, `${base}..${tracking}`]);
        result.commits = log ? log.split("\n").map(parseCommit) : [];
    } catch (error) {
        result.error = error instanceof Error ? error.message : String(error);
    }
    return result;
}

export async function checkUpdates(opts: CheckOptions): Promise<UpdateResult[]> {
    const git = opts.git ?? defaultGit;
    const tracked = await resolveTracked(opts, git);
    const results: UpdateResult[] = new Array(tracked.length);
    let next = 0;
    const worker = async () => {
        while (next < tracked.length) {
            const i = next++;
            results[i] = await checkOne(tracked[i], opts, git);
        }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(opts.concurrency ?? 4, tracked.length)) }, worker));
    return results;
}

/** What is installed, in one short phrase: "fork a08231 +4 ours", "build of 8a71e3a", "npm 0.15.58". */
export function describeInstalled(r: UpdateResult): string {
    const at = r.installed?.sha ? r.installed.sha.slice(0, 7) : "";
    switch (r.kind) {
        case "npm": return `npm ${r.installed?.version ?? "?"}`;
        case "build": return `build of ${r.base?.slice(0, 7) ?? "?"}`;
        case "fork": return `fork ${at}${r.ours ? ` +${r.ours} ours` : ""}`;
        default: return `git ${at}`;
    }
}

/** Packages with new upstream commits: name, what is installed, count and the newest subjects. */
export function formatNotice(results: UpdateResult[], subjects = 1): string | undefined {
    const ahead = results.filter((r) => r.behind > 0).sort((a, b) => b.behind - a.behind);
    if (ahead.length === 0) return undefined;
    const lines = ahead.map((r) => {
        const head = `${r.name} (${describeInstalled(r)}) is ${r.behind} behind ${r.repo}@${r.branch}`;
        const subs = r.commits.slice(0, subjects).map((c) => `    ${c.sha} ${c.date} ${c.subject}`);
        return [head, ...subs].join("\n");
    });
    return `Upstream commits not in your installed extensions:\n${lines.join("\n")}`;
}

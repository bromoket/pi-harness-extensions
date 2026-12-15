/**
 * Extension report card in the chat transcript at interactive startup: for every installed package, the
 * checkout we run (fork commit and our commits on top, build, or npm version), its original upstream head,
 * and the upstream commits we do not run yet with their subjects.
 *
 * The card is a custom session entry (`pi.appendEntry` + `registerEntryRenderer`): it scrolls with the chat
 * like any notice and never enters the model context. Startup only (not reload/new/resume), interactive only
 * (not print mode or subagent children). A cached result under 20 minutes old is posted at once; otherwise a
 * fresh check runs in the background and posts when done. Expanding tool output (ctrl+o) lists up to ten
 * subjects per package. `/extension-updates` runs a fresh check and posts a new card.
 *
 * When a newer Pi release exists, a second card lists its changelog highlights (pi-release.ts): Pi's own notice
 * only names the version and links the changelog.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir, VERSION, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { stripVTControlCharacters } from "node:util";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { expandKey, renderCard as card } from "../pi-harness-logging/card.ts";
import { createHarnessLogger } from "../pi-harness-logging/logger.ts";
import { checkUpdates, type CheckOptions, type UpdateResult, type UpstreamMap } from "./check.ts";
import { reportLines, type Tone } from "./report.ts";
import { checkPiRelease, compareVersions, releaseLines, type PiRelease } from "./pi-release.ts";

const CACHE_DIR = join(homedir(), ".cache/pi-harness");
const CACHE = join(CACHE_DIR, "extension-updates.json");
const MIRRORS = join(CACHE_DIR, "upstream-mirrors");
const FRESH_MS = 20 * 60 * 1000;
const PROFILE_SWITCH = join(homedir(), ".bun/install/global/node_modules/pi-profile-switch");
export const ENTRY = "extension-report";
export const PI_ENTRY = "pi-release-report";

type Cache = { checkedAt: number; agentDir: string; results: UpdateResult[]; pi?: PiRelease };
export type PiReleaseEntry = { checkedAt: number; release: PiRelease };
export type ReportEntry = { checkedAt: number; results: UpdateResult[]; trigger: "startup" | "command" };
/** The theme colors the card uses; Pi's Theme (fg over every ThemeColor) satisfies it. */
type Theme = { fg: (tone: Exclude<Tone, "text">, text: string) => string };

function readJson<T>(file: string): T | undefined {
    try {
        return JSON.parse(readFileSync(file, "utf8")) as T;
    } catch {
        return undefined;
    }
}

function options(agentDir: string): CheckOptions {
    const settings = readJson<{ packages?: CheckOptions["packages"] }>(join(agentDir, "settings.json")) ?? {};
    const upstreams = readJson<UpstreamMap>(join(dirname(fileURLToPath(import.meta.url)), "upstreams.json")) ?? {};
    return {
        agentDir, packages: settings.packages ?? [], extraNpmDirs: existsSync(PROFILE_SWITCH) ? [PROFILE_SWITCH] : [],
        globalManifest: join(homedir(), ".bun/install/global/package.json"), upstreams, mirrorRoot: MIRRORS,
    };
}

function cached(agentDir: string): Cache | undefined {
    const cache = readJson<Cache>(CACHE);
    return cache && cache.agentDir === agentDir && Array.isArray(cache.results) ? cache : undefined;
}

async function fresh(agentDir: string, log?: (level: "warn", event: string, fields: Record<string, unknown>) => void): Promise<Cache> {
    const [results, pi] = await Promise.all([
        checkUpdates(options(agentDir)),
        checkPiRelease(VERSION).catch((error: unknown) => {
            log?.("warn", "pi-release.failed", { error });
            return undefined;
        }),
    ]);
    const cache: Cache = { checkedAt: Date.now(), agentDir, results, ...(pi ? { pi } : {}) };
    mkdirSync(CACHE_DIR, { recursive: true });
    writeFileSync(CACHE, JSON.stringify(cache, null, 2));
    return cache;
}

/** The card: the summary splits into title ("Extensions") and dim meta; rows are the per-package report. */
export function renderCard(data: ReportEntry, width: number, theme: Theme, expanded: boolean, now = Date.now(), key = "ctrl+o"): string[] {
    const style = (tone: Tone, text: string) => (tone === "text" ? text : theme.fg(tone, text));
    const [header = "Extensions", ...rows] = reportLines(data.results, Math.max(20, width - 4), style, {
        subjects: expanded ? 10 : 3,
        checkedAt: data.checkedAt,
        now,
        fit: (line, w) => truncateToWidth(line, w),
    });
    const plain = stripVTControlCharacters(header);
    const split = plain.indexOf(" · ");
    const behind = data.results.some((result) => result.behind > 0);
    return card({
        tone: behind ? "warning" : "success",
        glyph: behind ? "↑" : "✓",
        title: split > 0 ? plain.slice(0, split) : plain,
        meta: split > 0 ? plain.slice(split + 3) : undefined,
        hint: expanded ? undefined : `${key} more`,
        body: rows,
    }, width, theme);
}

/** A newer release than the one running, from a cached check (the installed version may have moved since). */
export function pendingRelease(release: PiRelease | undefined, running = VERSION): PiRelease | undefined {
    if (!release || compareVersions(release.latest, running) <= 0) return undefined;
    return release.installed === running ? release : { ...release, installed: running, sections: release.sections.filter((s) => compareVersions(s.version, running) > 0) };
}

/** The Pi release card: title "Pi 1.9.2 available", meta "installed 1.9.1 · pi update", changelog highlights. */
export function renderReleaseCard(data: PiReleaseEntry, width: number, theme: Theme, expanded: boolean, key = "ctrl+o"): string[] {
    const style = (tone: Tone, text: string) => (tone === "text" ? text : theme.fg(tone, text));
    const inner = Math.max(10, width - 4);
    const body = releaseLines(data.release, style, expanded);
    return card({
        tone: "warning",
        glyph: "↑",
        title: `Pi ${data.release.latest} available`,
        meta: `installed ${data.release.installed} · pi update`,
        hint: expanded ? undefined : `${key} all changes`,
        body: expanded ? body : body.map((line) => truncateToWidth(line, inner)),
    }, width, theme);
}

export default function extensionUpdates(pi: ExtensionAPI): void {
    const log = createHarnessLogger("extension-updates", { agentDir: getAgentDir(), env: process.env });
    const post = (cache: Cache, trigger: ReportEntry["trigger"]) => {
        pi.appendEntry?.(ENTRY, { checkedAt: cache.checkedAt, results: cache.results, trigger } satisfies ReportEntry);
        const release = pendingRelease(cache.pi);
        if (release) pi.appendEntry?.(PI_ENTRY, { checkedAt: cache.checkedAt, release } satisfies PiReleaseEntry);
    };

    pi.registerEntryRenderer?.(PI_ENTRY, (entry, state, theme) => {
        const data = entry.data as PiReleaseEntry | undefined;
        return {
            render: (width: number) => (data?.release?.latest ? renderReleaseCard(data, width, theme, Boolean(state?.expanded), expandKey(state)) : []),
            invalidate() {},
        };
    });

    pi.registerEntryRenderer?.(ENTRY, (entry, state, theme) => {
        const data = entry.data as ReportEntry | undefined;
        return {
            render: (width: number) => (data && Array.isArray(data.results) ? renderCard(data, width, theme, Boolean(state?.expanded), Date.now(), expandKey(state)) : []),
            invalidate() {},
        };
    });

    pi.on("session_start", (event, ctx) => {
        if (event.reason !== "startup" || !ctx.hasUI) return;
        const agentDir = getAgentDir();
        const last = cached(agentDir);
        if (last && Date.now() - last.checkedAt < FRESH_MS) {
            post(last, "startup");
            return;
        }
        const started = Date.now();
        void fresh(agentDir, log)
            .then((cache) => {
                log("info", "updates.checked", { packages: cache.results.length, behind: cache.results.filter((r) => r.behind > 0).map((r) => `${r.name}+${r.behind}`), failed: cache.results.filter((r) => r.error).map((r) => r.name), ms: Date.now() - started });
                post(cache, "startup");
            })
            .catch((error) => {
                log("warn", "updates.failed", { error });
                if (last) post(last, "startup");
            });
    });

    pi.registerCommand?.("extension-updates", {
        description: "Installed extensions vs their original upstream: checkout, our commits, new upstream commits (fresh check)",
        handler: async (_args, ctx) => {
            ctx.ui.notify("Checking upstream repositories...", "info");
            post(await fresh(getAgentDir(), log), "command");
        },
    });
}

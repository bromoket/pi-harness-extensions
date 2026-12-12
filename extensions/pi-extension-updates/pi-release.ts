/**
 * Pi's own update, with the changelog inline. Pi's notice says only "New version X is available" and links the
 * changelog; this reads the newer release's CHANGELOG.md and lists what changed between the installed version and
 * the latest one: breaking changes first, then new features and additions, then how many changes and fixes.
 *
 * Sources: the release version from pi.dev's endpoint (the one Pi's own notice uses), the changelog from the
 * published npm package on jsDelivr's CDN. Both are plain GETs without credentials.
 */

export const LATEST_VERSION_URL = "https://pi.dev/api/latest-version";
export const DEFAULT_PACKAGE = "@earendil-works/pi-coding-agent";
export const changelogUrl = (packageName: string, version: string) =>
    `https://cdn.jsdelivr.net/npm/${packageName}@${version}/CHANGELOG.md`;

export interface ChangelogSection {
    version: string;
    date?: string;
    /** Heading ("Breaking Changes", "New Features", "Added", ...) to its bullets, as plain text. */
    groups: Record<string, string[]>;
}

export interface PiRelease {
    installed: string;
    latest: string;
    /** Newest first; only versions newer than `installed`, up to `latest`. */
    sections: ChangelogSection[];
    note?: string;
    /** Set when the changelog could not be read; the card then shows only the versions. */
    error?: string;
}

type Version = [number, number, number];
function parseVersion(text: string): Version | undefined {
    const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(text.trim());
    return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}
export function compareVersions(a: string, b: string): number {
    const left = parseVersion(a);
    const right = parseVersion(b);
    if (!left || !right) return a === b ? 0 : a < b ? -1 : 1;
    for (let i = 0; i < 3; i++) if (left[i] !== right[i]) return left[i]! - right[i]!;
    return 0;
}

/** Markdown bullet text to plain text: links keep their label, emphasis markers go, whitespace collapses. */
export function plainText(markdown: string): string {
    return markdown
        .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
        .replace(/\*\*([^*]+)\*\*/g, "$1")
        .replace(/(^|[\s(])[*_]([^*_\s][^*_]*)[*_](?=[\s).,:;]|$)/g, "$1$2")
        .replace(/\s+/g, " ")
        .trim();
}

/** `## [1.9.1] - 2026-12-10` sections with `### Heading` groups of `- bullet` lines (continuations joined). */
export function parseChangelog(markdown: string): ChangelogSection[] {
    const sections: ChangelogSection[] = [];
    let section: ChangelogSection | undefined;
    let group: string[] | undefined;
    for (const line of markdown.split(/\r?\n/)) {
        const version = /^##\s+\[?v?(\d+\.\d+\.\d+[^\]\s]*)\]?(?:\s*[-–]\s*(\S+))?/.exec(line);
        if (version) {
            section = { version: version[1]!, ...(version[2] ? { date: version[2] } : {}), groups: {} };
            sections.push(section);
            group = undefined;
            continue;
        }
        if (!section) continue;
        const heading = /^###\s+(.+?)\s*$/.exec(line);
        if (heading) {
            group = section.groups[heading[1]!] ??= [];
            continue;
        }
        const bullet = /^[-*]\s+(.*)$/.exec(line);
        if (bullet && group) {
            group.push(bullet[1]!);
            continue;
        }
        // An indented continuation belongs to the previous bullet; nested bullets are folded into it.
        if (group && group.length && /^\s+\S/.test(line)) group[group.length - 1] += ` ${line.trim().replace(/^[-*]\s+/, "")}`;
    }
    for (const s of sections) for (const key of Object.keys(s.groups)) s.groups[key] = s.groups[key]!.map(plainText).filter(Boolean);
    return sections;
}

/** Sections newer than `installed` and not newer than `latest`, newest first. */
export function sectionsBetween(sections: ChangelogSection[], installed: string, latest: string): ChangelogSection[] {
    return sections
        .filter((s) => compareVersions(s.version, installed) > 0 && compareVersions(s.version, latest) <= 0)
        .sort((a, b) => compareVersions(b.version, a.version));
}

type Fetch = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> }>;

/** The latest release and, when it is newer than `installed`, the changelog between them. */
export async function checkPiRelease(installed: string, fetcher: Fetch = fetch as unknown as Fetch, timeoutMs = 10_000): Promise<PiRelease | undefined> {
    if (process.env.PI_OFFLINE) return undefined;
    const headers = { accept: "application/json", "user-agent": "pi-harness-extensions (extension-updates)" };
    const response = await fetcher(LATEST_VERSION_URL, { headers, signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw new Error(`latest-version: HTTP ${response.status}`);
    const data = (await response.json()) as { version?: unknown; packageName?: unknown; note?: unknown };
    const latest = typeof data.version === "string" ? data.version.trim() : "";
    if (!latest) throw new Error("latest-version: no version in the response");
    const note = typeof data.note === "string" && data.note.trim() ? data.note.trim() : undefined;
    const release: PiRelease = { installed, latest, sections: [], ...(note ? { note } : {}) };
    if (compareVersions(latest, installed) <= 0) return release;
    const packageName = typeof data.packageName === "string" && data.packageName.trim() ? data.packageName.trim() : DEFAULT_PACKAGE;
    try {
        const changelog = await fetcher(changelogUrl(packageName, latest), { headers: { "user-agent": headers["user-agent"] }, signal: AbortSignal.timeout(timeoutMs) });
        if (!changelog.ok) throw new Error(`changelog: HTTP ${changelog.status}`);
        release.sections = sectionsBetween(parseChangelog(await changelog.text()), installed, latest);
    } catch (error) {
        release.error = error instanceof Error ? error.message : String(error);
    }
    return release;
}

export type Tone = "accent" | "muted" | "dim" | "success" | "warning" | "error" | "text";
const HIGHLIGHT_GROUPS = ["Breaking Changes", "New Features", "Added", "Changed", "Removed"];
const COUNTED_GROUPS = ["Changed", "Fixed", "Removed"];

/** A New Features bullet usually starts with a bold title ("Codemode api() lookup: ..."): keep the title. */
function headline(text: string, group: string): string {
    if (group !== "New Features") return text;
    const colon = text.indexOf(": ");
    return colon > 0 && colon <= 80 ? text.slice(0, colon) : text;
}

/**
 * Card body lines. Compact: per version, every breaking change, then up to `perVersion` new features/additions,
 * then the counts. Expanded: every bullet of every highlight group, fixes counted.
 */
export function releaseLines(release: PiRelease, style: (tone: Tone, text: string) => string, expanded: boolean, perVersion = 3): string[] {
    const lines: string[] = [];
    if (release.note) lines.push(style("text", release.note));
    if (release.error) lines.push(style("dim", `Changelog not read (${release.error}); see https://pi.dev/changelog`));
    for (const section of release.sections) {
        lines.push(style("accent", section.version) + (section.date ? style("dim", ` · ${section.date}`) : ""));
        const breaking = section.groups["Breaking Changes"] ?? [];
        for (const item of breaking) lines.push(`  ${style("warning", "!")} ${style("text", item)}`);
        let shown = 0;
        const shownKeys = new Set<string>();
        for (const group of HIGHLIGHT_GROUPS.slice(1)) {
            if (!expanded && (group === "Changed" || group === "Removed")) continue;
            for (const item of section.groups[group] ?? []) {
                if (!expanded && shown >= perVersion) break;
                const text = headline(item, group);
                // New Features usually repeat in Added; list each once.
                if (shownKeys.has(text.toLowerCase().slice(0, 40))) continue;
                shownKeys.add(text.toLowerCase().slice(0, 40));
                lines.push(`  ${style(group === "Changed" || group === "Removed" ? "muted" : "success", group === "Removed" ? "-" : "+")} ${style("text", text)}`);
                shown++;
            }
        }
        const counts = COUNTED_GROUPS
            .filter((group) => expanded ? group === "Fixed" : true)
            .map((group) => [group, (section.groups[group] ?? []).length] as const)
            .filter(([, count]) => count > 0)
            .map(([group, count]) => `${count} ${group === "Fixed" ? (count === 1 ? "fix" : "fixes") : group === "Changed" ? (count === 1 ? "change" : "changes") : "removed"}`);
        const additions = HIGHLIGHT_GROUPS.slice(1, 3).reduce((sum, group) => sum + (section.groups[group]?.length ?? 0), 0);
        const hidden = expanded ? 0 : Math.max(0, additions - shown);
        if (hidden) counts.unshift(`${hidden} more additions`);
        if (counts.length) lines.push(style("dim", `    ${counts.join(" · ")}`));
    }
    return lines;
}

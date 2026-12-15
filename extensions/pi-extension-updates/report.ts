/**
 * The extension report: one row per installed package with what is installed (checkout, fork commits on top,
 * build or npm version), the original upstream head it is measured against, and whether upstream has commits
 * we do not run, followed by their newest subjects. A fork or build adds a line naming our side (our repository
 * and the commit installed); with room for more subjects it also lists our own commits on the fork. Pure text,
 * so it renders in a widget and tests without a TUI.
 */
import { describeInstalled, type UpdateResult } from "./check.ts";

export type Tone = "accent" | "muted" | "dim" | "success" | "warning" | "error" | "text";
export type Style = (tone: Tone, text: string) => string;
export interface ReportOptions {
    /** Newest upstream subjects listed under a package that is behind. */
    subjects?: number;
    checkedAt?: number;
    now?: number;
    /** Cut a styled line to the given visible width. */
    fit?: (line: string, width: number) => string;
}

/** "pi-atelier" from "bromoket/pi-atelier"; npm names stay whole. */
export function displayName(r: UpdateResult): string {
    return r.kind === "npm" ? r.name : (r.name.split("/").at(-1) ?? r.name);
}

function age(checkedAt: number | undefined, now: number): string {
    if (checkedAt === undefined) return "";
    const minutes = Math.round((now - checkedAt) / 60_000);
    const at = new Date(checkedAt).toTimeString().slice(0, 5);
    return minutes < 1 ? `checked ${at}` : `checked ${at} (${minutes}m ago)`;
}

const pad = (text: string, width: number) => (text.length >= width ? text : text + " ".repeat(width - text.length));

export function reportLines(results: UpdateResult[], width: number, style: Style, options: ReportOptions = {}): string[] {
    const subjects = options.subjects ?? 3;
    const fit = options.fit ?? ((line: string) => line);
    const sorted = [...results].sort((a, b) => Number(Boolean(b.error)) - Number(Boolean(a.error)) || b.behind - a.behind || displayName(a).localeCompare(displayName(b)));
    const behind = results.filter((r) => r.behind > 0);
    const failed = results.filter((r) => r.error);
    const summary = behind.length
        ? style("warning", `${behind.length} with new upstream commits`)
        : failed.length ? style("muted", "the rest at upstream head") : style("success", "all at upstream head");
    const header = [
        style("accent", "Extensions"),
        style("muted", `${results.length} packages`),
        summary,
        ...(failed.length ? [style("error", `${failed.length} unchecked`)] : []),
        ...(options.checkedAt !== undefined ? [style("dim", age(options.checkedAt, options.now ?? Date.now()))] : []),
    ].join(style("dim", " · "));
    const nameWidth = Math.min(28, Math.max(...results.map((r) => displayName(r).length), 4));
    const installedWidth = Math.min(26, Math.max(...results.map((r) => describeInstalled(r).length), 4));
    const upstreamWidth = Math.min(44, Math.max(...results.map((r) => `${r.repo}@${r.branch ?? "?"}`.length), 4));
    const lines = [header];
    for (const r of sorted) {
        const mark = r.error ? style("error", "x") : r.behind > 0 ? style("warning", "+") : style("success", "=");
        const head = r.upstreamHead ? `${r.upstreamHead.sha.slice(0, 7)} ${r.upstreamHead.date}` : "";
        const status = r.error
            ? style("error", `not checked: ${r.error}`)
            : r.behind > 0 ? style("warning", `${r.behind} new upstream`) : style("success", "current");
        lines.push(fit(
            ` ${mark} ${style("text", pad(displayName(r), nameWidth))}  ${style("muted", pad(describeInstalled(r), installedWidth))}  `
            + `${style("dim", pad(`${r.repo}@${r.branch ?? "?"}`, upstreamWidth))} ${style("dim", pad(head, 18))} ${status}`,
            width,
        ));
        if (r.source && !r.error) {
            const what = r.kind === "build" ? "build" : "fork";
            const ours = r.kind === "build" ? "" : r.ours ? ` · +${r.ours} ours` : " · no own commits";
            const only = r.source.commits.length === 1 && subjects < 10 ? `: ${r.source.commits[0]?.subject ?? ""}` : "";
            lines.push(fit(`     ${style("muted", `↳ ${what}`)} ${style("text", `${r.source.repo}@${r.source.sha.slice(0, 7)}`)}${style("dim", `${ours}${only}`)}`, width));
            if (subjects >= 10) for (const c of r.source.commits) lines.push(fit(style("dim", `         ${c.sha.slice(0, 7)} ${c.date}  ${c.subject}`), width));
        }
        for (const c of r.commits.slice(0, subjects)) lines.push(fit(style("dim", `     ${c.sha.slice(0, 7)} ${c.date}  ${c.subject}`), width));
        if (r.commits.length > subjects || r.behind > Math.min(subjects, r.commits.length)) {
            const more = r.behind - Math.min(subjects, r.commits.length);
            if (more > 0) lines.push(fit(style("dim", `     ... ${more} more (/extension-updates)`), width));
        }
    }
    return lines;
}

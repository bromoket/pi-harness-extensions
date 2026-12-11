import { readFileSync } from "node:fs";
import { basename } from "node:path";

/** Processes this Pi session runs in, as far as the guard can prove them. */
export type ProcessIdentity = {
    pids: Set<number>;
    /** Lowercase process names, without `.exe`, that would match this session's processes. */
    names: Set<string>;
};

/** A detected termination pattern and what it selects. */
export type TerminationFinding = {
    reason: string;
    target: "name" | "pid" | "group" | "runtime" | "unknown";
    /** The selector text for name/pid targets, for example `node.exe` or `12345`. */
    selector?: string;
};

const DEFAULT_NAMES = ["node", "bun", "pi", "pi-coding-agent"];

function processName(pid: number): string | undefined {
    try {
        return readFileSync(`/proc/${pid}/comm`, "utf8").trim().toLowerCase() || undefined;
    } catch {
        return undefined;
    }
}

function parentPid(pid: number): number | undefined {
    try {
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
        // Field 4 is ppid; the comm field may contain spaces and is wrapped in parentheses.
        const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        const ppid = Number(fields[1]);
        return Number.isInteger(ppid) ? ppid : undefined;
    } catch {
        return undefined;
    }
}

/**
 * Identify the process tree that would take this Pi session down.
 *
 * A kill that cannot reach any of these processes cannot break the session, so the guard does
 * not need to stop it. The ancestors matter because Pi may run under a shell or a supervisor
 * that shares the terminal; killing those ends the session just as effectively.
 */
export function currentProcessIdentity(pid: number = process.pid): ProcessIdentity {
    const pids = new Set<number>();
    const names = new Set<string>(DEFAULT_NAMES);
    const executable = typeof process.execPath === "string" ? basename(process.execPath) : "";
    if (executable) names.add(executable.replace(/\.exe$/iu, "").toLowerCase());

    let current: number | undefined = pid;
    for (let depth = 0; current !== undefined && depth < 32; depth += 1) {
        pids.add(current);
        const name = processName(current);
        if (name) names.add(name.replace(/\.exe$/iu, ""));
        const next: number | undefined = parentPid(current);
        if (next === undefined || next <= 1 || pids.has(next)) break;
        current = next;
    }
    return { pids, names };
}

function normalizeName(value: string): string {
    return value.trim().replace(/^['"]|['"]$/gu, "").replace(/\.exe$/iu, "").toLowerCase();
}

/** Name patterns arrive as exact names, globs, or regexes from `pkill -f`. */
function nameMatches(pattern: string, name: string): boolean {
    const raw = normalizeName(pattern);
    if (!raw) return true;
    const escaped = raw.replace(/[.+^${}()|[\]\\]/gu, "\\$&").replace(/\*/gu, ".*").replace(/\?/gu, ".");
    try {
        // Word-ish boundary so `node` matches `node` and `node.exe` but not `nodejs-helper`.
        return new RegExp(`(?:^|[^a-z0-9_.-])${escaped}(?:$|[^a-z0-9_.-])`, "iu").test(name)
            || new RegExp(`^${escaped}$`, "iu").test(name);
    } catch {
        return name.includes(raw);
    }
}

function mentionsProtectedName(text: string, identity: ProcessIdentity): boolean {
    const tokens = text.split(/[^A-Za-z0-9_.-]+/u).filter(Boolean);
    return tokens.some((token) => {
        const normalized = normalizeName(token);
        return identity.names.has(normalized) || [...identity.names].some((name) => nameMatches(normalized, name));
    });
}

/**
 * True when the finding could terminate this Pi session.
 *
 * Name/image selectors only matter when they match a process in this session's tree. Explicit
 * group targets (`kill 0`, negative process groups, `kill -1`) always include it. Runtime-selected
 * and unknown targets are treated as touching it only when nothing better can be proven, which
 * keeps genuinely unprovable broad sweeps guarded while letting unrelated cleanup through.
 */
export function findingTouchesThisPi(
    finding: TerminationFinding,
    identity: ProcessIdentity,
    command: string,
): boolean {
    switch (finding.target) {
        case "name":
            if (!finding.selector) return true;
            return [...identity.names].some((name) => nameMatches(finding.selector ?? "", name));
        case "pid": {
            const value = Number(finding.selector);
            return !Number.isInteger(value) || identity.pids.has(value);
        }
        case "group":
            return true;
        case "runtime":
            return mentionsProtectedName(command, identity);
        case "unknown":
            return true;
        default:
            return true;
    }
}

/** Short, model-facing summary of what would have died. */
export function describeProtectedProcesses(identity: ProcessIdentity): string {
    return `this Pi session (PIDs ${[...identity.pids].join(", ")}; names ${[...identity.names].join(", ")})`;
}

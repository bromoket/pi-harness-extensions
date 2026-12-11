import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { quotaStateRoot } from "../pi-quota-guard/state.ts";

export type HarnessLogger = (level: "debug" | "info" | "warn" | "error", event: string, fields?: Record<string, unknown>) => void;
export type HarnessLogOptions = {
    agentDir?: string; env?: NodeJS.ProcessEnv; now?: () => number;
    sessionId?: () => string | undefined; maxBytes?: number;
};
const OFF = new Set(["0", "false", "off", "no"]);
const MAX_RECORD = 8192;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const RETAIN_MS = 7 * 24 * 3600_000;
const FILE = `harness-${new Date().toISOString().slice(0, 10).replaceAll("-", "")}-${process.pid}-${randomUUID().replaceAll("-", "").slice(0, 16)}.jsonl`;
const OWNED_FILE = /^harness-\d{8}-(\d+)-[a-f0-9]{16}\.jsonl(?:\.[123])?$/;
const prepared = new Set<string>();
let currentSessionId: string | undefined;
/** Updated only by public lifecycle context, never by reading transcript stores. */
export function setHarnessLogSession(sessionId: string | undefined): void { currentSessionId = sessionId; }
const sensitiveKey = /auth|credential|secret|password|passwd|cookie|headers?|prompt|images?|clipboard|arguments?|args|payload|body|content|command|stdin|stdout|stderr|stack|token|(?:access|refresh|api)[_-]?(?:token|key)|^(?:key|text|input|output|messages?|access|refresh)$/i;

/** Bounded strings only. Do not use this as permission to log arbitrary request/user contents. */
function clean(value: string, limit = 512): string {
    // Bound work before regex processing. Reject rather than partially preserve very long data blobs.
    if (value.length > 4096) return "[omitted:long-string]";
    return stripVTControlCharacters(value)
        .replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
        .replace(/\b(?:Bearer|Basic)\s+\S+/gi, "[redacted]")
        .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[redacted]")
        .replace(/\b(?:sk-[A-Za-z0-9_-]+|gh[pousr]_[A-Za-z0-9_]+)\b/g, "[redacted]")
        .replace(/https?:\/\/[^\s]+/gi, value => {
            try { const url = new URL(value); return `${url.protocol}//${url.host}/[redacted]`; }
            catch { return "[redacted]"; }
        })
        .replace(/-----BEGIN[^]*?(?:-----END[^]*?-----|$)/g, "[redacted]")
        .slice(0, limit);
}

type LogValue = string | number | boolean | null | LogValue[] | { [key: string]: LogValue };
function sanitize(fields: unknown): LogValue {
    const seen = new WeakSet<object>();
    let remaining = 96;
    function walk(value: unknown, depth: number): LogValue {
        if (--remaining < 0 || depth > 4) return "[omitted:budget]";
        if (value === null || typeof value === "boolean") return value;
        if (typeof value === "number") return Number.isFinite(value) ? value : null;
        if (typeof value === "string") return clean(value);
        if (typeof value !== "object") return `[${typeof value}]`;
        if (seen.has(value)) return "[circular]";
        seen.add(value);
        if (value instanceof Error) {
            // Error messages/stack/cause can echo prompts, request bodies or credentials. Keep only
            // diagnostic classification fields, never invoke getters or serialize an Error wholesale.
            const code = Object.getOwnPropertyDescriptor(value, "code")?.value;
            const status = Object.getOwnPropertyDescriptor(value, "status")?.value;
            return { type: "Error", ...(typeof code === "string" ? { code: clean(code, 64) } : {}),
                ...(typeof status === "number" ? { status } : {}), diagnostic: "[redacted]" };
        }
        if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return "[omitted:binary]";
        const out: Record<string, LogValue> = Object.create(null);
        let count = 0;
        for (const key in value) {
            if (!Object.hasOwn(value, key)) continue;
            if (count++ >= 16) { out.truncated = true; break; }
            const descriptor = Object.getOwnPropertyDescriptor(value, key);
            if (!descriptor || !("value" in descriptor)) { out[clean(key, 64)] = "[omitted:accessor]"; continue; }
            const countOnly = typeof descriptor.value === "number" && /^(?:routedImages|imageCount|messageCount|tokenCount|textCharCount)$/.test(key);
            out[clean(key, 64)] = sensitiveKey.test(key) && !countOnly ? "[redacted]" : walk(descriptor.value, depth + 1);
        }
        return Array.isArray(value) ? Object.values(out) : out;
    }
    return walk(fields, 0);
}

/** No file reads from session/auth stores: only the profile's declared canonical state root. */
export function harnessLogStatus(options: HarnessLogOptions = {}): { debug: boolean; path: string; available: boolean } {
    try {
        const env = options.env ?? process.env;
        const root = quotaStateRoot(options.agentDir ?? env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi/agent"));
        const path = join(root, "logs", FILE);
        return { debug: !OFF.has((env.PI_HARNESS_DEBUG ?? "").toLowerCase()), path, available: statSync(root).isDirectory() };
    } catch { return { debug: false, path: "", available: false }; }
}

function plainFile(path: string): boolean {
    try { const stat = lstatSync(path); return stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1; }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
}
function processAlive(pid: number): boolean {
    try { process.kill(pid, 0); return true; }
    catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}
function prepare(directory: string): void {
    try { mkdirSync(directory, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Refusing linked logging directory");
    if (prepared.has(directory)) return;
    prepared.add(directory);
    if (prepared.size > 64) { const first = prepared.values().next().value; if (first) prepared.delete(first); }
    // Only expired files with our exact filename and a provably absent owner. Recent files and
    // living processes are never pruned. No recursive traversal and at most 512 candidates.
    for (const name of readdirSync(directory).slice(0, 512)) {
        const match = OWNED_FILE.exec(name);
        if (!match || processAlive(Number(match[1]))) continue;
        const path = join(directory, name), metadata = lstatSync(path);
        if (metadata.isFile() && !metadata.isSymbolicLink() && metadata.nlink === 1 && Date.now() - metadata.mtimeMs > RETAIN_MS) unlinkSync(path);
    }
}

/** File-only diagnostics; errors including context getters, redaction and IO always fail open. */
export function createHarnessLogger(component: string, options: HarnessLogOptions = {}): HarnessLogger {
    return (level, event, fields = {}) => {
        let fd: number | undefined;
        try {
            const env = options.env ?? process.env;
            if (level === "debug" && OFF.has((env.PI_HARNESS_DEBUG ?? "").toLowerCase())) return;
            const status = harnessLogStatus(options);
            if (!status.available) return;
            const root = quotaStateRoot(options.agentDir ?? env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi/agent"));
            const directory = join(root, "logs");
            const maxBytes = Math.max(512, Math.min(DEFAULT_MAX_BYTES, Math.floor(options.maxBytes ?? DEFAULT_MAX_BYTES)));
            const base = { version: 1, at: new Date((options.now ?? Date.now)()).toISOString(), level,
                component: clean(component, 64), event: clean(event, 96), pid: process.pid,
                sessionId: clean(options.sessionId?.() ?? currentSessionId ?? env.PI_SESSION_ID ?? "unknown", 96) };
            let line = JSON.stringify({ ...base, fields: sanitize(fields) }) + "\n";
            if (Buffer.byteLength(line) > Math.min(MAX_RECORD, maxBytes)) line = JSON.stringify({ ...base, fields: "[omitted:record-budget]" }) + "\n";
            if (Buffer.byteLength(line) > maxBytes) return;
            prepare(directory);
            if (!plainFile(status.path)) return;
            if (statSync(status.path, { throwIfNoEntry: false })?.size && (statSync(status.path).size + Buffer.byteLength(line)) > maxBytes) {
                for (let i = 3; i >= 1; i--) {
                    const from = i === 1 ? status.path : `${status.path}.${i - 1}`, to = `${status.path}.${i}`;
                    if (!plainFile(from) || !plainFile(to)) return;
                    try { renameSync(from, to); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
                }
            }
            fd = openSync(status.path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), 0o600);
            const metadata = fstatSync(fd);
            if (!metadata.isFile() || metadata.nlink !== 1) return;
            fchmodSync(fd, 0o600);
            writeSync(fd, line);
        } catch { /* Never block the request, input, guard or session being observed. */ }
        finally { if (fd !== undefined) { try { closeSync(fd); } catch { /* diagnostic IO only */ } } }
    };
}

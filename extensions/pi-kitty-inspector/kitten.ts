import { execFile } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";

export type KittyErrorCode =
    /** `kitten` is missing, not executable, or cannot reach a kitty instance. */
    | "KITTY_UNAVAILABLE"
    /** kitty answered with an error this extension does not classify further. */
    | "KITTY_ERROR"
    /** The target window no longer exists. */
    | "WINDOW_GONE"
    /** kitty found no window matching the requested search expression. */
    | "NO_MATCH"
    /** The call exceeded its deadline or was aborted. */
    | "TIMEOUT";

export interface KittyError {
    code: KittyErrorCode;
    message: string;
}

export type KittyResult = { ok: true; data: string } | { ok: false; error: KittyError };

export interface KittyRunOptions {
    timeoutMs?: number;
    signal?: AbortSignal;
}

export interface KittyClient {
    /** Run `kitten <args...>`; `args` always starts with `"@"`. */
    run(args: string[], options?: KittyRunOptions): Promise<KittyResult>;
}

type ExecKitty = (
    file: string,
    args: readonly string[],
    options: { timeout: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv; maxBuffer: number },
    callback: (error: (Error & { code?: string | number; killed?: boolean; signal?: string }) | null, stdout: string, stderr?: string) => void,
) => unknown;

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_STDOUT_BYTES = 4 * 1024 * 1024;

function defaultIsExecutable(path: string): boolean {
    try {
        if (!statSync(path).isFile()) return false;
        accessSync(path, constants.X_OK);
        return true;
    } catch {
        return false;
    }
}

/**
 * Resolve the `kitten` client binary.
 *
 * `PI_KITTY_BIN` wins when set: it is the escape hatch for a kitty installed
 * outside PATH (for example a source build), and it is also how the tests point
 * at a recording stub. Otherwise the first executable `kitten` on PATH wins.
 */
export function findKittenExecutable(
    env: NodeJS.ProcessEnv = process.env,
    isExecutable: (path: string) => boolean = defaultIsExecutable,
): string | undefined {
    const override = env.PI_KITTY_BIN?.trim();
    if (override) return isExecutable(override) ? override : undefined;
    const pathValue = env.PATH ?? "";
    const suffixes = (env.OS ?? process.platform) === "Windows_NT" ? [".exe", ""] : [""];
    for (const entry of pathValue.split(delimiter)) {
        if (!entry) continue;
        for (const suffix of suffixes) {
            const candidate = join(entry, `kitten${suffix}`);
            if (isExecutable(candidate)) return candidate;
        }
    }
    return undefined;
}

function firstLine(text: string | undefined): string {
    return text?.split(/\r?\n/u).map((line) => line.trim()).find(Boolean) ?? "";
}

function classifyFailure(text: string): KittyErrorCode {
    const lower = text.toLowerCase();
    // kitty remote control answers both cases with "No matching windows/tabs".
    if (lower.includes("no matching window") || lower.includes("no matching tab")) return "NO_MATCH";
    if (lower.includes("no such window") || lower.includes("window not found")) return "WINDOW_GONE";
    if (
        lower.includes("remote control is disabled")
        || lower.includes("allow_remote_control")
        || lower.includes("failed to connect")
        || lower.includes("connection refused")
        || lower.includes("no such file or directory")
    ) {
        return "KITTY_UNAVAILABLE";
    }
    return "KITTY_ERROR";
}

function failure(error: Error & { code?: string | number; killed?: boolean; signal?: string }, stderr: string | undefined): KittyError {
    if (error.code === "ENOENT") {
        return { code: "KITTY_UNAVAILABLE", message: "kitten is not installed or is not on PATH." };
    }
    // Node reports its own timeout expiry as a killed child, not as an abort event.
    // Note `signal` is null (not undefined) for an ordinary non-zero exit.
    if (error.killed === true || error.signal != null) {
        return { code: "TIMEOUT", message: "kitten call timed out." };
    }
    const text = firstLine(stderr) || firstLine(error.message.replace(/^Command failed:[^:]*:\s*/u, "")) || "kitten failed.";
    const exitCode = Number(error.code);
    return { code: exitCode === 127 ? "KITTY_UNAVAILABLE" : classifyFailure(text), message: text };
}

export function createKittyClient(options: {
    bin: string;
    env?: NodeJS.ProcessEnv;
    exec?: ExecKitty;
    defaultTimeoutMs?: number;
}): KittyClient {
    const execImpl = (options.exec ?? execFile) as unknown as ExecKitty;
    const env = options.env ?? process.env;
    const defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    return {
        run(args, runOptions = {}) {
            return new Promise<KittyResult>((resolve) => {
                let settled = false;
                const finish = (value: KittyResult) => {
                    if (settled) return;
                    settled = true;
                    runOptions.signal?.removeEventListener("abort", abort);
                    resolve(value);
                };
                const abort = () => finish({ ok: false, error: { code: "TIMEOUT", message: "kitten call was aborted." } });
                if (runOptions.signal?.aborted) {
                    abort();
                    return;
                }
                runOptions.signal?.addEventListener("abort", abort, { once: true });
                execImpl(
                    options.bin,
                    args,
                    {
                        timeout: runOptions.timeoutMs ?? defaultTimeoutMs,
                        ...(runOptions.signal ? { signal: runOptions.signal } : {}),
                        env,
                        maxBuffer: MAX_STDOUT_BYTES,
                    },
                    (error, stdout, stderr) => {
                        if (error) {
                            finish({ ok: false, error: failure(error, stderr) });
                            return;
                        }
                        finish({ ok: true, data: stdout.trim() });
                    },
                );
            });
        },
    };
}

import { createHarnessLogger } from "../pi-harness-logging/logger.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
    currentProcessIdentity,
    describeProtectedProcesses,
    findingTouchesThisPi,
    type ProcessIdentity,
    type TerminationFinding,
} from "./identity.ts";

type s_tool_call_event = {
    toolName: string;
    input: unknown;
    toolCallId?: string;
};

type s_tool_result_event = {
    toolCallId?: string;
    content?: Array<{ type?: string; text?: string }>;
};

type s_extension_api = {
    on(event: "tool_call", handler: (event: s_tool_call_event) => unknown): void;
    on(event: "tool_result", handler: (event: s_tool_result_event) => unknown): void;
};

// Detection is driven by the parsed command name, never by the raw command text.
// Matching names anywhere in the text previously blocked read-only work: a grep whose
// PATTERN contained one of these words, a patch script that merely wrote the word, or a
// documentation edit about the guard itself. Only an actual command position counts.

interface SimpleCommand {
    name: string;
    args: string[];
}

const CONTROL_WORDS = new Set([
    "if", "then", "else", "elif", "fi",
    "do", "done", "while", "until", "for",
    "case", "esac", "!", "{", "}", "time",
]);

const COMMAND_WRAPPERS = new Set([
    "sudo", "env", "nohup", "builtin", "command", "exec",
]);

function parseShellCommands(command: string): SimpleCommand[] {
    const commands: SimpleCommand[] = [];
    let currentCommand: SimpleCommand | null = null;
    let inCommandPosition = true;

    let i = 0;
    const len = command.length;

    function flushCommand(): void {
        if (currentCommand && currentCommand.name) {
            commands.push(currentCommand);
            currentCommand = null;
        }
    }

    while (i < len) {
        const c = command[i];

        // 1. Whitespace
        if (c === " " || c === "\t" || c === "\r") {
            i++;
            continue;
        }

        // 2. Comments: # outside quotes up to newline or EOF
        if (c === "#") {
            while (i < len && command[i] !== "\n") {
                i++;
            }
            continue;
        }

        // 3. Newline: command terminator
        if (c === "\n") {
            flushCommand();
            inCommandPosition = true;
            i++;
            continue;
        }

        // 4. Control operators:
        // Multi-character control operators: ;;, &&, ||, |&
        if (i + 1 < len) {
            const two = command.slice(i, i + 2);
            if (two === ";;" || two === "&&" || two === "||" || two === "|&") {
                flushCommand();
                inCommandPosition = true;
                i += 2;
                continue;
            }
        }

        // Single-character control operators: ;, |, (, ), `
        if (c === ";" || c === "|" || c === "(" || c === ")" || c === "`") {
            flushCommand();
            inCommandPosition = true;
            i++;
            continue;
        }

        // Distinguish & as a control operator from redirection syntax (>&, <&, &>, &>>)
        if (c === "&") {
            if (command[i + 1] === ">") {
                // Redirection syntax &> or &>>: fall through to redirection handling below
            } else {
                flushCommand();
                inCommandPosition = true;
                i++;
                continue;
            }
        }

        // 5. Redirections:
        // Digits immediately followed by redirection op (e.g. 2>&1, 1>, 2>, 0<)
        // or standalone redirection op (>, >>, >|, >&, <, <<, <<<, <&, <>, &>, &>>)
        const redirMatch = /^(?:\d+(?:>>|>\||>&|>|<<<|<<-|<<|<>|<&|<)|&>>|&>|>>|>\||>&|>|<<<|<<-|<<|<>|<&|<)/.exec(command.slice(i));
        if (redirMatch) {
            i += redirMatch[0].length;
            // Skip whitespace before separate redirection operand
            while (i < len && (command[i] === " " || command[i] === "\t" || command[i] === "\r")) {
                i++;
            }
            // Consume attached or separate redirection operand and discard it
            readWord();
            continue;
        }

        // 6. Assignment prefix or normal shell word
        if (inCommandPosition && /^[A-Za-z_][A-Za-z0-9_]*=/.test(command.slice(i))) {
            readWord();
            continue;
        }

        const word = readWord();
        if (!word) {
            i++;
            continue;
        }

        if (inCommandPosition) {
            if (CONTROL_WORDS.has(word)) {
                flushCommand();
                if (word === "fi" || word === "done" || word === "esac" || word === "}") {
                    inCommandPosition = false;
                } else {
                    inCommandPosition = true;
                }
            } else {
                currentCommand = { name: word, args: [] };
                inCommandPosition = false;
            }
        } else {
            if (currentCommand) {
                currentCommand.args.push(word);
            }
        }
    }

    flushCommand();
    return commands;

    function readWord(): string {
        let word = "";
        while (i < len) {
            const ch = command[i];
            if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") break;
            if (ch === ";" || ch === "|" || ch === "(" || ch === ")" || ch === "`") break;
            if (ch === "&" && command[i + 1] !== ">") break;
            if (ch === "<" || ch === ">") break;
            if (ch === "&" && command[i + 1] === ">") break;

            // Single quote: '...'
            if (ch === "'") {
                i++;
                while (i < len && command[i] !== "'") {
                    word += command[i];
                    i++;
                }
                if (i < len) i++;
                continue;
            }

            // Double quote: "..."
            if (ch === '"') {
                i++;
                while (i < len && command[i] !== '"') {
                    if (command[i] === "\\" && i + 1 < len) {
                        const next = command[i + 1];
                        if (next === "$" || next === "`" || next === '"' || next === "\\" || next === "\n") {
                            word += next;
                            i += 2;
                            continue;
                        }
                    }
                    word += command[i];
                    i++;
                }
                if (i < len) i++;
                continue;
            }

            // Backslash escape outside quotes: \c
            if (ch === "\\") {
                i++;
                if (i < len) {
                    word += command[i];
                    i++;
                }
                continue;
            }

            word += ch;
            i++;
        }
        return word;
    }
}

function unwrapCommand(cmd: SimpleCommand): SimpleCommand {
    let currentName = cmd.name;
    let currentArgs = cmd.args;

    while (COMMAND_WRAPPERS.has(currentName.toLowerCase()) && currentArgs.length > 0) {
        let nextCmdIdx = 0;
        while (nextCmdIdx < currentArgs.length) {
            const arg = currentArgs[nextCmdIdx] ?? "";
            if (arg.startsWith("-")) {
                if ((arg === "-u" || arg === "-g" || arg === "-C") && nextCmdIdx + 1 < currentArgs.length) {
                    nextCmdIdx += 2;
                } else {
                    nextCmdIdx++;
                }
            } else if (arg.includes("=")) {
                nextCmdIdx++;
            } else {
                break;
            }
        }
        if (nextCmdIdx < currentArgs.length) {
            currentName = currentArgs[nextCmdIdx] ?? currentName;
            currentArgs = currentArgs.slice(nextCmdIdx + 1);
        } else {
            break;
        }
    }

    return { name: currentName, args: currentArgs };
}

function isKillCommand(name: string): boolean {
    const base = name.split("/").pop() ?? name;
    return /^kill(?:\.exe)?$/i.test(base);
}

function parseKillArgs(tokens: string[]): { operands: string[]; signalNumber: number | undefined } | undefined {
    let endOfOptions = false;
    let signalSpecified = false;
    let signalNumber: number | undefined;
    const operands: string[] = [];

    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i] ?? "";
        if (endOfOptions) {
            operands.push(token);
            continue;
        }
        if (token === "--") {
            endOfOptions = true;
            continue;
        }

        if (!signalSpecified && (token === "-s" || token === "-n")) {
            signalSpecified = true;
            const value = tokens[i + 1] ?? "";
            if (/^\d+$/.test(value)) signalNumber = parseInt(value, 10);
            i++;
            continue;
        }

        if (!signalSpecified && /^-(?:s|n)=?[A-Za-z0-9_]+$/i.test(token)) {
            signalSpecified = true;
            const inline = /^-(?:s|n)=?([A-Za-z0-9_]+)$/i.exec(token)?.[1] ?? "";
            if (/^\d+$/.test(inline)) signalNumber = parseInt(inline, 10);
            continue;
        }

        if (/^-(?:l|L|-list|-table)/i.test(token)) {
            return undefined;
        }

        if (/^-(?:p|a|f|-pid|-all)$/i.test(token)) {
            continue;
        }

        if (!signalSpecified && token.startsWith("-")) {
            const withoutHyphen = token.slice(1);
            if (/^[A-Za-z][A-Za-z0-9_]*$/.test(withoutHyphen)) {
                signalSpecified = true;
                continue;
            }
            if (/^\d+$/.test(withoutHyphen)) {
                const num = parseInt(withoutHyphen, 10);
                if (num > 64) {
                    operands.push(token);
                    endOfOptions = true;
                    continue;
                }
                if (i < tokens.length - 1) {
                    signalSpecified = true;
                    signalNumber = num;
                    continue;
                } else {
                    operands.push(token);
                    endOfOptions = true;
                    continue;
                }
            }
        }

        operands.push(token);
        endOfOptions = true;
    }

    return { operands, signalNumber };
}

function validateKillArgs(tokens: string[], processSelectorPresent: boolean): string | undefined {
    const parsed = parseKillArgs(tokens);
    if (!parsed) return undefined; // Listing signals, not sending one.
    const { operands, signalNumber } = parsed;
    // Signal 0 only performs error checking: it reports whether the target exists and
    // whether it may be signalled. It cannot terminate anything, so a liveness probe is
    // always allowed, whatever the target is.
    if (signalNumber === 0) return undefined;

    for (const op of operands) {
        if (/^[+-]?\d+$/.test(op)) {
            const pid = parseInt(op, 10);
            if (pid <= 0) {
                return "POSIX kill target 0 or process-group target";
            }
            continue;
        }
        // An owned PID held in a variable is still a targeted kill, and the block message
        // tells the caller to resolve it; the PowerShell and taskkill paths already accept
        // one. Breadth comes from selecting a process by name or image, so a variable
        // target is accepted only while no process-selection command appears in the same
        // command string.
        if (!processSelectorPresent && /^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(op)) {
            continue;
        }
        // Anything else was selected at runtime: a command substitution, piped input, or a
        // value with no visible owner. That is exactly the pattern that can terminate this
        // or a sibling Pi session, so it is refused even though the kill nominally names a
        // target.
        return "shell process-selection termination";
    }

    return undefined;
}

/**
 * True when any command in the string can enumerate other processes by name, image or
 * attributes. Such a listing can feed `kill` through a variable, so a variable kill target
 * is only trusted while none is present.
 */
function commandSelectsProcesses(command: string): boolean {
    const selectorNames = new Set(["pgrep", "pidof", "ps", "top", "htop", "fuser", "lsof"]);
    const commands = expandShellWrappers(parseShellCommands(command));
    if (commands.some((entry) => selectorNames.has(baseCommandName(entry.name)))) return true;
    // `jobs -p` prints the PIDs of the current shell's jobs, which is another selection path.
    return /\bjobs\b[^;\n|]*\s-p\b/u.test(command);
}

function detectPosixKillTarget(command: string): string | undefined {
    const simpleCommands = expandShellWrappers(parseShellCommands(command));
    const processSelectorPresent = commandSelectsProcesses(command);
    for (const rawCmd of simpleCommands) {
        const cmd = unwrapCommand(rawCmd);
        if (isKillCommand(cmd.name)) {
            const violation = validateKillArgs(cmd.args, processSelectorPresent);
            if (violation) return violation;
        }
    }
    return undefined;
}

/** Lowercased command basename with any Windows extension removed. */
function baseCommandName(name: string): string {
    const last = name.split(/[\\/]/).pop() ?? name;
    return last.replace(/\.exe$/iu, "").toLowerCase();
}

/**
 * True when the arguments select a process by identifier rather than by name or image.
 *
 * The value is deliberately not required to be a literal integer: resolving the owned PID
 * into a shell variable first and then targeting it is the correct way to do this, and it is
 * what the block message tells the caller to do. Breadth comes from selecting by name
 * (`/IM`, `-Name`), which the callers check before this rule, so an identifier is a target
 * even when its value arrives as a command substitution such as `-Id (Get-Process x).Id`;
 * the parser splits on parentheses, so requiring the value to sit adjacent to the flag
 * would refuse that form for no safety gain.
 */
function hasIdSelector(args: string[]): boolean {
    for (let index = 0; index < args.length; index += 1) {
        const flag = args[index] ?? "";
        if (/^(?:-|\/){1,2}(?:pid|id)$/iu.test(flag)) return true;
    }
    return false;
}


/**
 * Names that can run a further command string supplied as an argument.
 * Without unwrapping these, `cmd /c taskkill /im ...` and
 * `pwsh -Command "Stop-Process -Name x"` would hide their inner command.
 */
const SHELL_WRAPPERS: ReadonlyMap<string, RegExp> = new Map([
    ["cmd", /^\/+[ck]$/iu],
    ["sh", /^-c$/u],
    ["bash", /^-c$/u],
    ["dash", /^-c$/u],
    ["zsh", /^-c$/u],
    ["ksh", /^-c$/u],
    ["pwsh", /^-(?:command|c):?$/iu],
    ["powershell", /^-(?:command|c):?$/iu],
]);

/** Recursively append commands hidden behind a shell wrapper. */
function expandShellWrappers(commands: SimpleCommand[], depth = 0): SimpleCommand[] {
    if (depth > 3) return commands;
    const expanded: SimpleCommand[] = [];
    for (const command of commands) {
        expanded.push(command);
        const base = baseCommandName(command.name);
        const flagPattern = SHELL_WRAPPERS.get(base);
        if (!flagPattern) continue;
        const flagIndex = command.args.findIndex((argument) => flagPattern.test(argument));
        if (flagIndex < 0 || flagIndex + 1 >= command.args.length) continue;
        const inner = command.args.slice(flagIndex + 1).join(" ");
        expanded.push(...expandShellWrappers(parseShellCommands(inner), depth + 1));
    }
    return expanded;
}

/** True when a kill-like command is fed by a process-selection pipeline. */
function isSelectionPipedKill(command: SimpleCommand): boolean {
    if (baseCommandName(command.name) !== "xargs") return false;
    return command.args.some((argument) => isKillCommand(argument));
}

/**
 * Report the first broad process-termination pattern in a command string.
 *
 * Every rule keys off a parsed command NAME, so mentioning one of these words as an
 * argument cannot trigger a block: `rg "taskkill"` runs the `rg` command, not
 * `taskkill`. Only genuine command positions, and the inner command of a shell wrapper,
 * are considered.
 */
export function detectProcessTermination(command: string): TerminationFinding | undefined {
    const commands = expandShellWrappers(parseShellCommands(command));
    const baseNames = new Set(commands.map((entry) => baseCommandName(entry.name)));
    const mentionsProcessObject =
        baseNames.has("get-process") ||
        baseNames.has("get-ciminstance") ||
        baseNames.has("get-wmiobject") ||
        baseNames.has("gwmi");

    for (const entry of commands) {
        const base = baseCommandName(entry.name);
        const args = entry.args;
        const argumentText = ` ${args.join(" ")} `;

        if (base === "pkill" || base === "killall" || base === "tskill") {
            return { reason: `${base} process matcher`, target: "name", selector: args.filter((argument) => !argument.startsWith("-")).join(" ") };
        }

        if (base === "taskkill") {
            if (/\/+im\b/iu.test(argumentText)) return { reason: "taskkill image selector", target: "name", selector: imageSelector(args) };
            if (!hasIdSelector(args)) return { reason: "taskkill without an explicit PID", target: "unknown" };
            continue;
        }

        if (base === "stop-process" || base === "spps") {
            if (/-name\b/iu.test(argumentText)) return { reason: "PowerShell process-name termination", target: "name", selector: namedSelector(args) };
            if (!hasIdSelector(args)) return { reason: "PowerShell unbounded process termination", target: "unknown" };
            continue;
        }

        if (isSelectionPipedKill(entry)) {
            return { reason: "shell process-selection termination", target: "runtime" };
        }

        if (base === "wmic") {
            const mentionsProcess = args.some((argument) => /^process$/iu.test(argument));
            const terminates =
                args.some((argument) => /^delete$/iu.test(argument)) ||
                (args.some((argument) => /^call$/iu.test(argument)) &&
                    args.some((argument) => /^terminate$/iu.test(argument)));
            if (mentionsProcess && terminates) return { reason: "WMIC process termination", target: "name", selector: wmicNameSelector(args) };
            continue;
        }

        // Object-model termination only counts beside a command that obtains process
        // objects. Otherwise a grep for `.Kill(` would be refused as if it terminated one.
        if (mentionsProcessObject) {
            if (base === "remove-ciminstance") return { reason: "PowerShell CIM/WMI process termination", target: "runtime" };
            if (
                base === "invoke-cimmethod" &&
                args.some((argument) => /^terminate$/iu.test(argument))
            ) {
                return { reason: "PowerShell CIM/WMI process termination", target: "runtime" };
            }
            if (/\.(?:kill|terminate)\b/iu.test(argumentText)) {
                return {
                    reason: base === "get-wmiobject" || base === "gwmi" || base === "get-ciminstance"
                        ? "PowerShell CIM/WMI process termination"
                        : "PowerShell process-object Kill call",
                    target: "runtime",
                };
            }
        }
    }

    const posix = detectPosixKillTarget(command);
    return posix === undefined ? undefined : posixFinding(posix);
}

/** Backwards-compatible view of the detector for callers that only need the reason. */
export function detectBroadProcessTermination(command: string): string | undefined {
    return detectProcessTermination(command)?.reason;
}

/** Value of `taskkill /IM <image>` or an equivalent image selector. */
function imageSelector(args: string[]): string | undefined {
    const index = args.findIndex((argument) => /^\/+im$/iu.test(argument));
    return index >= 0 ? args[index + 1] : undefined;
}

/** Value(s) of `-Name`/`spps -Name` selectors. */
function namedSelector(args: string[]): string | undefined {
    const index = args.findIndex((argument) => /^-name$/iu.test(argument));
    if (index < 0) return undefined;
    return args.slice(index + 1).filter((argument) => !argument.startsWith("-")).join(" ");
}

/** Name filter inside `wmic process where name='x' delete`. */
function wmicNameSelector(args: string[]): string | undefined {
    const match = args.join(" ").match(/name\s*=\s*['"]?([^'"\s)]+)['"]?/iu);
    return match?.[1];
}

/**
 * A literal PID that belongs to this session is still a self-kill, even though the same
 * form is correct for a PID the agent owns. Only the identity can tell them apart.
 */
export function literalKillOfProtectedPid(command: string, identity: ProcessIdentity): number | undefined {
    for (const rawCmd of expandShellWrappers(parseShellCommands(command))) {
        const cmd = unwrapCommand(rawCmd);
        if (!isKillCommand(cmd.name)) continue;
        const parsed = parseKillArgs(cmd.args);
        if (!parsed || parsed.signalNumber === 0) continue;
        for (const argument of parsed.operands) {
            if (!/^\d+$/u.test(argument)) continue;
            const pid = Number(argument);
            if (pid > 1 && identity.pids.has(pid)) return pid;
        }
    }
    return undefined;
}

/** POSIX kill findings are group sweeps or runtime-selected targets. */
function posixFinding(reason: string): TerminationFinding {
    return reason.includes("process-group") ? { reason, target: "group" } : { reason, target: "runtime" };
}

function commandFrom(event: s_tool_call_event): string | undefined {
    if (event.toolName !== "bash" && event.toolName !== "powershell") return undefined;
    if (!event.input || typeof event.input !== "object" || Array.isArray(event.input)) return undefined;
    const input = event.input as Record<string, unknown>;
    if (typeof input.command === "string") return input.command;
    if (typeof input.script === "string") return input.script;
    return undefined;
}

/**
 * Off switch, read on every call so it applies without restarting Pi:
 *   PI_PROCESS_SAFETY=off                      (environment, e.g. one launch)
 *   <profile>/process-safety.json {"enabled": false}   (persistent, per profile)
 */
export function processSafetyEnabled(): boolean {
    const flag = (process.env.PI_PROCESS_SAFETY ?? "").trim().toLowerCase();
    if (flag === "off" || flag === "0" || flag === "false") return false;
    const dir = process.env.PI_CODING_AGENT_DIR;
    if (!dir) return true;
    try {
        const saved = JSON.parse(readFileSync(join(dir, "process-safety.json"), "utf8")) as { enabled?: unknown };
        return saved.enabled !== false;
    } catch {
        return true;
    }
}

export default function createProcessSafetyExtension(pi: s_extension_api): void {
    const log = createHarnessLogger("process-safety");
    // Calls that carried a broad pattern but could not have reached this session. The model still
    // gets told, so it learns the risk without being stopped from legitimate cleanup.
    const cautioned = new Set<string>();

    pi.on("tool_call", (event) => {
        if (!processSafetyEnabled()) return undefined;
        const command = commandFrom(event);
        if (!command) return undefined;
        const identity: ProcessIdentity = currentProcessIdentity();
        // A literal PID is normally the correct way to target an owned process, so it is checked
        // against the real process tree before the pattern detector gets a say.
        const selfPid = literalKillOfProtectedPid(command, identity);
        if (selfPid !== undefined) {
            log("warn", "termination.blocked", { operationId: event.toolCallId, targetPid: selfPid, category: "protected-pid" });
            return {
                block: true,
                reason: `Blocked POSIX kill of a protected process ID: PID ${selfPid} is ${describeProtectedProcesses(identity)}. `
                    + "Killing it ends this session immediately. If you meant a process you started, use its own PID; "
                    + "never reuse a PID from ps output that matches the agent, bun, node, pi, or a parent shell. "
                    + "Nothing was killed and this turn continues; choose a different target and carry on.",
            };
        }
        const finding = detectProcessTermination(command);
        if (!finding) return undefined;
        if (!findingTouchesThisPi(finding, identity, command)) {
            log("info", "termination.cautioned", { operationId: event.toolCallId, category: "outside-session" });
            if (event.toolCallId) cautioned.add(event.toolCallId);
            return undefined;
        }

        log("warn", "termination.blocked", { operationId: event.toolCallId, category: "protected-selection" });
        return {
            block: true,
            reason: `Blocked ${finding.reason}: it would terminate ${describeProtectedProcesses(identity)}. `
                + "Do not select processes by name, image, or group here; target only a process you own, "
                + "by a literal PID or a PID you resolved into a variable, for example "
                + `kill -TERM $$pid, kill -TERM 12345, taskkill /PID $$pid, or Stop-Process -Id $$pid. `
                + "Use kill -0 $$pid to probe liveness. Selecting a name that happens to match this session "
                + "(node, bun, pi, or a parent shell) is refused because it ends the session mid-task; "
                + "if you meant a different program, name that program explicitly or use its PID. "
                + "Nothing was killed and this turn continues; retry with a narrower target and carry on.",
        };
    });

    pi.on?.("tool_result", (event) => {
        const id = (event as { toolCallId?: string }).toolCallId;
        if (!id || !cautioned.delete(id)) return undefined;
        const content = (event as { content?: Array<{ type?: string; text?: string }> }).content;
        if (!Array.isArray(content)) return undefined;
        const note = {
            type: "text" as const,
            text: "Note from pi-process-safety: that command selected processes by name, image, or group. "
                + "It was allowed because the selection cannot match this Pi session, but a broader pattern "
                + "(node, bun, pi, or a parent shell) would have been blocked. Prefer a literal or captured PID.",
        };
        return { content: [...content, note] };
    });
}

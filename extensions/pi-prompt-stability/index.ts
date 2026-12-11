import { realpathSync } from "node:fs";
import { isAbsolute, relative } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Keeps the system prompt byte-identical across Pi launches, so a relaunch, resume or reload does not
 * invalidate the whole prompt cache.
 *
 * pi-profile-switch starts every Pi process in a fresh agent directory
 * (`~/.pi-profile-switch/instances/launch-<random>/`), a symlink farm into `~/.pi/agent`. Pi renders paths
 * under it into the prompt: the global AGENTS.md (`<project_instructions path=…>`) and every packaged skill
 * (`<location>…</location>`). Each launch therefore changed the prompt, and every provider re-wrote the
 * whole conversation to its cache on the next request; claude-bridge also discards its Claude Code session,
 * because the recorded prompt digest no longer matches. Measured on the operator's main session: every
 * relaunch re-billed the full context (135k–760k tokens).
 *
 * Fix: in `before_agent_start`, replace such paths with their resolved targets. They name the same files,
 * and the targets do not change between launches. Pi deep-copies these options for each run, so this
 * touches only the rendered prompt; skill loading and `/skill:` commands keep their own paths.
 */

type Realpath = (path: string) => string;

interface PromptOptions {
    contextFiles?: { path: string }[];
    skills?: { filePath: string; baseDir?: string }[];
}

/** The resolved target of `path` when it lies inside `agentDir`; otherwise `path` unchanged. */
export function stablePath(path: string, agentDir: string, realpath: Realpath = realpathSync): string {
    // Strictly inside the agent dir, with the platform's separators (Windows paths use backslashes).
    const inside = relative(agentDir, path);
    if (!inside || inside.startsWith("..") || isAbsolute(inside)) return path;
    try {
        return realpath(path);
    } catch {
        return path; // Missing target: keep what Pi rendered rather than inventing a path.
    }
}

/** Rewrites the prompt paths in place; returns how many changed. */
export function stabilizePromptPaths(options: PromptOptions, agentDir: string, realpath: Realpath = realpathSync): number {
    let changed = 0;
    const fix = (path: string): string => {
        const next = stablePath(path, agentDir, realpath);
        if (next !== path) changed++;
        return next;
    };
    for (const file of options.contextFiles ?? []) file.path = fix(file.path);
    for (const skill of options.skills ?? []) {
        skill.filePath = fix(skill.filePath);
        if (typeof skill.baseDir === "string") skill.baseDir = fix(skill.baseDir);
    }
    return changed;
}

export default function promptStability(pi: ExtensionAPI): void {
    pi.on("before_agent_start", (event) => {
        stabilizePromptPaths(event.systemPromptOptions as PromptOptions, getAgentDir());
    });
}

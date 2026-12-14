import { createHarnessLogger } from "../pi-harness-logging/logger.ts";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

type s_capability_input = {
    browser: boolean;
    computer: boolean;
    subagents: boolean;
};

type s_capability_state = {
    browser: "enabled" | "disabled";
    computer: "enabled" | "disabled";
    subagents: "enabled" | "disabled";
};

export type s_surface_manifest = s_capability_state & {
    skillPacks: string[];
    mcpServers: string[];
    profile?: string;
};

type s_context_usage = {
    tokens: number | null;
    contextWindow: number;
    percent: number | null;
};

type s_widget_theme = {
    fg(name: string, text: string): string;
};

type s_widget_component = {
    render(width: number): string[];
    invalidate(): void;
};

type s_command_context = {
    ui: {
        notify(message: string, type?: "info" | "warning" | "error"): void;
        setWidget?(
            key: string,
            content: ((tui: unknown, theme: s_widget_theme) => s_widget_component) | string[] | undefined,
            options?: { placement?: "aboveEditor" | "belowEditor" },
        ): void;
    };
    mode?: "tui" | "rpc" | "json" | "print";
    hasUI?: boolean;
    model?: {
        provider: string;
        id: string;
    };
    thinkingLevel?: string;
    getContextUsage?(): s_context_usage | undefined;
};

type i_pi = {
    getFlag?(name: string): unknown;
    on?(
        event: "session_start",
        handler: (event: unknown, context: s_command_context) => Promise<void> | void,
    ): void;
    registerCommand(
        name: string,
        options: {
            description: string;
            handler(args: string, context: s_command_context): Promise<void>;
        },
    ): void;
};

type s_extension_options = {
    agentDir?: string;
    profileName?: string;
    runtimeEnv?: Record<string, string | undefined>;
    load?: () => Promise<s_surface_manifest>;
};

function asRecord(value: unknown, label: string): Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error(`${label} must be a JSON object`);
    }
    return value as Record<string, unknown>;
}

function stringList(value: unknown, label: string): string[] {
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || entry.length === 0)) {
        throw new Error(`${label} must contain non-empty strings`);
    }
    return [...new Set(value)];
}

export function resolveSurfaceAgentDir(agentDir: string, profileName?: string): string {
    if (profileName === undefined || profileName.length === 0) return agentDir;
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(profileName)) {
        throw new Error("Pi project profile name must be safe kebab-case");
    }
    // Schema names select resources inside this instance, never a sibling installation.
    return agentDir;
}

export function surfaceFor(input: s_capability_input): s_capability_state {
    if (
        typeof input.browser !== "boolean"
        || typeof input.computer !== "boolean"
        || typeof input.subagents !== "boolean"
    ) {
        throw new Error("browser, computer, and subagents must be booleans");
    }
    return {
        browser: input.browser ? "enabled" : "disabled",
        computer: input.computer ? "enabled" : "disabled",
        subagents: input.subagents ? "enabled" : "disabled",
    };
}

function compactNumber(value: number | null | undefined): string {
    if (value === null || value === undefined || !Number.isFinite(value)) return "?";
    const absolute = Math.abs(value);
    if (absolute >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}m`;
    if (absolute >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
    return String(Math.round(value));
}

function clipText(text: string, width: number): string {
    if (width <= 0) return "";
    const characters = [...text];
    if (characters.length <= width) return text;
    if (width === 1) return "…";
    return `${characters.slice(0, width - 1).join("")}…`;
}

function runtimeMarkerActive(value: string | undefined): boolean {
    return value === "1" || value?.toLowerCase() === "true";
}

function subagentsActive(
    pi: i_pi,
    surface: s_surface_manifest,
    runtimeEnv: Record<string, string | undefined>,
): boolean {
    return runtimeMarkerActive(runtimeEnv.PI_SUBAGENTS_ACTIVE)
        || pi.getFlag?.("subagents") === true
        || pi.getFlag?.("subagents") === "true"
        || surface.subagents === "enabled";
}

function runtimeSurface(
    pi: i_pi,
    surface: s_surface_manifest,
    runtimeEnv: Record<string, string | undefined>,
): s_surface_manifest {
    return {
        ...surface,
        computer: runtimeMarkerActive(runtimeEnv.PI_COMPUTER_ACTIVE) ? "enabled" : surface.computer,
        subagents: subagentsActive(pi, surface, runtimeEnv) ? "enabled" : surface.subagents,
    };
}

export function formatSurfaceBar(
    surface: s_surface_manifest,
    context: Pick<s_command_context, "model" | "thinkingLevel" | "getContextUsage">,
    isSubagentsActive = surface.subagents === "enabled",
    width = Number.POSITIVE_INFINITY,
): string {
    let usage: s_context_usage | undefined;
    try {
        usage = typeof context.getContextUsage === "function" ? context.getContextUsage() : undefined;
    } catch {
        usage = undefined;
    }
    const fullModel = context.model?.provider && context.model.id
        ? `${context.model.provider}/${context.model.id}`
        : (context.model?.id ?? "no model");
    const shortModel = context.model?.id?.split("/").at(-1) ?? "no model";
    const thinking = context.thinkingLevel ?? "thinking ?";
    const contextWindow = usage?.contextWindow ?? undefined;
    const contextStatus = usage
        ? `${compactNumber(usage.tokens)}/${compactNumber(contextWindow)}`
            + (usage.percent === null || usage.percent === undefined ? "" : ` (${usage.percent.toFixed(1)}%)`)
        : "?";
    const capabilityStatus = `web ${surface.browser === "enabled" ? "on" : "off"}`
        + ` · desktop ${surface.computer === "enabled" ? "on" : "off"}`
        + ` · agents ${isSubagentsActive ? "on" : "off"}`;
    const profilePrefix = surface.profile ? `${surface.profile} · ` : "";
    const variants = [
        [
            `◆ ${profilePrefix}${fullModel} · ${thinking}`,
            `ctx ${contextStatus}`,
            `MCP ${surface.mcpServers.length} · skills ${surface.skillPacks.length}`,
            capabilityStatus,
        ].join(" │ "),
        [
            `◆ ${profilePrefix}${shortModel} · ${thinking}`,
            `ctx ${contextStatus}`,
            `MCP ${surface.mcpServers.length} · skills ${surface.skillPacks.length}`,
            capabilityStatus,
        ].join(" │ "),
        [
            `◆ ${profilePrefix}${shortModel} · ${thinking}`,
            `ctx ${contextStatus}`,
            `MCP ${surface.mcpServers.length}`,
            `agents ${isSubagentsActive ? "on" : "off"}`,
        ].join(" │ "),
        [
            `◆ ${profilePrefix}${shortModel} · ${thinking}`,
            `ctx ${contextStatus}`,
            `agents ${isSubagentsActive ? "on" : "off"}`,
        ].join(" │ "),
    ];
    return variants.find((variant) => [...variant].length <= width)
        ?? clipText(variants.at(-1) ?? "", width);
}

export async function loadSurfaceManifest(agentDir: string, profileName?: string): Promise<s_surface_manifest> {
    if (profileName === undefined) {
        try {
            const metadata = JSON.parse(await readFile(join(agentDir, "pi-profile.json"), "utf8"));
            if (typeof metadata?.profile === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(metadata.profile)) {
                profileName = metadata.profile;
            }
        } catch { /* Direct Pi launches have no upstream profile metadata. */ }
    }
    const [settingsText, mcpText] = await Promise.all([
        readFile(join(agentDir, "settings.json"), "utf8"),
        readFile(join(agentDir, "mcp.json"), "utf8"),
    ]);
    const settings = asRecord(JSON.parse(settingsText), "settings");
    const mcp = asRecord(JSON.parse(mcpText), "MCP configuration");
    const mcpServers = asRecord(mcp.mcpServers ?? {}, "mcpServers");
    const capabilities = surfaceFor({
        browser: settings.browser as boolean,
        computer: settings.computer as boolean,
        // `subagents` is an object in the shipped settings (tool activation, limits, overrides) and
        // loading the pi-subagents package is what enables the capability; `true` is the legacy form.
        subagents: settings.subagents === true || (typeof settings.subagents === "object" && settings.subagents !== null),
    });

    return {
        ...(profileName ? { profile: profileName } : {}),
        skillPacks: stringList(settings.skillPacks, "skillPacks"),
        mcpServers: Object.keys(mcpServers).sort(),
        ...capabilities,
    };
}

function formatSurface(surface: s_surface_manifest, context: s_command_context): string {
    let usage: { tokens: number | null; contextWindow: number; percent: number | null } | undefined;
    try {
        usage = typeof context?.getContextUsage === "function" ? context.getContextUsage() : undefined;
    } catch {
        usage = undefined;
    }
    const contextStatus = usage
        ? `${usage.tokens !== null && usage.tokens !== undefined ? usage.tokens.toLocaleString("en-US") : "unknown"} / ${usage.contextWindow !== null && usage.contextWindow !== undefined ? usage.contextWindow.toLocaleString("en-US") : "unknown"} tokens`
            + (usage.percent === null || usage.percent === undefined ? "" : ` (${usage.percent.toFixed(1)}%)`)
        : "unavailable";
    const modelDisplay = context?.model?.provider && context?.model?.id
        ? `${context.model.provider}/${context.model.id}`
        : (context?.model?.id ?? "unavailable");
    return [
        ...(surface.profile ? [`Profile: ${surface.profile}`] : []),
        `Skills: ${surface.skillPacks.join(", ") || "none"}`,
        `MCP: ${surface.mcpServers.join(", ") || "none"}`,
        `Browser: ${surface.browser}`,
        `Computer: ${surface.computer}`,
        `Subagents: ${surface.subagents}`,
        `Model: ${modelDisplay}`,
        `Thinking: ${context?.thinkingLevel ?? "unavailable"}`,
        `Context: ${contextStatus}`,
    ].join("\n");
}

export default function createProjectSurfaceExtension(pi: i_pi, options: s_extension_options = {}): void {
    const agentDir = options.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
    const profileName = options.profileName;
    const surfaceAgentDir = resolveSurfaceAgentDir(agentDir, profileName);
    const load = options.load ?? (() => loadSurfaceManifest(surfaceAgentDir, profileName));
    const runtimeEnv = options.runtimeEnv ?? process.env;
    const log = createHarnessLogger("project-surface", { agentDir, env: runtimeEnv });

    pi.on?.("session_start", async (_event, context) => {
        if (context.mode !== "tui" || context.hasUI !== true || !context.ui.setWidget) return;
        try {
            const surface = runtimeSurface(pi, await load(), runtimeEnv);
            log("debug", "surface.loaded", { skillCount: surface.skillPacks.length, mcpCount: surface.mcpServers.length });
            context.ui.setWidget(
                "pi-project-surface",
                (_tui, theme) => ({
                    render(width) {
                        const line = formatSurfaceBar(
                            surface,
                            context,
                            surface.subagents === "enabled",
                            width,
                        );
                        if (!line.startsWith("◆")) return [theme.fg("muted", line)];
                        return [
                            `${theme.fg("accent", "◆")}${theme.fg("muted", line.slice(1))}`,
                        ];
                    },
                    invalidate() {},
                }),
                { placement: "aboveEditor" },
            );
        } catch (error) {
            log("warn", "surface.initialize_failed", { error });
            const message = error instanceof Error ? error.message : String(error);
            context.ui.notify(`Unable to initialize Pi capability bar: ${message}`, "error");
        }
    });
    pi.registerCommand("surface", {
        description: "Show active Pi skill packs, MCP servers, and capability gates",
        async handler(_args, context) {
            try {
                const surface = runtimeSurface(pi, await load(), runtimeEnv);
                context.ui.notify(formatSurface(surface, context), "info");
            } catch (error) {
                log("warn", "surface.read_failed", { error });
                const message = error instanceof Error ? error.message : String(error);
                context.ui.notify(`Unable to read Pi capability surface: ${message}`, "error");
            }
        },
    });
}

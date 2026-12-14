import { describe, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import createProjectSurfaceExtension, {
    formatSurfaceBar,
    loadSurfaceManifest,
    resolveSurfaceAgentDir,
    surfaceFor,
} from "./index";

describe("Pi project capability surface", () => {
    test("reports capability state without values", () => {
        expect(surfaceFor({ browser: true, computer: false, subagents: false })).toEqual({
            browser: "enabled",
            computer: "disabled",
            subagents: "disabled",
        });
    });

    test("formats a compact OpenCode-style status rail without secret values", () => {
        const line = formatSurfaceBar(
            {
                skillPacks: ["workflow", "native-re"],
                mcpServers: ["context7", "x64dbg"],
                browser: "enabled",
                computer: "disabled",
                subagents: "disabled",
            },
            {
                model: { provider: "xeon-gateway", id: "google-antigravity/gemini-3.8-flash" },
                thinkingLevel: "high",
                getContextUsage: () => ({ tokens: 8192, contextWindow: 1048576, percent: 0.78125 }),
            },
            true,
        );

        expect(line).toBe(
            "◆ xeon-gateway/google-antigravity/gemini-3.8-flash · high"
            + " │ ctx 8.2k/1.0m (0.8%)"
            + " │ MCP 2 · skills 2"
            + " │ web on · desktop off · agents on",
        );
        expect(line).not.toContain("secret");
    });

    test("keeps the routed project profile visible at standard terminal width", () => {
        const line = formatSurfaceBar(
            {
                profile: "cloud-native-re",
                skillPacks: ["workflow", "native-re"],
                mcpServers: Array.from({ length: 10 }, (_value, index) => `mcp-${index}`),
                browser: "enabled",
                computer: "disabled",
                subagents: "disabled",
            },
            {
                model: { provider: "commandcode", id: "gpt-5.6-luna" },
                thinkingLevel: "off",
                getContextUsage: () => ({ tokens: 0, contextWindow: 1_100_000, percent: 0 }),
            },
            false,
            120,
        );
        expect(line.length).toBeLessThanOrEqual(120);
        expect(line).toContain("cloud-native-re");
    });

    test("preserves model, context, and agent state on narrow terminals", () => {
        const line = formatSurfaceBar(
            {
                skillPacks: ["workflow"],
                mcpServers: ["context7"],
                browser: "enabled",
                computer: "disabled",
                subagents: "disabled",
            },
            {
                model: { provider: "xeon-gateway", id: "google-antigravity/gemini-3.8-flash" },
                thinkingLevel: "high",
                getContextUsage: () => ({ tokens: 50000, contextWindow: 1000000, percent: 5 }),
            },
            false,
            96,
        );

        expect(line.length).toBeLessThanOrEqual(96);
        expect(line).toContain("gemini-3.8-flash");
        expect(line).toContain("ctx 50.0k/1.0m (5.0%)");
        expect(line).toContain("agents off");
    });

    test("loads only skill-pack and MCP names from the resolved profile", async () => {
        const root = await mkdtemp(join(tmpdir(), "pi-surface-"));
        await writeFile(join(root, "settings.json"), JSON.stringify({
            skillPacks: ["workflow", "native-re"],
            browser: true,
            computer: false,
            subagents: false,
            ignoredValue: "must-not-appear",
        }));
        await writeFile(join(root, "mcp.json"), JSON.stringify({
            mcpServers: {
                context7: { command: "secret-command", env: { PRIVATE_VALUE: "must-not-appear" } },
                x64dbg: { command: "another-secret-command" },
            },
        }));

        expect(await loadSurfaceManifest(root)).toEqual({
            skillPacks: ["workflow", "native-re"],
            mcpServers: ["context7", "x64dbg"],
            browser: "enabled",
            computer: "disabled",
            subagents: "disabled",
        });
    });

    test("treats configured subagent settings as enabled, because they load the extension", async () => {
        const root = await mkdtemp(join(tmpdir(), "pi-surface-configured-subagents-"));
        await writeFile(join(root, "settings.json"), JSON.stringify({
            skillPacks: ["workflow"],
            browser: true,
            computer: false,
            subagents: { maxThinking: "xhigh", defaultExtensions: [] },
        }));
        await writeFile(join(root, "mcp.json"), JSON.stringify({ mcpServers: {} }));

        expect(await loadSurfaceManifest(root)).toMatchObject({
            browser: "enabled",
            computer: "disabled",
            subagents: "enabled",
        });
    });

    test("handles mcp.json without mcpServers gracefully", async () => {
        const root = await mkdtemp(join(tmpdir(), "pi-surface-empty-mcp-"));
        await writeFile(join(root, "settings.json"), JSON.stringify({
            skillPacks: ["workflow"],
            browser: true,
            computer: false,
            subagents: false,
        }));
        await writeFile(join(root, "mcp.json"), JSON.stringify({}));

        expect(await loadSurfaceManifest(root)).toEqual({
            skillPacks: ["workflow"],
            mcpServers: [],
            browser: "enabled",
            computer: "disabled",
            subagents: "disabled",
        });
    });

    test("schema names never redirect surface reads into a sibling agent directory", () => {
        const base = join("home", "operator", ".pi", "agent");
        expect(resolveSurfaceAgentDir(base, "native-re")).toBe(base);
        expect(resolveSurfaceAgentDir(base, "cloud-native-re")).toBe(base);
        expect(resolveSurfaceAgentDir(base, undefined)).toBe(base);
        expect(() => resolveSurfaceAgentDir(base, "../stolen")).toThrow("safe kebab-case");
    });

    test("reads the selected schema name from upstream instance metadata", async () => {
        const root = await mkdtemp(join(tmpdir(), "pi-surface-schema-"));
        await writeFile(join(root, "settings.json"), JSON.stringify({
            skillPacks: ["workflow"], browser: true, computer: false, subagents: {},
        }));
        await writeFile(join(root, "mcp.json"), JSON.stringify({ mcpServers: {} }));
        await writeFile(join(root, "pi-profile.json"), JSON.stringify({ profile: "gpu-repair" }));
        expect(await loadSurfaceManifest(root)).toMatchObject({ profile: "gpu-repair" });
    });

    test("registers a self-explanatory surface command", async () => {
        type s_test_context = {
            ui: {
                notify(message: string, type?: "info" | "warning" | "error"): void;
            };
            model: { provider: string; id: string };
            thinkingLevel: string;
            getContextUsage(): { tokens: number; contextWindow: number; percent: number };
        };
        type s_test_handler = (args: string, context: s_test_context) => Promise<void>;

        let handler: s_test_handler | undefined;
        const pi = {
            registerCommand(name: string, options: { description: string; handler: s_test_handler }) {
                expect(name).toBe("surface");
                handler = options.handler;
            },
            getFlag(name: string) {
                return name === "subagents";
            },
        };
        createProjectSurfaceExtension(pi, {
            runtimeEnv: {
                PI_SUBAGENTS_ACTIVE: "1",
                PI_COMPUTER_ACTIVE: "true",
            },
            load: async () => ({
                skillPacks: ["workflow"],
                mcpServers: ["context7"],
                browser: "enabled",
                computer: "disabled",
                subagents: "disabled",
            }),
        });

        let notification = "";
        await handler?.("", {
            ui: {
                notify(message: string) {
                    notification = message;
                },
            },
            model: { provider: "xeon-gateway", id: "google-antigravity/gemini-3.8-flash" },
            thinkingLevel: "high",
            getContextUsage() {
                return { tokens: 8192, contextWindow: 1048576, percent: 0.78125 };
            },
        });
        expect(notification).toContain("Skills: workflow");
        expect(notification).toContain("MCP: context7");
        expect(notification).toContain("Browser: enabled");
        expect(notification).toContain("Computer: enabled");
        expect(notification).toContain("Subagents: enabled");
        expect(notification).toContain("Model: xeon-gateway/google-antigravity/gemini-3.8-flash");
        expect(notification).toContain("Thinking: high");
        expect(notification).toContain("Context: 8,192 / 1,048,576 tokens (0.8%)");
        expect(notification).not.toContain("PRIVATE_VALUE");
    });

    test("handles unavailable context and string subagents flag gracefully", async () => {
        type s_minimal_context = {
            ui: {
                notify(message: string, type?: "info" | "warning" | "error"): void;
            };
        };
        type s_handler = (args: string, context: s_minimal_context) => Promise<void>;

        let handler: s_handler | undefined;
        const pi = {
            registerCommand(_name: string, options: { description: string; handler: s_handler }) {
                handler = options.handler;
            },
            getFlag(name: string) {
                return name === "subagents" ? "true" : undefined;
            },
        };
        createProjectSurfaceExtension(pi, {
            load: async () => ({
                skillPacks: [],
                mcpServers: [],
                browser: "enabled",
                computer: "disabled",
                subagents: "disabled",
            }),
        });

        let notification = "";
        await handler?.("", {
            ui: {
                notify(message: string) {
                    notification = message;
                },
            },
        });
        expect(notification).toContain("Skills: none");
        expect(notification).toContain("MCP: none");
        expect(notification).toContain("Subagents: enabled");
        expect(notification).toContain("Model: unavailable");
        expect(notification).toContain("Thinking: unavailable");
        expect(notification).toContain("Context: unavailable");
    });

    test("installs one event-driven status widget in TUI mode", async () => {
        type s_session_context = {
            mode: "tui";
            hasUI: true;
            ui: {
                notify(message: string, type?: "info" | "warning" | "error"): void;
                setWidget(
                    key: string,
                    content: ((tui: unknown, theme: { fg(name: string, text: string): string }) => {
                        render(width: number): string[];
                        invalidate(): void;
                    }) | undefined,
                    options?: { placement?: "aboveEditor" | "belowEditor" },
                ): void;
            };
            model: { provider: string; id: string };
            thinkingLevel: string;
            getContextUsage(): { tokens: number; contextWindow: number; percent: number };
        };
        type s_session_handler = (event: unknown, context: s_session_context) => Promise<void> | void;

        let sessionStart: s_session_handler | undefined;
        let widgetFactory: Parameters<s_session_context["ui"]["setWidget"]>[1];
        const pi = {
            registerCommand() {},
            on(event: string, handler: s_session_handler) {
                if (event === "session_start") sessionStart = handler;
            },
            getFlag(name: string) {
                return name === "subagents";
            },
        };
        createProjectSurfaceExtension(pi, {
            load: async () => ({
                skillPacks: ["workflow"],
                mcpServers: ["context7"],
                browser: "enabled",
                computer: "disabled",
                subagents: "disabled",
            }),
        });

        const context: s_session_context = {
            mode: "tui",
            hasUI: true,
            ui: {
                notify() {},
                setWidget(key, content, options) {
                    expect(key).toBe("pi-project-surface");
                    expect(options).toEqual({ placement: "aboveEditor" });
                    widgetFactory = content;
                },
            },
            model: { provider: "xeon-gateway", id: "google-antigravity/gemini-3.8-flash" },
            thinkingLevel: "high",
            getContextUsage() {
                return { tokens: 50000, contextWindow: 1000000, percent: 5 };
            },
        };
        await sessionStart?.({}, context);
        expect(widgetFactory).toBeFunction();

        const component = widgetFactory?.({}, {
            fg(name, text) {
                return `[${name}]${text}`;
            },
        });
        const rendered = component?.render(200).join("\n") ?? "";
        expect(rendered).toContain("xeon-gateway/google-antigravity/gemini-3.8-flash");
        expect(rendered).toContain("agents on");
        expect(rendered).not.toContain("\n");
    });
});

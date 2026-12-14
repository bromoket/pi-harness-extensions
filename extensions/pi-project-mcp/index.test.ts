import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import createProjectMcpExtension, { loadProjectMcpServers } from "./index";

async function fixture(servers: unknown) {
    // macOS may report TMPDIR under /var, which is itself a symlink.
    const root = await mkdtemp(join(await realpath(tmpdir()), "pi-project-mcp-"));
    const agentDir = join(root, "cloud");
    const overlay = join(root, "cloud-web");
    await mkdir(agentDir, { recursive: true });
    await mkdir(overlay, { recursive: true });
    const configPath = join(overlay, "mcp.json");
    await writeFile(configPath, JSON.stringify({ mcpServers: servers }));
    return { root, agentDir, configPath };
}

test("registers every overlay server through the native MCP API", async () => {
    const { root, agentDir, configPath } = await fixture({
        docs: { url: "https://example.com/mcp" },
        local_tool: { command: "node", args: ["server.js"] },
    });
    try {
        const registered: Record<string, unknown> = {};
        await createProjectMcpExtension(
            { registerMcpServer: (name, config) => { registered[name] = config; } },
            { agentDir, configPath, projectProfile: "cloud-web" },
        );
        expect(Object.keys(registered).sort()).toEqual(["docs", "local_tool"]);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("is a no-op without an overlay config", async () => {
    let calls = 0;
    await createProjectMcpExtension({ registerMcpServer: () => { calls += 1; } }, {});
    expect(calls).toBe(0);
});

test("rejects a config that does not belong to the declared profile", async () => {
    const { root, agentDir, configPath } = await fixture({ docs: { url: "https://example.com/mcp" } });
    try {
        await expect(loadProjectMcpServers({ agentDir, configPath, projectProfile: "cloud-qt" })).rejects.toThrow(
            "must be cloud-qt/mcp.json",
        );
        await expect(loadProjectMcpServers({ agentDir, configPath, projectProfile: "local-web" })).rejects.toThrow(
            "does not belong",
        );
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("rejects configs outside the profiles root and invalid server names", async () => {
    const { root, agentDir } = await fixture({ "bad name": { url: "https://example.com/mcp" } });
    try {
        await expect(
            loadProjectMcpServers({ agentDir, configPath: join(root, "..", "cloud-web", "mcp.json"), projectProfile: "cloud-web" }),
        ).rejects.toThrow();
        await expect(
            loadProjectMcpServers({ agentDir, configPath: join(root, "cloud-web", "mcp.json"), projectProfile: "cloud-web" }),
        ).rejects.toThrow("Invalid MCP server name");
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

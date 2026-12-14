import { createHarnessLogger } from "../pi-harness-logging/logger.ts";
import { lstat, readFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

type s_mcp_server = Record<string, unknown>;

type s_extension_api = {
    registerMcpServer(name: string, config: s_mcp_server): void;
};

type s_options = {
    agentDir?: string;
    configPath?: string;
    projectProfile?: string;
};

const SERVER_NAME = /^[A-Za-z0-9_-]+$/u;
const PROFILE_NAME = /^(?:cloud|local)-[a-z0-9]+(?:-[a-z0-9]+)*$/u;

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function samePath(left: string, right: string): boolean {
    const a = resolve(left);
    const b = resolve(right);
    return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

async function assertPlainFile(path: string): Promise<void> {
    let current = resolve(path);
    while (true) {
        try {
            const stat = await lstat(current);
            if (stat.isSymbolicLink()) {
                throw new Error(`Project MCP configuration must not contain a symlink or reparse point: ${current}`);
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        const parent = dirname(current);
        if (parent === current) break;
        current = parent;
    }
    if (!(await lstat(path)).isFile()) throw new Error(`Project MCP configuration must be a regular file: ${path}`);
}

export async function loadProjectMcpServers({
    agentDir,
    configPath,
    projectProfile,
}: Required<s_options>): Promise<Record<string, s_mcp_server>> {
    const baseProfile = basename(resolve(agentDir));
    if (baseProfile !== "cloud" && baseProfile !== "local") {
        throw new Error(`Project MCP requires a base cloud/local Pi AgentDir: ${agentDir}`);
    }
    if (!PROFILE_NAME.test(projectProfile) || !projectProfile.startsWith(`${baseProfile}-`)) {
        throw new Error(`PI_PROJECT_PROFILE '${projectProfile}' does not belong to base profile '${baseProfile}'`);
    }
    const profilesRoot = dirname(resolve(agentDir));
    const resolved = resolve(configPath);
    const rel = relative(profilesRoot, resolved);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
        throw new Error(`Project MCP configuration must stay inside the Pi profiles root: ${resolved}`);
    }
    if (basename(resolved) !== "mcp.json" || !samePath(dirname(resolved), join(profilesRoot, projectProfile))) {
        throw new Error(`Project MCP configuration must be ${projectProfile}/mcp.json: ${resolved}`);
    }
    await assertPlainFile(resolved);

    const parsed: unknown = JSON.parse(await readFile(resolved, "utf8"));
    if (!isPlainObject(parsed) || !isPlainObject(parsed.mcpServers)) {
        throw new Error(`Project MCP configuration '${resolved}' must contain an mcpServers object`);
    }
    const servers: Record<string, s_mcp_server> = {};
    for (const [name, config] of Object.entries(parsed.mcpServers)) {
        if (!SERVER_NAME.test(name)) throw new Error(`Invalid MCP server name '${name}' in ${resolved}`);
        if (!isPlainObject(config)) throw new Error(`MCP server '${name}' in ${resolved} must be an object`);
        servers[name] = config;
    }
    return servers;
}

export default async function createProjectMcpExtension(pi: s_extension_api, options: s_options = {}): Promise<void> {
    const configPath = options.configPath ?? process.env.PI_PROJECT_MCP_CONFIG;
    if (!configPath) return;
    const projectProfile = options.projectProfile ?? process.env.PI_PROJECT_PROFILE;
    const agentDir = options.agentDir ?? process.env.PI_CODING_AGENT_DIR;
    if (!projectProfile || !agentDir) {
        throw new Error("PI_PROJECT_MCP_CONFIG requires PI_PROJECT_PROFILE and PI_CODING_AGENT_DIR");
    }
    const log = createHarnessLogger("project-mcp", { agentDir });
    try {
        const servers = await loadProjectMcpServers({ agentDir, configPath, projectProfile });
        for (const [name, config] of Object.entries(servers)) pi.registerMcpServer(name, config);
        log("info", "legacy.registered", { count: Object.keys(servers).length });
    } catch (error) {
        log("warn", "legacy.registration_failed", { error });
        throw error;
    }
}

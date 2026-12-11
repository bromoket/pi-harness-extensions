// Run in an isolated Bun process: no inherited supervisor/credentials, no model calls or child runs.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const root = process.env.HOME!;
const agentDir = join(root, ".pi/agent");
process.env.PI_CODING_AGENT_DIR = agentDir;
const host = await import(pathToFileURL(join(process.env.PI_TEST_HOST_ROOT!, "dist/index.js")).href);
const required = ["subagent", "contact_supervisor"];
const enabled = process.argv.includes("--policy");
const policy = join(import.meta.dir, "index.ts");
const nativePackage = process.env.PI_TEST_SUBAGENTS_DIR!;
if (enabled && existsSync(policy)) {
    await mkdir(join(agentDir, "extensions/pi-required-tools"), { recursive: true });
    await copyFile(policy, join(agentDir, "extensions/pi-required-tools/index.ts"));
    // Instrumented policy uses the shared logger and its pure canonical-root helper. Copy real
    // module bytes into this isolated host fixture; do not load an additional extension factory.
    for (const relative of ["pi-harness-logging/logger.ts", "pi-quota-guard/state.ts"]) {
        const target = join(agentDir, "extensions", relative);
        await mkdir(dirname(target), { recursive: true });
        await copyFile(join(import.meta.dir, "..", relative), target);
    }
}
await mkdir(join(agentDir, "extensions/subagent"), { recursive: true });
await writeFile(join(agentDir, "extensions/subagent/config.json"), JSON.stringify({
    pinToolDeclarations: false,
    scheduledRuns: { enabled: false }, missions: { enabled: false },
}));
const errors: string[] = [];
const settings = host.SettingsManager.inMemory({ packages: [nativePackage], defaultTools: required.map(name => `+${name}`), compaction: { enabled: false } });
const modelRuntime = await host.ModelRuntime.create({
    authPath: join(agentDir, "auth.json"), modelsPath: null,
    modelsStorePath: join(agentDir, "models-cache.json"), refreshOnCreate: false, allowModelNetwork: false,
});
const model = { id: "fixture", name: "Fixture", provider: "fixture", api: "openai-completions", baseUrl: "http://127.0.0.1:1",
    reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 };
const make = async ({ cwd, sessionManager, sessionStartEvent }: any, extra = {}) => {
    const services = await host.createAgentSessionServices({ cwd, agentDir, settingsManager: settings, modelRuntime,
        resourceLoaderOptions: { noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true },
    });
    assert.deepEqual(services.resourceLoader.getExtensions().errors, [], "native package and policy must load");
    return { ...await host.createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model, ...extra }), services, diagnostics: services.diagnostics };
};
const bind = async (session: any) => session.bindExtensions({ onError: (error: any) => errors.push(String(error.error)) });
const state = (session: any) => required.filter(name => session.getActiveToolNames().includes(name));
const declaration = (name: string) => ({ name, description: name, parameters: { type: "object", properties: {} } });
const sessionsDir = join(root, "sessions");
const cold = host.SessionManager.create(root, sessionsDir);
// Build a tiny historic cold branch using the SDK, never editing an existing transcript.
cold.appendMessage({ role: "system", content: "fixture", toolsAdded: ["read", "subagents_enable", ...required].map(declaration), timestamp: 1 });
const coldLeaf = cold.appendMessage({ role: "system", content: "", toolsRemoved: required.map(name => ({ name })), timestamp: 2 });
cold.appendMessage({ role: "user", content: "fixture", timestamp: 3 });
cold.appendMessage({ role: "assistant", content: [{ type: "text", text: "fixture" }], api: model.api, provider: model.provider, model: model.id,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 4 });
const sessionPath = cold.getSessionFile();
const originalBytes = await readFile(sessionPath, "utf8");
const observations: Record<string, unknown> = {};
const expectTools = (label: string, session: any) => {
    observations[label] = state(session);
    if (enabled) assert.deepEqual(state(session), required, label);
};
const runtime = await host.createAgentSessionRuntime(make, { cwd: root, agentDir,
    sessionManager: host.SessionManager.continueRecent(root, sessionsDir) });
runtime.setRebindSession(bind);
try {
    await bind(runtime.session);
    expectTools("continueRecent (-c)", runtime.session);
    assert((await readFile(sessionPath, "utf8")).startsWith(originalBytes), "binding must not rewrite history");
    assert.equal(runtime.session.getAllTools().filter((tool: any) => tool.name === "subagent").length, 1);
    assert(runtime.session.getActiveToolNames().includes("read"));
    await runtime.newSession();
    expectTools("newSession", runtime.session);
    await runtime.switchSession(sessionPath);
    expectTools("switchSession (/resume)", runtime.session);
    await runtime.session.reload();
    expectTools("reload", runtime.session);
    const tree = await runtime.session.navigateTree(coldLeaf, { summarize: false });
    assert.equal(tree.cancelled, false);
    expectTools("tree cold branch", runtime.session);
    assert((await readFile(sessionPath, "utf8")).startsWith(originalBytes), "lifecycle must not rewrite recorded messages");
    if (enabled) {
        const { VIRTUAL_MODULES } = await import(pathToFileURL(join(process.env.PI_TEST_HOST_ROOT!, "dist/core/extensions/virtual-modules.js")).href);
        const ai = VIRTUAL_MODULES["@earendil-works/pi-ai"];
        let requested = false;
        // In-process provider seam only: exercises the actual next-request projection without HTTP.
        runtime.session.agent.streamFunction = (_model: unknown, context: any) => {
            observations.requestDeclarations = ai.getCurrentTools(context.messages).map((tool: any) => tool.name).filter((name: string) => required.includes(name));
            assert.deepEqual(observations.requestDeclarations, required);
            requested = true;
            const stream = new ai.AssistantMessageEventStream();
            stream.push({ type: "done", reason: "stop", message: { ...cold.getEntries().find((entry: any) => entry.type === "message" && entry.message.role === "assistant").message, timestamp: Date.now() } });
            stream.end();
            return stream;
        };
        modelRuntime.registerProvider("fixture", { api: model.api, baseUrl: model.baseUrl, apiKey: "fixture-not-a-real-key", models: [model] });
        await runtime.session.prompt("fixture request; do not call tools");
        assert(requested, "must observe actual request declarations");
    }
} finally { await runtime.dispose(); }
// Explicit tool exclusions/allowlists are host registration boundaries, not bypassed by the policy.
for (const extra of [{ tools: ["read"] }, { excludeTools: required }, { noTools: "all" }]) {
    const result = await make({ cwd: root, sessionManager: host.SessionManager.inMemory(root) }, extra);
    try { await bind(result.session); assert.deepEqual(state(result.session), []); }
    finally { await result.session.extensionRunner?.emit({ type: "session_shutdown", reason: "exit" }); result.session.dispose(); }
}
assert.deepEqual(errors, [], "extension lifecycle errors");
console.log(JSON.stringify({ enabled, observations, historyUnchanged: true, explicitRestrictionsHonored: true, errors }));

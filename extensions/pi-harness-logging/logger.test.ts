import { afterEach, expect, test } from "bun:test";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHarnessLogger, harnessLogStatus, setHarnessLogSession } from "./logger.ts";
import installLogging from "./index.ts";

const roots: string[] = [];
const root = () => { const path = mkdtempSync(join(tmpdir(), "harness-log-")); roots.push(path); return path; };
afterEach(() => { setHarnessLogSession(undefined); for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true }); });
const files = (dir: string) => existsSync(join(dir, "logs")) ? readdirSync(join(dir, "logs")).filter(name => name.startsWith("harness-")) : [];
const records = (dir: string) => files(dir).filter(name => name.endsWith(".jsonl")).flatMap(name => readFileSync(join(dir, "logs", name), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)));

test("default-on logger emits structured metadata to existing agent root, never console", () => {
    const dir = root(); let session = "session-one";
    const log = createHarnessLogger("quota-reader", { agentDir: dir, env: {}, now: () => 1793680000000, sessionId: () => session });
    log("debug", "fetch.start", { operationId: "read-1", provider: "claude", attempt: 2 });
    session = "session-two"; log("warn", "fetch.throttled", { status: 429, retryAfterSeconds: 300 });
    const rows = records(dir);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ version: 1, at: "2026-11-03T04:26:40.000Z", level: "debug", component: "quota-reader", event: "fetch.start", pid: process.pid, sessionId: "session-one", fields: { operationId: "read-1", provider: "claude", attempt: 2 } });
    expect(rows[1].sessionId).toBe("session-two");
    // POSIX permissions only; Windows reports 0o666 for every writable file.
    if (process.platform !== "win32") expect(statSync(join(dir, "logs", files(dir)[0]!)).mode & 0o777).toBe(0o600);
});

test("debug off drops debug but keeps failures and changes dynamically", () => {
    const dir = root(), env = { PI_HARNESS_DEBUG: "0" };
    const log = createHarnessLogger("test", { agentDir: dir, env });
    log("debug", "hidden"); log("error", "visible", { code: "EACCES" });
    env.PI_HARNESS_DEBUG = "1"; log("debug", "enabled");
    expect(records(dir).map(r => r.event)).toEqual(["visible", "enabled"]);
});

test("redacts nested sensitive keys, bearer/JWT strings, URL secrets and terminal controls", () => {
    const dir = root(), log = createHarnessLogger("test", { agentDir: dir, env: {} });
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzZWNyZXQifQ.signaturesecret"; // gitleaks:allow (synthetic redaction fixture)
    log("warn", "response", { auth: "AUTH-SECRET", nested: { accessToken: "ACCESS-SECRET", password: "PASS-SECRET", headers: { authorization: "HEADER-SECRET" }, arguments: "ARGS-SECRET", prompt: "PROMPT-SECRET", body: "BODY-SECRET", image: "IMAGE-SECRET", cookie: "COOKIE-SECRET", key: "KEY-SECRET" }, error: new Error(`Bearer bearer-secret ${jwt} https://user:pass@example.test/x?token=QUERY-SECRET`), diagnostic: "\x1b[31mred\x1b[0m\nline\x07" });
    const output = JSON.stringify(records(dir));
    for (const secret of ["AUTH-SECRET", "ACCESS-SECRET", "PASS-SECRET", "HEADER-SECRET", "ARGS-SECRET", "PROMPT-SECRET", "BODY-SECRET", "IMAGE-SECRET", "COOKIE-SECRET", "KEY-SECRET", "bearer-secret", jwt, "QUERY-SECRET", "user:pass"]) expect(output).not.toContain(secret);
    expect(output).not.toContain("\\u001b"); expect(output).not.toContain("\\u0007");
    expect(output).toContain("[redacted]");
});

test("free metadata strings redact recognized credentials without serializing user payloads", () => {
    const dir = root(), log = createHarnessLogger("test", { agentDir: dir, env: {} });
    const token = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzZWNyZXQifQ.signaturesecret"; // gitleaks:allow (synthetic redaction fixture)
    log("warn", "failure", { detail: `Bearer SECRET-BEARER ${token} https://user:pass@example.test/private?key=SECRET-QUERY sk-SECRET-TOKEN`, nested: { sessionToken: "SECRET-SESSION" } });
    const raw = JSON.stringify(records(dir));
    expect(raw).not.toContain("SECRET"); expect(raw).not.toContain(token); expect(raw).not.toContain("user:pass");
    expect(raw).toContain("[redacted]");
});

test("cyclic, huge, accessor and untrusted records remain bounded without evaluating getters", () => {
    const dir = root(), log = createHarnessLogger("test", { agentDir: dir, env: {} });
    const cyclic: any = { huge: "x".repeat(100_000), array: Array(10_000).fill("y".repeat(500)) }; cyclic.self = cyclic;
    let calls = 0; Object.defineProperty(cyclic, "unsafe", { enumerable: true, get() { calls++; throw Error("secret"); } });
    cyclic.toJSON = () => { throw Error("must not execute"); };
    expect(() => log("debug", "bounded", cyclic)).not.toThrow();
    expect(calls).toBe(0);
    const text = readFileSync(join(dir, "logs", files(dir)[0]!), "utf8");
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(8192);
    expect(() => JSON.parse(text)).not.toThrow();
});

test("rotation bounds owned files and never removes unrelated or recent other-process logs", () => {
    const dir = root(); mkdirSync(join(dir, "logs"));
    writeFileSync(join(dir, "logs", "other.log"), "keep");
    const old = join(dir, "logs", "harness-20000101-999999-0123456789abcdef.jsonl");
    writeFileSync(old, "old"); utimesSync(old, new Date(0), new Date(0));
    const recent = join(dir, "logs", "harness-20261103-999998-fedcba9876543210.jsonl"); writeFileSync(recent, "recent");
    const log = createHarnessLogger("test", { agentDir: dir, env: {}, maxBytes: 1024 });
    for (let i = 0; i < 60; i++) log("info", "rotate", { index: i, diagnostic: "x".repeat(600) });
    expect(readFileSync(join(dir, "logs", "other.log"), "utf8")).toBe("keep");
    expect(existsSync(recent)).toBe(true);
    expect(existsSync(old)).toBe(false);
    const owned = files(dir).filter(name => !name.includes("999998"));
    expect(owned.length).toBeLessThanOrEqual(4);
    for (const file of owned) expect(statSync(join(dir, "logs", file)).size).toBeLessThanOrEqual(1024);
});

test("projected profile uses canonical state without creating missing agent roots", () => {
    const dir = root(), canonical = root();
    writeFileSync(join(dir, "pi-profile.json"), JSON.stringify({ profile: "general", source: "global", agentDir: canonical }));
    createHarnessLogger("test", { agentDir: dir, env: {} })("info", "canonical");
    expect(files(canonical)).toHaveLength(1); expect(files(dir)).toHaveLength(0);
    const missing = join(root(), "missing", "agent");
    expect(() => createHarnessLogger("test", { agentDir: missing, env: {} })("error", "ignored")).not.toThrow();
    expect(existsSync(missing)).toBe(false);
});

test("filesystem failures, linked log targets and throwing context are fail-open", () => {
    const dir = root(); writeFileSync(join(dir, "logs"), "not-directory");
    expect(() => createHarnessLogger("test", { agentDir: dir, env: {} })("error", "cannot-write")).not.toThrow();
    const linked = root(), outside = root(); symlinkSync(outside, join(linked, "logs"));
    createHarnessLogger("test", { agentDir: linked, env: {} })("error", "linked-dir");
    expect(readdirSync(outside)).toHaveLength(0);
    const hard = root(), status = harnessLogStatus({ agentDir: hard, env: {} });
    mkdirSync(join(hard, "logs")); const original = join(root(), "source"); writeFileSync(original, "untouched"); linkSync(original, status.path);
    createHarnessLogger("test", { agentDir: hard, env: {} })("error", "linked-file");
    expect(readFileSync(original, "utf8")).toBe("untouched");
    expect(() => createHarnessLogger("test", { agentDir: root(), env: {}, sessionId() { throw Error("ctx gone"); } })("info", "context-gone")).not.toThrow();
});

test("native command controls all helpers, logs lifecycle, and never appends model messages", async () => {
    const dir = root(), env: NodeJS.ProcessEnv = {}, hooks = new Map<string, Function>(), commands = new Map<string, any>(), notices: string[] = [];
    const pi: any = { on: (name: string, fn: Function) => hooks.set(name, fn), registerCommand: (name: string, value: any) => commands.set(name, value), sendMessage() { throw Error("must not inject messages"); }, appendEntry() { throw Error("must not append entries"); } };
    const ctx: any = { model: { provider: "agentrouter", id: "gpt-6-astra" }, mode: "tui", sessionManager: { getSessionId: () => "one" }, ui: { notify: (text: string) => notices.push(text) } };
    installLogging(pi, { agentDir: dir, env });
    await hooks.get("session_start")!({ reason: "startup" }, ctx);
    expect(notices).toHaveLength(0);
    const command = commands.get("harness-debug"); expect(command).toBeDefined();
    await command.handler("off", ctx);
    expect(env.PI_HARNESS_DEBUG).toBe("0");
    createHarnessLogger("other", { agentDir: dir, env })("debug", "hidden-after-command");
    await command.handler("status", ctx);
    expect(notices.join("\n")).toContain("info/warn/error"); expect(notices.join("\n")).toContain("/harness-debug on");
    await command.handler("on", ctx); expect(env.PI_HARNESS_DEBUG).toBe("1");
    await hooks.get("session_shutdown")!({ reason: "reload" }, ctx);
    expect(records(dir).map(r => r.event)).toContain("session.start");
    expect(records(dir).map(r => r.event)).not.toContain("hidden-after-command");
    const payload = { payload: { text: "PRIVATE-REQUEST", authorization: "PRIVATE-AUTH" } };
    expect(hooks.get("before_provider_request")!(payload, ctx)).toBeUndefined();
    expect(payload.payload.text).toBe("PRIVATE-REQUEST");
    hooks.get("after_provider_response")!({ status: 429, headers: { "request-id": "safe-id", "retry-after": "300", authorization: "PRIVATE-AUTH", "set-cookie": "PRIVATE-COOKIE" } }, ctx);
    const rows = records(dir);
    expect(rows.at(-1)).toMatchObject({ event: "response.observed", sessionId: "one", fields: { status: 429, requestId: "safe-id", retryAfter: "300" } });
    expect(JSON.stringify(rows)).not.toContain("PRIVATE-");
    createHarnessLogger("other", { agentDir: dir, env })("info", "inherits.session");
    expect(records(dir).at(-1).sessionId).toBe("one");
});

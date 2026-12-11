import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import createProcessSafetyExtension, { detectBroadProcessTermination } from "./index";

describe("Pi process safety", () => {
    // A host Pi session may export PI_CODING_AGENT_DIR at a profile whose stored switch disables
    // the guard, and PI_PROCESS_SAFETY may be set for a launch. Detection cases assert default
    // behaviour, so they must not inherit that ambient state; the off-switch case sets its own.
    const ambient = { agentDir: process.env.PI_CODING_AGENT_DIR, flag: process.env.PI_PROCESS_SAFETY };
    beforeEach(() => {
        delete process.env.PI_CODING_AGENT_DIR;
        delete process.env.PI_PROCESS_SAFETY;
    });
    afterAll(() => {
        if (ambient.agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = ambient.agentDir;
        if (ambient.flag === undefined) delete process.env.PI_PROCESS_SAFETY; else process.env.PI_PROCESS_SAFETY = ambient.flag;
    });

    test("blocks image/name-based process termination that can kill sibling Pi sessions", () => {
        for (const command of [
            "taskkill /F /IM node.exe",
            "taskkill //F //IM node.exe >/dev/null 2>&1",
            "cmd.exe /c taskkill /im bun.exe /f",
            "pkill -f vite",
            "killall node",
            "Stop-Process -Name node -Force",
            "Get-Process node | Stop-Process -Force",
            "spps -Name node -Force",
            "wmic process where name='node.exe' delete",
            "wmic process where name='node.exe' call terminate",
            "Get-CimInstance Win32_Process | Where-Object Name -eq node.exe | Invoke-CimMethod -MethodName Terminate",
            "Get-WmiObject Win32_Process | ForEach-Object { $_.Terminate() }",
            "Get-Process node | ForEach-Object { $_.Kill() }",
            "Get-CimInstance Win32_Process | Remove-CimInstance",
            "kill $(pgrep -f vite)",
            "pgrep -f node | xargs kill",
            "ps aux | grep node | awk '{print $2}' | xargs kill -9",
            "tskill node",
        ]) {
            expect(detectBroadProcessTermination(command)).toBeString();
        }
    });

    test("allows targeted owned-process cleanup", () => {
        for (const command of [
            "taskkill /PID 12345 /T /F",
            "Stop-Process -Id 12345 -Force",
            "kill -TERM 12345",
            "kill -- 12345",
            "kill 12345",
            "kill -s TERM 12345",
            "/bin/kill -TERM 12345",
            "kill -TERM 12345 >0",
            "kill -TERM 12345 > 0",
            "kill -TERM 12345 2>&1",
            "kill -TERM 12345 >/dev/null 2>&1",
            "if true; then kill -TERM 12345; fi",
            "kill -TERM ''12345",
            "kill -TERM 12345>/dev/null",
            "X=1 kill -TERM 12345",
            "X=1 Y=2 kill -TERM 12345",
            "X=1 >/dev/null kill -TERM 12345",
            "git status --short",
            "bun run test:e2e",
        ]) {
            expect(detectBroadProcessTermination(command)).toBeUndefined();
        }
    });

    test("blocks POSIX kill target 0 and negative process-group targets", () => {
        for (const command of [
            "kill -TERM 0",
            "kill -TERM -- -1",
            "kill -- -123",
            "kill 0",
            "kill -9 0",
            "kill -9 -1",
            "kill -- -1",
            "kill -s TERM 0",
            "kill -n 9 0",
            "/bin/kill -TERM 0",
            "echo starting && kill -TERM 0",
            " kill -TERM 0",
            "kill -TERM 2>&1 0",
            "kill -TERM ''0",
            "kill -TERM \"\"0",
            "kill -TERM '0'",
            "kill -TERM \"0\"",
            "if true; then kill -TERM 0; fi",
            "kill -TERM -- ''-1",
            "kill -TERM -- -1>/dev/null",
            "kill -TERM -- -12345>/dev/null",
            "X=1 kill -TERM 0",
            "X=1 kill -TERM -- -1",
            "X=1 Y=2 kill -TERM 0",
            "X=1 >/dev/null Y=2 kill -TERM 0",
        ]) {
            expect(detectBroadProcessTermination(command)).toBeString();
        }
    });

    test("blocks dangerous bash and powershell calls before execution", () => {
        let handler: ((event: { toolName: string; input: unknown }) => unknown) | undefined;
        createProcessSafetyExtension({
            on(event: string, candidate: (event: any) => unknown) {
                if (event === "tool_call") handler = candidate;
            },
        });
        expect(handler).toBeFunction();
        expect(handler?.({
            toolName: "bash",
            input: { command: "taskkill //F //IM node.exe" },
        })).toEqual({
            block: true,
            reason: expect.stringContaining("kill -0"),
        });
        expect(handler?.({
            toolName: "powershell",
            input: { command: "Stop-Process -Id 12345" },
        })).toBeUndefined();
        expect(handler?.({
            toolName: "bash",
            input: { command: "kill -TERM 12345" },
        })).toBeUndefined();
        expect(handler?.({
            toolName: "bash",
            input: { command: "kill -- 12345" },
        })).toBeUndefined();
        expect(handler?.({
            toolName: "bash",
            input: { command: "kill -TERM 12345 >0" },
        })).toBeUndefined();
        expect(handler?.({
            toolName: "bash",
            input: { command: "kill -TERM 12345 > 0" },
        })).toBeUndefined();
        expect(handler?.({
            toolName: "bash",
            input: { command: "if true; then kill -TERM 12345; fi" },
        })).toBeUndefined();
        expect(handler?.({
            toolName: "bash",
            input: { command: "kill -TERM 12345>/dev/null" },
        })).toBeUndefined();
        expect(handler?.({
            toolName: "bash",
            input: { command: "X=1 kill -TERM 12345" },
        })).toBeUndefined();
        expect(handler?.({ toolName: "read", input: { path: "README.md" } })).toBeUndefined();

        for (const command of [
            "kill -TERM 0",
            "kill -TERM -- -1",
            "kill -- -123",
            " kill -TERM 0",
            "kill -TERM 2>&1 0",
            "kill -TERM ''0",
            "if true; then kill -TERM 0; fi",
            "kill -TERM -- -1>/dev/null",
            "kill -TERM -- -12345>/dev/null",
            "X=1 kill -TERM 0",
            "X=1 kill -TERM -- -1",
            "X=1 Y=2 kill -TERM 0",
            "X=1 >/dev/null Y=2 kill -TERM 0",
        ]) {
            expect(handler?.({
                toolName: "bash",
                input: { command },
            })).toEqual({
                block: true,
                reason: expect.stringContaining("kill -0"),
            });
        }
    });

    test("only a command position counts, never a mention in an argument", () => {
        // Every one of these was blocked before detection became name-driven, because the
        // pattern was matched against the raw command text. Searching for any of these words,
        // or writing them into a file as data, is ordinary work and must not be refused.
        for (const command of [
            `rg -n 'Kill|Stop-Process|taskkill|pkill|killall' extensions/`,
            "rg -n 'ArgumentList|FixedTimeEquals' scripts/windows/",
            "rg 'remove-ciminstance' docs/",
            "rg '\\.Kill\\(' .",
            "grep -r 'taskkill' docs/",
            "cat docs/notes.md | grep 'pkill'",
            "printf '%s\\n' '.Kill($true)' > /tmp/patch.mjs",
            "sed -n '/taskkill/p' scripts/windows/notes.md",
            "git log --grep='killall'",
            "git grep -n 'Stop-Process'",
            "echo 'pkill -f vite' >> /tmp/notes.txt",
        ]) {
            expect(detectBroadProcessTermination(command)).toBeUndefined();
        }
    });

    test("unwraps a shell wrapper so a hidden command is still caught", () => {
        // The inner command is what runs, so it must not be able to hide behind `cmd /c`
        // or a PowerShell -Command payload.
        for (const command of [
            "cmd.exe /c taskkill /im bun.exe /f",
            "cmd /c pkill -f vite",
            'sh -c "killall node"',
            "bash -c 'spps -Name node -Force'",
            'pwsh -NoProfile -Command "Stop-Process -Name node -Force"',
        ]) {
            expect(detectBroadProcessTermination(command)).toBeString();
        }
        // A wrapped command that names an owned PID is still allowed.
        expect(detectBroadProcessTermination('cmd.exe /c taskkill /PID 12345 /F')).toBeUndefined();
        expect(detectBroadProcessTermination('pwsh -Command "Stop-Process -Id 12345"')).toBeUndefined();
    });

    test("refuses a kill whose target was selected at runtime", () => {
        for (const command of [
            "pgrep -f node | xargs kill",
            "xargs kill -9",
        ]) {
            expect(detectBroadProcessTermination(command)).toBeString();
        }
        // A literal owned PID stays allowed even beside a process listing.
        expect(detectBroadProcessTermination("ps aux; kill -TERM 12345")).toBeUndefined();
    });

    test("never blocks a signal-0 liveness probe", () => {
        // Signal 0 only performs error checking: it reports whether the process exists and
        // whether it may be signalled. It cannot terminate anything, so polling an owned PID
        // with `kill -0` must never be refused. Blocking this made the documented "track the
        // processes you spawn" workflow impossible to poll.
        for (const command of [
            'kill -0 "$pid"',
            "kill -0 ${pid}",
            'kill -s 0 "$pid"',
            "kill -n 0 $pid",
            "kill -0 12345",
            'if kill -0 "$pid" 2>/dev/null; then echo up; fi',
            'kill -0 "$OWNED_PID" || exit 1',
            "kill -0 -- -1",
        ]) {
            expect(detectBroadProcessTermination(command)).toBeUndefined();
        }
        // A signal-0 probe does not license a real signal against the same target.
        expect(detectBroadProcessTermination("kill -9 -1")).toBeString();
        expect(detectBroadProcessTermination('kill -TERM $(pgrep -f node)')).toBeString();
    });

    test("allows an owned PID held in a variable while no selector is present", () => {
        // Breadth comes from selecting a process by name or image, not from whether the
        // identifier is a literal. The PowerShell and taskkill paths already accept a
        // resolved identifier (`taskkill /PID $PID`, `Stop-Process -Id $pid`), and the block
        // message tells the caller to resolve the owned PID; POSIX must agree.
        for (const command of [
            'kill -TERM "$pid"',
            "kill ${pid}",
            'kill -- "$pid"',
            'kill -9 "$pid" 2>/dev/null',
        ]) {
            expect(detectBroadProcessTermination(command)).toBeUndefined();
        }
        // A target that came from process selection is still refused.
        for (const command of [
            'pid=$(pgrep -f node); kill -TERM "$pid"',
            'kill $(pgrep -f vite)',
            'PID=$(ps -eo pid,comm | grep llama); kill -9 "$PID"',
            'kill "$(pidof node)"',
            'P=$(pidof node); kill "$P"',
        ]) {
            expect(detectBroadProcessTermination(command)).toBeString();
        }
    });

    test("allows a targeted kill whose PID was resolved into a variable", () => {
        // Breadth comes from selecting a process by name or image, not from whether the
        // identifier happens to be a literal. Requiring a literal integer refused a real
        // targeted restart whose PID had just been looked up, which is exactly what the
        // block message tells the caller to do.
        const resolvedThenRestarted = `cd /c/Users/thinkpad-win11/hardware_scouting/v2/gpu-market-research && P=$(powershell -NoProfile -Command "(Get-CimInstance Win32_Process -Filter \\"Name='node.exe'\\" | Where-Object { $_.CommandLine -like '*ingest-server.mjs*' }).ProcessId" 2>/dev/null | tr -d '\\r'); echo "killing $P"; taskkill //PID $P //F >/dev/null 2>&1; sleep 1`;
        expect(detectBroadProcessTermination(resolvedThenRestarted)).toBeUndefined();

        for (const command of [
            "taskkill /PID $PID /F",
            'taskkill //PID "$pid" //T //F',
            "Stop-Process -Id $pid -Force",
            "Stop-Process -Id (Get-Process node).Id -Force",
        ]) {
            expect(detectBroadProcessTermination(command)).toBeUndefined();
        }

        // Selecting by name or image is still refused, with or without an identifier.
        for (const command of [
            "taskkill /IM node.exe /F",
            "taskkill /F /PID $PID /IM node.exe",
            "Stop-Process -Name node -Force",
            "Stop-Process -Id 12345 -Name node",
            "taskkill /F",
            "Stop-Process -Force",
        ]) {
            expect(detectBroadProcessTermination(command)).toBeString();
        }
    });

    test("only a selection that can reach this session is refused", () => {
        const handlers: Array<(event: unknown) => unknown> = [];
        createProcessSafetyExtension({ on: (_n: string, handler: (event: unknown) => unknown) => handlers.push(handler) } as never);
        const call = (command: string, id = "call-1") => handlers[0]({ toolName: "bash", toolCallId: id, input: { command } });
        expect(call("killall node")).toMatchObject({ block: true });
        expect(call("killall node")).not.toHaveProperty("terminate");
        expect(call("taskkill /F /IM node.exe")).toMatchObject({ block: true });
        expect(call("taskkill /F /IM notepad.exe")).toBeUndefined();
        expect(call("pkill -f vite")).toBeUndefined();
        expect(call("killall nginx")).toBeUndefined();
        expect(call(`kill -TERM ${process.pid}`)).toMatchObject({ block: true });
        expect(call("kill -TERM 0")).toMatchObject({ block: true });
        expect(call("kill -TERM 4194303")).toBeUndefined();
        expect(call("pgrep node | xargs kill")).toMatchObject({ block: true });
        expect(call("pgrep myapp | xargs kill")).toBeUndefined();
    });

    test("protects literal self PIDs and process groups inside shell wrappers", () => {
        const handlers = new Map<string, (event: unknown) => unknown>();
        createProcessSafetyExtension({ on: (name: string, handler: (event: unknown) => unknown) => handlers.set(name, handler) } as never);
        const call = (command: string) => handlers.get("tool_call")?.({ toolName: "bash", input: { command } });
        expect(call(`sh -c 'kill -TERM ${process.pid}'`)).toMatchObject({ block: true });
        expect(call(`bash -c 'kill -TERM 0'`)).toMatchObject({ block: true });
        expect(detectBroadProcessTermination("sh -c 'kill -TERM 0'")).toBeString();
    });

    test("signal-zero probes of protected PIDs are not termination", () => {
        const handlers = new Map<string, (event: unknown) => unknown>();
        createProcessSafetyExtension({ on: (name: string, handler: (event: unknown) => unknown) => handlers.set(name, handler) } as never);
        const call = (command: string) => handlers.get("tool_call")?.({ toolName: "bash", input: { command } });
        for (const flag of ["-0", "-s 0", "-n 0", "-s0", "-n=0"]) {
            expect(call(`kill ${flag} ${process.pid}`)).toBeUndefined();
            expect(call(`sh -c 'kill ${flag} ${process.pid}'`)).toBeUndefined();
        }
    });

    test("an allowed broad pattern still teaches the model why it was risky", () => {
        const handlers = new Map<string, (event: unknown) => unknown>();
        createProcessSafetyExtension({ on: (name: string, handler: (event: unknown) => unknown) => handlers.set(name, handler) } as never);
        const call = handlers.get("tool_call");
        const result = handlers.get("tool_result");
        expect(call?.({ toolName: "bash", toolCallId: "c9", input: { command: "pkill -f vite" } })).toBeUndefined();
        const annotated = result?.({ toolCallId: "c9", content: [{ type: "text", text: "ok" }] }) as { content: Array<{ text: string }> };
        expect(annotated.content).toHaveLength(2);
        expect(annotated.content[1].text).toContain("pi-process-safety");
        // The note is delivered once; later results for other calls are untouched.
        expect(result?.({ toolCallId: "c9", content: [{ type: "text", text: "ok" }] })).toBeUndefined();
    });

    test("can be switched off per profile or per environment", async () => {
        const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
        const { join } = await import("node:path");
        const { tmpdir } = await import("node:os");
        const dir = mkdtempSync(join(tmpdir(), "pi-safety-"));
        const handlers: Array<(event: unknown) => unknown> = [];
        createProcessSafetyExtension({ on: (_name: string, handler: (event: unknown) => unknown) => handlers.push(handler) } as never);
        const call = { toolName: "bash", input: { command: "killall node" } };
        const previous = { agentDir: process.env.PI_CODING_AGENT_DIR, flag: process.env.PI_PROCESS_SAFETY };
        try {
            process.env.PI_CODING_AGENT_DIR = dir;
            delete process.env.PI_PROCESS_SAFETY;
            expect(handlers[0](call)).toMatchObject({ block: true });
            writeFileSync(join(dir, "process-safety.json"), JSON.stringify({ enabled: false }));
            expect(handlers[0](call)).toBeUndefined();
            rmSync(join(dir, "process-safety.json"));
            process.env.PI_PROCESS_SAFETY = "off";
            expect(handlers[0](call)).toBeUndefined();
        } finally {
            if (previous.agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous.agentDir;
            if (previous.flag === undefined) delete process.env.PI_PROCESS_SAFETY; else process.env.PI_PROCESS_SAFETY = previous.flag;
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

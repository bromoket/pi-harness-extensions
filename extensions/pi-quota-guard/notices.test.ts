import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import create from "./index.ts";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function harness() {
    const root = mkdtempSync(join(tmpdir(), "pi-notice-cards-")); roots.push(root);
    const renderers = new Map<string, any>(), commands = new Map<string, any>(), entries: any[] = [], notifications: string[] = [];
    const pi = { on() {}, registerCommand: (id: string, command: any) => commands.set(id, command),
        registerEntryRenderer: (id: string, renderer: any) => renderers.set(id, renderer),
        appendEntry: (type: string, data: any) => entries.push({ type, data }),
        sendMessage() { throw Error("notice must not enter model context"); }, sendUserMessage() { throw Error("notice must not start work"); } };
    create(pi, { agentDir: root, env: {}, now: () => 1_000_000, setTimer: () => ({}), clearTimer() {} });
    return { root, pi, renderers, commands, entries, notifications, ctx: { hasUI: true, cwd: root, model: { provider: "openai-codex", id: "gpt-6.1-sol" },
        sessionManager: { getSessionId: () => "one", getBranch: () => [] }, ui: { setStatus() {}, notify: (text: string) => notifications.push(text) } } };
}
test("authored schedule notices are durable TUI-only entries, not model messages or duplicate warnings", async () => {
    const h = harness();
    expect(typeof h.renderers.get("pi-harness-notice")).toBe("function");
    await h.commands.get("schedule").handler("remind 1m test", h.ctx);
    expect(h.notifications).toEqual([]);
    const entry = h.entries.find(entry => entry.type === "pi-harness-notice");
    expect(entry.data.body).toContain("Scheduled reminder");
    expect(entry.data.level).toBe("info");
});
test("noninteractive or failed entry persistence keeps the native notification fallback", async () => {
    for (const mode of ["noninteractive", "disk-failure"]) {
        const h = harness();
        if (mode === "noninteractive") h.ctx.hasUI = false;
        else h.pi.appendEntry = () => { throw Error("disk full"); };
        await h.commands.get("schedule").handler("remind 1m fallback", h.ctx);
        expect(h.entries.filter(entry => entry.type === "pi-harness-notice")).toEqual([]);
        expect(h.notifications).toHaveLength(1);
        expect(h.notifications[0]).toContain("Scheduled reminder");
    }
});
test("notice cards wrap completely at real width and sanitize terminal controls without hiding text", () => {
    const h = harness(), renderer = h.renderers.get("pi-harness-notice");
    expect(typeof renderer).toBe("function");
    const component = renderer({ data: { level: "warning", title: "Quota warning", body: 'Original diagnostic: {"detail":"Bad Request"}\nThis is a longer readable line.\x1b]52;c;ZXZpbA==\x07', actions: ["/quota refresh"] } }, {}, { fg: (_role: string, text: string) => text });
    for (const width of [1, 2, 8, 28, 80, 140]) {
        const lines = component.render(width);
        expect(lines.length).toBeGreaterThan(0);
        expect(lines.every((line: string) => visibleWidth(line) <= width)).toBe(true);
        expect(lines.join("\n")).not.toContain("\x1b]52");
        if (width >= 80) {
            expect(lines.join("\n")).toContain('Original diagnostic: {"detail":"Bad Request"}');
            expect(lines.join("\n")).toContain("/quota refresh");
        }
    }
});

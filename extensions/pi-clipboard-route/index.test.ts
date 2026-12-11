import { afterEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { matchesKey, TuiAltScreen } from "@earendil-works/pi-tui";
const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));
async function router() { return import("./index.ts"); }
test("Ctrl+V text and bracketed paste pass silently without registering a second image owner", async () => {
    const { default: create } = await router(); const handlers: any = {}, listeners: Function[] = [];
    const pi = { on: (key: string, fn: Function) => handlers[key] = fn };
    create(pi as any, { hasImage: () => false });
    await handlers.session_start({}, { ui: { onTerminalInput: (fn: Function) => { listeners.push(fn); return () => listeners.pop(); } } });
    expect(listeners[0]!("\x16")).toBeUndefined();
    expect(listeners[0]!("\x1b[200~text\x1b[201~")).toBeUndefined();
    await handlers.session_shutdown(); expect(listeners).toHaveLength(0);
});
test("image-only Ctrl+V and Windows Alt+V route to native image-tools shortcut", async () => {
    const { imagePasteRoute } = await router();
    for (const key of ["\x16", "\x1b[118;5u", "\x1bv"]) {
        const result = imagePasteRoute(key, () => true);
        expect(matchesKey(result!.data!, "ctrl+alt+v")).toBe(true);
    }
    expect(imagePasteRoute("a", () => { throw new Error("must not probe"); })).toBeUndefined();
});
test("Kitty key releases never become a second image-paste press or probe the clipboard", async () => {
    const { imagePasteRoute } = await router();
    let probes = 0;
    const hasImage = () => { probes += 1; return true; };
    for (const key of ["\x1b[118;5:3u", "\x1b[118;3:3u", "\x1b[86;5:3u"]) {
        expect(imagePasteRoute(key, hasImage)).toBeUndefined();
    }
    expect(probes).toBe(0);
    expect(imagePasteRoute("\x1b[118;5:1u", hasImage)?.data).toBe("\x1b[118;7u");
    expect(probes).toBe(1);
});
test("native TUI filters release after routing: one Kitty press/release invokes paste once", async () => {
    const { imagePasteRoute } = await router();
    const tui = new TuiAltScreen({ columns: 120, rows: 44, write() {} } as any) as any;
    tui.requestImmediateRender = () => {};
    const received: string[] = [];
    tui.setFocus({ render: () => [], invalidate() {}, handleInput: (data: string) => received.push(data) });
    tui.addInputListener((data: string) => imagePasteRoute(data, () => true));
    tui.handleTerminalInput("\x1b[118;5:1u");
    tui.handleTerminalInput("\x1b[118;5:3u");
    expect(received.filter(data => matchesKey(data, "ctrl+alt+v"))).toHaveLength(1);
});
// Host packages linked by link-host: extensions/node_modules in pi-harness-config, the root one in the public export.
const hostModules = [join(import.meta.dir, "../node_modules"), join(import.meta.dir, "../../node_modules")]
    .find(path => existsSync(join(path, "@earendil-works/pi-tui"))) ?? join(import.meta.dir, "../node_modules");
const imageTools = join(process.env.HOME ?? "", ".pi/agent/npm/node_modules/pi-image-tools");
test.skipIf(!existsSync(join(imageTools, "src/keybindings.ts")))("transformed shortcut invokes installed pi-image-tools actual queued image attach/input functions", async () => {
    const { imagePasteRoute } = await router();
    const root = mkdtempSync(join(tmpdir(), "image-native-B-")); roots.push(root);
    const source = join(process.env.HOME!, ".pi/agent/npm/node_modules/pi-image-tools");
    cpSync(source, join(root, "package"), { recursive: true });
    symlinkSync(hostModules, join(root, "package/node_modules"));
    const imageTools = (await import(pathToFileURL(join(root, "package/src/index.ts")).href)).default;
    const commands: any = {}, shortcuts: any = {}, events: any = {};
    const notices: string[] = []; let draft = "";
    const ctx: any = { hasUI: true, ui: { pasteToEditor: (s: string) => draft += s, notify: (s: string) => notices.push(s) } };
    imageTools({ registerShortcut: (key: string, value: any) => shortcuts[key] = value,
        registerCommand: (key: string, value: any) => commands[key] = value, on: (key: string, value: any) => events[key] = value });
    expect(shortcuts["ctrl+alt+v"]).toBeDefined();
    // A real Wayland image is exercised separately in clipboard-surface.test.ts; here assert the native shortcut resolution, not a copied attach implementation.
    const routed = imagePasteRoute("\x16", () => true)!;
    expect(Object.keys(shortcuts).find(key => matchesKey(routed.data!, key as any))).toBe("ctrl+alt+v");
    expect(typeof events.input).toBe("function");
    expect(commands["paste-image"].getArgumentCompletions("")[0].description).toContain("clipboard");
    expect(await events.input({ source: "interactive", text: "ordinary text" }, ctx)).toEqual({ action: "continue" });
    expect(notices).toEqual([]); expect(draft).toBe("");
});

/// <reference types="bun" />
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { matchesKey } from "@earendil-works/pi-tui";
import { clipboardHasImage, imagePasteRoute } from "./index.ts";
// Opt in only under the supervisor's exclusive clipboard test lease.
const surface = process.env.PI_CLIPBOARD_SURFACE_TEST === "1" ? test : test.skip;
surface("Wayland text pass-through and native image-tools payload attachment; exact text-byte restoration", async () => {
    const original = execFileSync("wl-paste", ["--no-newline", "--type", "text/plain;charset=utf-8"], { timeout: 2000 });
    const root = mkdtempSync(join(tmpdir(), "clipboard-surface-B-"));
    const oldCache = process.env.PI_IMAGE_TOOLS_RECENT_CACHE_DIR;
    process.env.PI_IMAGE_TOOLS_RECENT_CACHE_DIR = join(root, "recent-cache");
    try {
        cpSync(join(process.env.HOME!, ".pi/agent/npm/node_modules/pi-image-tools"), join(root, "package"), { recursive: true });
        symlinkSync(join(import.meta.dir, "../node_modules"), join(root, "package/node_modules"));
        const native = (await import(pathToFileURL(join(root, "package/src/index.ts")).href)).default;
        const shortcuts: any = {}, handlers: any = {}, notices: string[] = [];
        let draft = "";
        const ctx: any = { hasUI: true, ui: { pasteToEditor: (s: string) => draft += s, notify: (s: string) => notices.push(s) } };
        native({ on: (key: string, fn: Function) => handlers[key] = fn,
            registerCommand() {}, registerShortcut: (key: string, config: any) => shortcuts[key] = config });
        execFileSync("wl-copy", ["--type", "text/plain;charset=utf-8"], { input: Buffer.from("plain text\nwith final newline\n"), timeout: 2000, stdio: ["pipe", "ignore", "ignore"] });
        expect(clipboardHasImage()).toBe(false);
        expect(imagePasteRoute("\x16")).toBeUndefined();
        expect(await handlers.input({ source: "interactive", text: "plain text" }, ctx)).toEqual({ action: "continue" });
        expect(notices).toEqual([]);
        const image = readFileSync("/tmp/pi-clipboard-bc3cba29-b5a0-4361-bb86-f20d008a8b43.png");
        execFileSync("wl-copy", ["--type", "image/png"], { input: image, timeout: 2000, stdio: ["pipe", "ignore", "ignore"] });
        expect(clipboardHasImage()).toBe(true);
        const routed = imagePasteRoute("\x16")!;
        const key = Object.keys(shortcuts).find(key => matchesKey(routed.data, key as any))!;
        await shortcuts[key].handler(ctx);
        const result = await handlers.input({ source: "interactive", text: `${draft}describe it` }, ctx);
        expect(result.action).toBe("transform");
        expect(result.text).toBe("describe it");
        expect(result.images[0].mimeType).toBe("image/png");
        expect(Buffer.from(result.images[0].data, "base64")).toEqual(image);
        expect(notices.join("\n")).not.toContain("No image found");
        console.log(`NATIVE ATTACH VERIFIED: ${result.images.length} image/png payload, ${image.length} bytes; draft path absent`);
    } finally {
        execFileSync("wl-copy", ["--type", "text/plain;charset=utf-8"], { input: original, timeout: 2000, stdio: ["pipe", "ignore", "ignore"] });
        expect(execFileSync("wl-paste", ["--no-newline", "--type", "text/plain;charset=utf-8"], { timeout: 2000 })).toEqual(original);
        console.log(`CLIPBOARD RESTORED: ${original.length} exact original UTF-8 bytes (private GLFW target ownership replaced)`);
        if (oldCache === undefined) delete process.env.PI_IMAGE_TOOLS_RECENT_CACHE_DIR;
        else process.env.PI_IMAGE_TOOLS_RECENT_CACHE_DIR = oldCache;
        rmSync(root, { recursive: true, force: true });
    }
}, 15000);

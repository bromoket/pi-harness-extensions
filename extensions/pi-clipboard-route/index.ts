/** Input routing only: pi-image-tools remains the sole owner of image queues, commands and previews. */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createHarnessLogger } from "../pi-harness-logging/logger.ts";
import { isKeyRelease, matchesKey } from "@earendil-works/pi-tui";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";

// Kitty CSI-u: U+0076 (v), ctrl(4)+alt(2)+1. Pi's real parser accepts this even on legacy terminals.
export const NATIVE_IMAGE_SHORTCUT = "\x1b[118;7u";
export function clipboardHasImage(): boolean {
    try {
        if (process.platform === "linux") {
            const wayland = Boolean(process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE === "wayland");
            const result = spawnSync(wayland ? "wl-paste" : "xclip", wayland ? ["--list-types"] : ["-selection", "clipboard", "-t", "TARGETS", "-o"], { encoding: "utf8", timeout: 250, maxBuffer: 16_384 });
            return result.status === 0 && result.stdout.split(/\s+/).some(mime => /^image\/(?:png|jpeg|webp|gif|bmp|x-bmp|tiff)$/i.test(mime));
        }
        // Native pi-image-tools dependency: reads formats only, never transfers bytes or redeems anything.
        const root = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi/agent");
        // The git install (current) first, then the npm install an older setup used.
        const imageTools = [join(root, "git/github.com/bromoket/pi-image-tools"), join(root, "npm/node_modules/pi-image-tools")]
            .find(dir => existsSync(join(dir, "index.ts"))) ?? join(root, "npm/node_modules/pi-image-tools");
        const require = createRequire(join(imageTools, "index.ts"));
        return require("@mariozechner/clipboard").hasImage() === true;
    } catch { return false; }
}
export function imagePasteRoute(data: string, hasImage = clipboardHasImage): { data: string } | undefined {
    // Terminal listeners run BEFORE Pi's release filter. Rewriting a Kitty release into our
    // press-only shortcut bypasses that filter and attaches the same clipboard image twice.
    if (isKeyRelease(data) || (!matchesKey(data, "ctrl+v") && !matchesKey(data, "alt+v"))) return;
    return hasImage() ? { data: NATIVE_IMAGE_SHORTCUT } : undefined;
}
export default function clipboardRoute(pi: Pick<ExtensionAPI, "on">, options: { hasImage?: () => boolean } = {}): void {
    let unsubscribe: (() => void) | undefined;
    let routedImages = 0;
    let sessionId: string | undefined;
    const log = createHarnessLogger("clipboard-route", { sessionId: () => sessionId });
    pi.on("session_start", (_event, ctx) => {
        unsubscribe?.();
        sessionId = ctx.sessionManager?.getSessionId?.();
        routedImages = 0;
        // Count only successful routing; no log IO, raw input or additional probe on the hot path.
        unsubscribe = ctx.ui.onTerminalInput?.(data => {
            const route = imagePasteRoute(data, options.hasImage);
            if (route) routedImages += 1;
            return route;
        });
        log("debug", "route.installed", { available: Boolean(unsubscribe) });
    });
    pi.on("session_shutdown", () => {
        unsubscribe?.(); unsubscribe = undefined;
        log("info", "routes.summary", { routedImages });
    });
}

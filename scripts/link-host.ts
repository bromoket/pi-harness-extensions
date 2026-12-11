/**
 * Point type-checking and tests at the Pi that is actually installed, whatever its version.
 *
 * Pi is never pinned here: extensions run inside whatever Pi the user has, so checks follow the installed
 * host rather than a stale copy in a lockfile. This links every installed `@earendil-works/*` package into
 * `node_modules`, replacing earlier links or copies of those packages only.
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function installedHostScope(environment: NodeJS.ProcessEnv = process.env): string {
    const root = environment.PI_RUNTIME_NODE_MODULES ?? join(environment.BUN_INSTALL ?? join(homedir(), ".bun"), "install/global/node_modules");
    return join(root, "@earendil-works");
}

export function linkInstalledHost(repoRoot: string, scope = installedHostScope()): string[] {
    if (!existsSync(join(scope, "pi-coding-agent/package.json"))) throw new Error(`Pi is not installed at ${scope}; install it or set PI_RUNTIME_NODE_MODULES`);
    const linked: string[] = [];
    for (const modules of [join(repoRoot, "node_modules")]) {
        const target = join(modules, "@earendil-works");
        mkdirSync(target, { recursive: true });
            for (const name of readdirSync(scope)) {
            const link = join(target, name);
            if (existsSync(link) || isLink(link)) rmSync(link, { recursive: true, force: true });
            // Junctions need no elevation or Developer Mode on Windows; plain dir links do.
            symlinkSync(join(scope, name), link, process.platform === "win32" ? "junction" : "dir");
            linked.push(link);
        }
    }
    return linked;
}

function isLink(path: string): boolean {
    try { return lstatSync(path).isSymbolicLink(); } catch { return false; }
}

if (import.meta.main) {
    const repoRoot = resolve(import.meta.dir, "..");
    console.log(`linked ${linkInstalledHost(repoRoot).length} installed Pi packages from ${installedHostScope()}`);
}

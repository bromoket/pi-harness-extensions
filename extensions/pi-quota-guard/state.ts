import { lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

/** Profile instances project resources; their declared installation owns durable quota state. */
export function quotaStateRoot(agentDir: string): string {
    const root = resolve(agentDir);
    try {
        const metadata = join(root, "pi-profile.json"), stat = lstatSync(metadata);
        if (stat.isFile() && !stat.isSymbolicLink() && stat.size <= 1_048_576) {
            const profile = JSON.parse(readFileSync(metadata, "utf8"));
            if (profile && typeof profile === "object" && typeof profile.profile === "string"
                && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,100}$/.test(profile.profile)
                && ["global", "project", "builtin"].includes(profile.source)
                && typeof profile.agentDir === "string" && isAbsolute(profile.agentDir)
                && !/[\x00-\x1f\x7f]/.test(profile.agentDir) && statSync(profile.agentDir).isDirectory()) {
                return realpathSync(profile.agentDir);
            }
        }
    } catch { /* Direct Pi or invalid metadata: do not trust a declared alternate root. */ }
    try { return realpathSync(root); } catch { return root; }
}

/** Resolve existing (including dangling) state aliases before atomic rename and lock acquisition. */
export function quotaStatePath(agentDir: string, name: string): string {
    let path = join(quotaStateRoot(agentDir), name);
    const seen = new Set<string>();
    for (let depth = 0; depth < 16; depth++) {
        if (seen.has(path)) throw new Error("Cyclic quota state projection");
        seen.add(path);
        try {
            if (!lstatSync(path).isSymbolicLink()) return path;
            path = resolve(dirname(path), readlinkSync(path));
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return path;
            throw error;
        }
    }
    throw new Error("Quota state projection exceeds alias depth limit");
}

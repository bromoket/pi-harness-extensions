import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stablePath, stabilizePromptPaths } from "./index.ts";

/** A real agent dir plus two launch dirs that symlink into it, like pi-profile-switch instances. */
function layout() {
    // Canonical root: macOS temp dirs live under /var, a symlink to /private/var.
    const root = realpathSync(mkdtempSync(join(tmpdir(), "prompt-stability-")));
    const real = join(root, "agent");
    mkdirSync(join(real, "npm", "node_modules", "pi-lens", "skills", "ast"), { recursive: true });
    writeFileSync(join(real, "AGENTS.md"), "# global\n");
    writeFileSync(join(real, "npm", "node_modules", "pi-lens", "skills", "ast", "SKILL.md"), "skill\n");
    const launches = ["launch-AAAAAA", "launch-BBBBBB"].map((name) => {
        const dir = join(root, "instances", name);
        mkdirSync(dir, { recursive: true });
        symlinkSync(join(real, "AGENTS.md"), join(dir, "AGENTS.md"));
        symlinkSync(join(real, "npm"), join(dir, "npm"));
        return dir;
    });
    return { real, launches };
}

const options = (dir: string) => ({
    contextFiles: [{ path: join(dir, "AGENTS.md"), content: "# global" }, { path: "/work/project/AGENTS.md", content: "p" }],
    skills: [{
        name: "ast",
        filePath: join(dir, "npm", "node_modules", "pi-lens", "skills", "ast", "SKILL.md"),
        baseDir: join(dir, "npm", "node_modules", "pi-lens", "skills", "ast"),
    }],
});

describe("pi-prompt-stability", () => {
    test("two launch dirs render identical prompt paths", () => {
        const { real, launches } = layout();
        const [a, b] = launches.map((dir) => {
            const o = options(dir);
            expect(stabilizePromptPaths(o, dir)).toBe(3);
            return o;
        });
        expect(a).toEqual(b);
        expect(a.contextFiles[0].path).toBe(join(real, "AGENTS.md"));
        expect(a.skills[0].filePath).toBe(join(real, "npm", "node_modules", "pi-lens", "skills", "ast", "SKILL.md"));
    });

    test("paths outside the agent dir are left alone", () => {
        const { launches } = layout();
        const o = options(launches[0]);
        stabilizePromptPaths(o, launches[0]);
        expect(o.contextFiles[1].path).toBe("/work/project/AGENTS.md");
        expect(stablePath("/etc/hosts", launches[0])).toBe("/etc/hosts");
    });

    test("a prefix that only looks like the agent dir is not rewritten", () => {
        const { launches } = layout();
        const sibling = `${launches[0]}-other/AGENTS.md`;
        expect(stablePath(sibling, launches[0])).toBe(sibling);
    });

    test("a missing target keeps the rendered path", () => {
        const { launches } = layout();
        const missing = join(launches[0], "gone", "SKILL.md");
        expect(stablePath(missing, launches[0])).toBe(missing);
    });

    test("the stable agent dir itself is a no-op", () => {
        const { real } = layout();
        const o = options(real);
        expect(stabilizePromptPaths(o, real)).toBe(0);
    });
});

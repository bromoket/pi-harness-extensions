import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { InspectorTarget } from "./types.ts";

/** kitty user variable carrying this run's ownership marker. */
export const OWNER_VAR = "pi_inspector";

export interface KittyInspectorBinding {
    schemaVersion: 1;
    kind: "kitty-inspector";
    runId: string;
    asyncDir: string;
    childIndex?: number;
    windowId: number;
    userVar: string;
    kittyPid?: string;
    openedAt: string;
    command: string;
}

/** Ownership marker value. Kept boring so it is also a safe kitty search query. */
export function ownerTag(runId: string, index: number | undefined): string {
    const safeRunId = runId.replace(/[^A-Za-z0-9._-]/gu, "_");
    return `pi-subagents-${safeRunId}-${index ?? 0}`;
}

export function bindingPath(asyncDir: string, index?: number): string {
    return join(asyncDir, "inspectors", `kitty${index === undefined ? "" : `-${index}`}.json`);
}

function parse(value: unknown): KittyInspectorBinding | undefined {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const binding = value as Partial<KittyInspectorBinding>;
    if (
        binding.schemaVersion !== 1
        || binding.kind !== "kitty-inspector"
        || (binding.childIndex !== undefined && (!Number.isInteger(binding.childIndex) || binding.childIndex < 0))
        || typeof binding.runId !== "string"
        || typeof binding.asyncDir !== "string"
        || !Number.isInteger(binding.windowId)
        || typeof binding.userVar !== "string"
        || (binding.kittyPid !== undefined && typeof binding.kittyPid !== "string")
        || typeof binding.openedAt !== "string"
        || typeof binding.command !== "string"
    ) {
        return undefined;
    }
    return binding as KittyInspectorBinding;
}

export function readKittyInspectorBinding(asyncDir: string, index?: number): KittyInspectorBinding | undefined {
    try {
        return parse(JSON.parse(readFileSync(bindingPath(asyncDir, index), "utf8")));
    } catch {
        return undefined;
    }
}

/** Read a binding only when it belongs to the requested inspector target. */
export function readKittyInspectorBindingForTarget(target: InspectorTarget): KittyInspectorBinding | undefined {
    const binding = readKittyInspectorBinding(target.asyncDir, target.index);
    if (!binding || binding.runId !== target.runId || binding.childIndex !== target.index) return undefined;
    try {
        if (realpathSync(binding.asyncDir) !== realpathSync(target.asyncDir)) return undefined;
    } catch {
        return undefined;
    }
    return binding;
}

export function writeKittyInspectorBinding(asyncDir: string, index: number | undefined, binding: KittyInspectorBinding): void {
    const target = bindingPath(asyncDir, index);
    mkdirSync(join(asyncDir, "inspectors"), { recursive: true });
    const temp = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
        writeFileSync(temp, `${JSON.stringify(binding, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
        renameSync(temp, target);
    } finally {
        rmSync(temp, { force: true });
    }
}

export function removeKittyInspectorBinding(asyncDir: string, index: number | undefined): void {
    rmSync(bindingPath(asyncDir, index), { force: true });
}

import { createHarnessLogger } from "../pi-harness-logging/logger.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const REQUIRED_TOOLS = ["subagent", "contact_supervisor"] as const;

/**
 * Eager registration/defaultTools do not override a cold transcript's restored loadout.
 * Pi restores it before session_start (startup, /resume, reload) and session_tree.
 * Reconcile through the supported API, without rewriting history or loading a factory twice.
 * Availability is not authorization to delegate; no tool is executed here.
 */
export default function requiredTools(pi: ExtensionAPI): void {
    const log = createHarnessLogger("required-tools");
    const reconcile = () => {
        // Explicit CLI allowlists/exclusions remove tools from the registry; never bypass them.
        const available = new Set(pi.getAllTools().filter(tool => tool.exposure !== "hidden").map(tool => tool.name));
        const active = pi.getActiveTools();
        const missing = REQUIRED_TOOLS.filter(name => available.has(name) && !active.includes(name));
        if (missing.length > 0) pi.setActiveTools([...active, ...missing]);
        log("debug", "tools.reconciled", { availableCount: available.size, activeCount: active.length, added: missing });
    };
    pi.on("session_start", reconcile);
    pi.on("session_tree", reconcile);
}

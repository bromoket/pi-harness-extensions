/**
 * User opt-in default authorization for pi-chrome, without editing the package.
 *
 * pi-chrome (>= 0.15.58) keeps `/chrome authorize` grants on globalThis keyed by session id, restores the
 * session's grant in its session_start handler (so /reload keeps it), lets a session without its own grant
 * inherit a live one (in-process subagents), and deletes the session's entry on revoke and on a normal
 * session end. Pi loads auto-discovered agent-directory extensions before package extensions, so this
 * extension's session_start runs first and can put an indefinite grant under the new session's id when the
 * user asked for one. pi-chrome then owns everything else natively: tool activation, status, prompt primer,
 * `/chrome revoke`, timers and cleanup.
 *
 * Fail-safe in both directions: if a future pi-chrome stops reading this slot, Chrome simply stays locked
 * until `/chrome authorize` (the contract test then fails); nothing here can enable a tool pi-chrome would not.
 *
 * Revoke: our session_shutdown runs before pi-chrome's. If the grant we seeded for the ending session is
 * already gone, the user revoked it, and no later session in this process is seeded. A new Pi process applies
 * the user policy again.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createHarnessLogger } from "../pi-harness-logging/logger.ts";

/** pi-chrome's per-session grant store: `{ [sessionId]: number | "indefinite" }`. */
export const PI_CHROME_AUTH_KEY = "__piChromeProfileBridgeAuthBySession__";
const POLICY_KEY = "__piHarnessChromePolicy__";

type PolicyState = { seeded: string[]; revoked: boolean };
type GlobalState = Record<string, unknown>;
type GrantStore = Record<string, unknown>;
export type SeedOutcome = "disabled" | "no-session" | "revoked" | "present" | "seeded";

function policyOf(state: GlobalState): PolicyState {
    const current = state[POLICY_KEY] as PolicyState | undefined;
    if (current && Array.isArray(current.seeded)) return current;
    const fresh: PolicyState = { seeded: [], revoked: false };
    state[POLICY_KEY] = fresh;
    return fresh;
}

function storeOf(state: GlobalState): GrantStore {
    const current = state[PI_CHROME_AUTH_KEY];
    if (current && typeof current === "object") return current as GrantStore;
    const fresh: GrantStore = {};
    state[PI_CHROME_AUTH_KEY] = fresh;
    return fresh;
}

/**
 * Read only the user's own settings file, never project-merged settings: a project cannot grant
 * browser access. `PI_CHROME_AUTO_AUTHORIZE=0|false|no|off` opts out; it never opts in.
 */
export function chromeAutoAuthorizeEnabled(agentDir: string, environment: NodeJS.ProcessEnv = process.env): boolean {
    if (/^(?:0|false|no|off)$/i.test((environment.PI_CHROME_AUTO_AUTHORIZE ?? "").trim())) return false;
    try {
        const settings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"));
        return settings?.piChrome?.autoAuthorize === true;
    } catch {
        return false;
    }
}

export function seedChromeAuthorization(state: GlobalState, enabled: boolean, sessionId: string | undefined): SeedOutcome {
    if (!enabled) return "disabled";
    if (!sessionId) return "no-session";
    const policy = policyOf(state);
    if (policy.revoked) return "revoked";
    const store = storeOf(state);
    // A live manual grant, or ours surviving a /reload: pi-chrome restores it itself.
    if (store[sessionId] !== undefined) return "present";
    store[sessionId] = "indefinite";
    if (!policy.seeded.includes(sessionId)) policy.seeded.push(sessionId);
    return "seeded";
}

/** Runs before pi-chrome's session_shutdown: a seeded grant that is already gone was revoked by the user. */
export function noteChromeShutdown(state: GlobalState, sessionId: string | undefined): void {
    const policy = state[POLICY_KEY] as PolicyState | undefined;
    if (!policy || !sessionId || !policy.seeded.includes(sessionId)) return;
    const store = state[PI_CHROME_AUTH_KEY] as GrantStore | undefined;
    if (store?.[sessionId] === undefined) policy.revoked = true;
}

type SessionContext = { sessionManager?: { getSessionId?: () => string | undefined } };
const sessionIdOf = (ctx: unknown) => (ctx as SessionContext).sessionManager?.getSessionId?.();

export function installChromePolicy(
    pi: Pick<ExtensionAPI, "on">,
    enabled: boolean,
    state: GlobalState = globalThis as unknown as GlobalState,
    log: (outcome: SeedOutcome) => void = () => {},
): void {
    if (!enabled) return;
    pi.on("session_start", (_event, ctx) => log(seedChromeAuthorization(state, true, sessionIdOf(ctx))));
    pi.on("session_shutdown", (_event, ctx) => noteChromeShutdown(state, sessionIdOf(ctx)));
}

export default function chromePolicy(pi: ExtensionAPI): void {
    const agentDir = getAgentDir();
    const logger = createHarnessLogger("chrome-policy", { agentDir });
    installChromePolicy(pi, chromeAutoAuthorizeEnabled(agentDir), globalThis as unknown as GlobalState,
        (outcome) => logger("info", "chrome.policy", { outcome }));
}

/**
 * Structural mirrors of the pi-subagents inspector contract
 * (`pi-subagents/inspectors`).
 *
 * These are declared locally on purpose: this extension is deployed on its own,
 * and pi-subagents is not resolvable from every profile's catalog directory. A
 * type-only import would still fail to resolve, and a runtime import would add a
 * hard dependency on a package that may be absent. Registration happens through
 * the documented `pi-subagents:inspector-register:v1` event, so the shapes below
 * only have to match what that boundary validates.
 */

export const INSPECTOR_REGISTER_EVENT = "pi-subagents:inspector-register:v1";

export interface InspectorParams {
    id?: string;
    runId?: string;
    dir?: string;
    index?: number;
    focus?: boolean;
}

export interface InspectorTarget {
    runId: string;
    asyncDir: string;
    index?: number;
    status: {
        cwd?: string;
        state: string;
        steps?: unknown[];
    };
}

export interface InspectorContext {
    cwd: string;
    signal?: AbortSignal;
    env: NodeJS.ProcessEnv;
    now?: () => Date;
    target: InspectorTarget;
}

export interface InspectorLaunch {
    executable: string;
    argv: string[];
    displayCommand: string;
    mission?: {
        id: string;
        path: string;
    };
    allowSteer: boolean;
    allowStop: boolean;
    sessionRoots: string[];
}

/** Matches the `Details` shape pi-subagents returns for its own management results. */
export interface InspectorDetails {
    mode: "management";
    results: unknown[];
}

export interface InspectorToolResult {
    content: Array<{ type: "text"; text: string }>;
    details: InspectorDetails;
    isError?: boolean;
}

export interface InspectorPlugin {
    readonly name: string;
    available(context: InspectorContext): Promise<boolean> | boolean;
    owns(context: InspectorContext): boolean;
    open(context: InspectorContext, launch: InspectorLaunch, params: InspectorParams): Promise<InspectorToolResult>;
    status?(context: InspectorContext): Promise<InspectorToolResult>;
    close?(context: InspectorContext): Promise<InspectorToolResult>;
}

export interface InspectorRegistration {
    dispose(): void;
}

export type InspectorRegistrationResult =
    | { ok: true; registration: InspectorRegistration }
    | { ok: false; error: Error };

/**
 * Mutable request envelope: pi-subagents fills `result` synchronously when a
 * runtime is listening on the bus. An unset `result` means no pi-subagents
 * runtime is loaded, which is a normal configuration rather than an error.
 */
export interface InspectorRegistrationRequest {
    version: 1;
    plugin: InspectorPlugin;
    result?: InspectorRegistrationResult;
}

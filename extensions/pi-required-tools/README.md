# Required native tools

This policy keeps the installed `subagent` and `contact_supervisor` tools available in ordinary sessions. It does **not** execute tools,
start children, load the native package a second time, or authorize delegation.

Pi restores recorded tool selections after registering extensions. Consequently a cold
transcript can suppress `subagent` even with additive `defaultTools`. Launcher flags alone cannot repair `/resume` or tree navigation.

The policy uses only supported `ExtensionAPI` methods (`getAllTools`, `getActiveTools`,
`setActiveTools`) on `session_start` (startup/continue, resume, reload) and `session_tree`,
after host restoration. Unrelated tools are preserved; missing/hidden tools are not
activated. Explicit CLI allowlists, exclusions and `--no-tools` remain authoritative
because Pi removes those tools from the registry. No transcript is rewritten. The host
records any changed declarations normally at the next model request.

Keep `pi-subagents` natively installed and unfiltered (since upstream 158b7adb its
`subagent` tool is always declared; `bg_wait`, `subagent_supervisor` and `toolActivation` are gone). This loose
extension is auto-discovered under the single agent directory; no settings extension
allowlist or launcher `-e` is needed.

## Regression test

```sh
export PI_TEST_HOST_ROOT="$HOME/.bun/install/global/node_modules/@earendil-works/pi-coding-agent"
bun test extensions/pi-required-tools scripts/pi/launch.test.ts
```

The fixture runs the actual installed Pi SDK and native pi-subagents in an isolated Bun
process with a temporary HOME and only those two extensions. It constructs a tiny cold
session with the SDK, tests continueRecent, new, resume, reload, and tree navigation,
checks original recorded bytes remain unchanged, and captures the next request's tool
declarations with an in-process fake provider. No network model call, subagent launch,
live settings change, or original-session resume is performed. The test also proves the
unmodified native behavior lacks `subagent` for that same cold transcript.

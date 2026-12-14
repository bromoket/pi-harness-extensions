<div align="center">

# 🧰 pi-harness-extensions

**Eleven extensions for the [Pi coding agent](https://github.com/earendil-works/pi), from a daily-driven setup:
live subscription quota with reset cards, per-session context caps, upstream update reports, process-kill
safety, prompt-cache stability and more.**

[![CI](https://github.com/bromoket/pi-harness-extensions/actions/workflows/ci.yml/badge.svg)](https://github.com/bromoket/pi-harness-extensions/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/bromoket/pi-harness-extensions?sort=semver)](https://github.com/bromoket/pi-harness-extensions/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Pi extensions](https://img.shields.io/badge/Pi-extensions-7aa2f7)](https://github.com/earendil-works/pi)
[![Bun](https://img.shields.io/badge/tested%20with-Bun-f9f1e1?logo=bun&logoColor=black)](https://bun.sh)

<img src="docs/img/quota-cards.png" alt="Quota reset, unconfirmed reset, reset credit, usage threshold and reminder cards in the Pi transcript" width="820">

<sub>pi-quota-guard cards in the chat: compact by default, details behind ctrl+o, never sent to the model.</sub>

</div>

---

## 📦 What's inside

| Extension | What it does | Adds |
|---|---|---|
| [**pi-quota-guard**](#-pi-quota-guard) | Live Claude, ChatGPT, Command Code and AgentRouter quota; verified reset cards; schedules; safe auto-continue after a limit | `/quota`, `/schedule`, sidebar panels |
| [**pi-context-policy**](#-pi-context-policy) | Caps the context window per session (lower only), so compaction starts where *you* want | `/context-cap` |
| [**pi-extension-updates**](#-pi-extension-updates) | Startup card: every installed package against its *original* upstream, with the commits you don't run yet | `/extension-updates` |
| [**pi-process-safety**](#-pi-process-safety) | Blocks name-based process killing (`pkill`, `killall`, `taskkill /IM`, `Stop-Process -Name`) in agent shell commands | — |
| [**pi-prompt-stability**](#-pi-prompt-stability) | Keeps the system prompt byte-identical across launches so the prompt cache survives restarts | — |
| [**pi-local-thinking**](#-pi-local-thinking) | Keeps local-model reasoning in the replayed transcript across local model switches | — |
| [**pi-required-tools**](#-pi-required-tools) | Restores tools a session needs after `/resume` and `/reload` | — |
| [**pi-chrome-policy**](#-pi-chrome-policy) | Opt-in default authorization for [pi-chrome](https://github.com/tianrendong/pi-chrome) | — |
| [**pi-clipboard-route**](#-pi-clipboard-route) | Routes an image paste to [pi-image-tools](https://github.com/bromoket/pi-image-tools) and lets text pastes through | — |
| [**pi-kitty-inspector**](#-pi-kitty-inspector) | kitty inspector plugin for [pi-subagents](https://github.com/nicobailon/pi-subagents) | — |
| [**pi-harness-logging**](#-pi-harness-logging) | Structured JSONL logs and the shared card renderer the others use | `/harness-debug` |

Every extension is independent at runtime. The only shared code is `pi-harness-logging` (logger and card
renderer), which the others import by relative path, so keep the directory layout when copying.

## 🚀 Install

```bash
pi install git:github.com/bromoket/pi-harness-extensions          # everything, following main
pi install git:github.com/bromoket/pi-harness-extensions@v0.1.0   # or pin a release
```

To use only some of them, open `pi config` and switch individual extensions off, or copy the directories
you want (plus `pi-harness-logging`) into `~/.pi/agent/extensions/`.

Requirements: Pi 1.9 or newer and Bun (Pi's own runtime). Sidebar panels need
[pi-atelier](https://github.com/michaelmjhhhh/pi-atelier); everything else works without it.

Two project adapters are also included as source, **not enabled by `pi install`**:
[`pi-project-surface`](extensions/pi-project-surface) for configured project surfaces, and
[`pi-project-mcp`](extensions/pi-project-mcp) for legacy profile overlays. Use them only when configuring
those integrations explicitly; Pi's native MCP setup is preferred for new installations.

---

## 📊 pi-quota-guard

Know where every subscription stands without leaving the chat.

- **Live quota** for Claude (Claude Code subscription windows, including model-specific weekly windows),
  ChatGPT (Codex plan windows and reset credits), Command Code (5h/7d/monthly credits) and AgentRouter
  balances. Readings come from the providers' own usage endpoints and response headers; nothing is guessed.
- **Atelier sidebar:** Quota (bars with pace markers), Trend (usage history sparklines) and Schedules panels.
  Panels appear at once and say `checking…` until the first reading, and say why when a provider can't be read.
- **Reset cards you can trust:** a window is reported as reset only after a *fresh* provider reading
  confirms it; the clock alone never counts. Unconfirmed resets say so, in amber, with the reason.
- **Limit handling:** when a model hits its limit, the error is replaced by a clear explanation with the
  window, reset time and available reset credits, and an automatic continue is scheduled for the reset
  (+60 s). Any model switch, `/quota cancel` or `/schedule cancel` cancels it. Reset credits are never spent
  automatically.
- **Schedules:** `/schedule` opens a guided board. Reminders, messages, recurring checks, quota refreshes
  and commands, at a time, after a delay, or bound to a provider window (`on claude 5h`).
- **Threshold notices** at 50/25/10 % remaining, once per window.

| Setting | Meaning |
|---|---|
| `PI_QUOTA_GUARD=off` | Disable the extension for one launch |
| `PI_QUOTA_TIMEZONE` | Zone for displayed times (default: the system zone) |
| `PI_QUOTA_SERVICE_URL` or `<agentDir>/quota-service.json` | Read quota from a shared [quota-checker](https://github.com/bromoket/quota-checker) service instead of polling from every Pi instance |

## 🎚️ pi-context-policy

`/context-cap` opens a board to cap the context window of **this session**, for example 500k on a 1M model,
so compaction triggers earlier and requests stay cheaper. The cap only ever lowers the model's real window.
A session keeps its own choice across `/resume`. `<agentDir>/context-policy.json` holds the default for new
sessions. Another session changing the default never resizes a running one.

## 🔄 pi-extension-updates

At interactive startup, a card in the transcript lists every installed package: how you run it (git
commit, fork with your commits on top, build, or npm version) against the **original upstream** head, and the
upstream commits you don't have yet. It scrolls away like any message and never enters the model context.
Results are cached for 20 minutes in `~/.cache/pi-harness/`; `/extension-updates` runs a fresh check.
`upstreams.json` maps forks to their originals.

When a newer Pi release exists, a second card shows **what changed**, not just the version number: the
changelog sections between your version and the latest, with breaking changes first, then new features and
additions, then how many changes and fixes (ctrl+o lists every addition and change). The version comes from
the same endpoint as Pi's own notice; the changelog from the published npm package on jsDelivr.

## 🛡️ pi-process-safety

Agents love `pkill node`. This extension inspects shell tool calls and blocks process termination that
selects by **name or image**: `pkill`, `killall`, `tskill`, `taskkill /IM`, `Stop-Process -Name`, also inside
`sh -c`, `cmd /c` and `pwsh -Command` wrappers. Killing an explicit PID you own still works. Detection uses
command positions, so `rg "taskkill"` or editing docs about the guard is never blocked. Turn it off with
`PI_PROCESS_SAFETY=off` or `<agentDir>/process-safety.json` → `{"enabled": false}`.

## 🧊 pi-prompt-stability

When Pi runs from a per-launch agent directory (for example under
[pi-profile-switch](https://github.com/VincentFF/pi-profile-switch)), paths in the system prompt change on every
launch, and every provider re-writes the whole conversation to its cache on the next request. This replaces
those paths with their stable resolved targets in `before_agent_start`. They name the same files, but the
prompt stays byte-identical across relaunch, resume and reload.

## 🧠 pi-local-thinking

Pi drops reasoning from assistant turns written by a different model, which protects signed hosted reasoning
but starves local models: chat templates that replay thinking then see empty `<think>` blocks and stop
reasoning. For local models only, earlier local turns are relabelled to the current model so their thinking
is replayed, and llama-swap's "loading model" banner is stripped from the reasoning channel.

## 🧩 pi-required-tools

Pi restores a session's saved tool loadout on startup, `/resume` and `/reload`, which can leave out tools
that newer extensions register. This reconciles the loadout through Pi's public API, without rewriting history.

## 🌐 pi-chrome-policy

Set `"piChrome": { "autoAuthorize": true }` in your **own** `~/.pi/agent/settings.json` and each session starts
with pi-chrome authorized, instead of running `/chrome authorize` every time. Project settings can never grant
it, `PI_CHROME_AUTO_AUTHORIZE=off` opts out for a launch, and `/chrome revoke` still wins. If a future pi-chrome
stops reading the grant, Chrome simply stays locked.

## 📋 pi-clipboard-route

One paste key for everything. With an image on the clipboard, Ctrl+V (and Alt+V on Windows) goes to
pi-image-tools' attach shortcut; text and bracketed pastes pass straight through. kitty key releases never
count as a second press.

## 🐱 pi-kitty-inspector

Makes pi-subagents' inspector (`Enter`/`H` in Fleet) open in a kitty split instead of failing with "No
inspector plugin is available". See [its README](extensions/pi-kitty-inspector/README.md) for the kitty
remote-control setup.

## 🪵 pi-harness-logging

JSONL logs per process under `<agentDir>/logs/`, with session ids, levels, and redaction of bearer tokens,
JWTs and API keys. `/harness-debug on|off|status` switches debug events for the process (on unless
`PI_HARNESS_DEBUG=0`); info, warnings and errors are always kept. It also holds `card.ts`, the
transcript card renderer behind the quota and update cards.

---

## 🛠️ Development

```bash
bun install
bun run check      # typecheck + tests, against your installed Pi
```

`scripts/link-host.ts` links the `@earendil-works/*` packages of your installed Pi into `node_modules`, so
checks always run against the Pi you use. Pi is never pinned. Tests pin the quota time zone in
`extensions/test-setup.ts`. CI runs `bun run check` on Linux, macOS and Windows.

These extensions are developed inside a private Pi configuration and exported here. Issues and pull requests
are welcome and get ported back; please report security problems privately ([SECURITY.md](SECURITY.md)).

## 🙏 Credits

Built on [Pi](https://github.com/earendil-works/pi) by earendil-works, and designed to work with
[pi-atelier](https://github.com/michaelmjhhhh/pi-atelier) (michaelmjhhhh),
[pi-subagents](https://github.com/nicobailon/pi-subagents) (nicobailon),
[pi-chrome](https://github.com/tianrendong/pi-chrome) (tianrendong),
[pi-image-tools](https://github.com/bromoket/pi-image-tools) (originally by MasuRii) and
[pi-profile-switch](https://github.com/VincentFF/pi-profile-switch) (VincentFF).

## 📄 License

[MIT](LICENSE) © 2026 bromoket

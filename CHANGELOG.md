# Changelog

## [Unreleased]

### Fixed
- pi-extension-updates: the pi-subagents, pi-zentui and pi-bg forks are now compared with their upstreams
  (lmilojevicc/pi-zentui, nicobailon/pi-subagents, jszaday/pi-bg) instead of being listed as plain git installs.
- pi-clipboard-route and the pi-chrome-policy contract test find pi-image-tools and pi-chrome in their git installs
  first, falling back to the npm install path.
- The pi-chrome-policy contract test copies a git checkout without its `.git` and `node_modules`.

### Added
- pi-extension-updates: fork and build rows show both sides: the upstream they are measured against, and a
  `↳ fork owner/repo@commit · +N ours` line for our repository (our commits listed in the expanded card).
  A Bun global installed from git (`github:owner/repo#sha`, e.g. pi-profile-switch) is measured from that commit.
- pi-extension-updates: a Pi release card with the changelog highlights between the installed and the
  latest version (breaking changes, new features and additions, counts of changes and fixes).
- Publish the project-surface and legacy project-MCP adapters and test them in CI. Neither is loaded by default.

## [0.1.0] - 2026-12-11

First public release of eleven extensions from a daily-driven Pi configuration: pi-quota-guard,
pi-context-policy, pi-extension-updates, pi-process-safety, pi-prompt-stability, pi-local-thinking,
pi-required-tools, pi-chrome-policy, pi-clipboard-route, pi-kitty-inspector and pi-harness-logging.

### Highlights
- Transcript cards: the extension update report and every quota notice are custom entries that scroll with
  the chat, compact by default with details behind ctrl+o, and never enter the model context.
- Quota reset cards claim a reset only after a fresh provider reading; unconfirmed resets say why.
- Context caps are per session; a session keeps its own `/context-cap` choice across resume.
- Quota times follow `PI_QUOTA_TIMEZONE` or the system zone.

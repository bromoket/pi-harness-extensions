# pi-kitty-inspector

A pi-subagents **inspector plugin** for kitty, so Fleet's `Enter`/`H` (and
`subagent({ action: "inspector.open" })`) opens the read-only inspector runner in
a kitty split instead of failing with:

> No inspector plugin is available. Start a supported inspector host, or use
> inspector.command for a standalone command.

pi-subagents 0.81.0 bundles only Herdr, macOS-Ghostty and tmux inspectors. There
is no maintained third-party kitty plugin, so this one uses the documented
public registration event (`pi-subagents:inspector-register:v1`) instead of
patching the package.

## Why a plugin and not `inspector.command`

`inspector.command` prints a standalone shell command you must run yourself. The
plugin makes the existing, key-driven flow work: split a window, run the read-only
inspector, remember the window, and offer `status`/`close`.

## Requirements

kitty with remote control enabled. Add to `~/.config/kitty/kitty.conf`:

```
allow_remote_control socket-only
listen_on unix:@kitty-{kitty_pid}
```

`{kitty_pid}` is expanded by kitty itself, so each kitty instance gets its own
socket. Remote control must be enabled **before** kitty starts (open a new kitty
window/instance afterwards) and a Pi session must be started inside it: the
plugin reads `KITTY_WINDOW_ID` and `KITTY_LISTEN_ON` from the session
environment.

`PI_KITTY_BIN=/path/to/kitten` overrides binary discovery (for a kitty built
outside `PATH`).

A tty-based fallback is deliberately **not** implemented. Without a socket
address a command cannot name the kitty instance it is talking to, so a fallback
would risk controlling the wrong terminal.

## Behaviour

- `open` launches `kitten @ --to $KITTY_LISTEN_ON launch --type=window
  --location=vsplit --cwd=… --title=… --var=pi_inspector=… [--keep-focus] --
  <runner> <args…>`.
  The runner executable and its argv are passed as separate arguments to
  `execFile` — no shell, so quoting in session roots, paths or labels cannot
  change the command.
- `params.focus === true` opens focused; otherwise the split is created with
  `--keep-focus` and the editor keeps keyboard focus.
- Repeating `open` for a live binding focuses the existing window instead of
  creating a second one.
- `owns`, `status` and `close` key off `<asyncDir>/inspectors/kitty[-<index>].json`
  (schema `1`, kind `kitty-inspector`, mode `0600`).
- Ownership before closing is verified from `kitten @ ls`: the recorded window id
  must still exist, its `pi_inspector` user variable must match this run, and a
  recorded `KITTY_PID` must match the current instance. A stale binding is
  removed **without** closing anything. Closing never stops the subagent run.
- kitty versions that do not report `user_vars` in `ls` fall back to the id and
  pid checks only.
- `session_start` re-registers (including after `/reload`); `session_shutdown`
  disposes. If pi-subagents is not loaded, registration stays silent; a rejected
  registration warns once.

## Wiring it into a profile

1. Load the extension (the deployer already copies every `extensions/pi-*`
   directory into the deployed `catalog/extensions/`):

   ```json
   "extensions": ["./catalog/extensions/pi-kitty-inspector/index.ts"]
   ```

2. Add `"pi-kitty-inspector/**/*.ts"` to `extensions/tsconfig.json` `include` if
   the directory should be typechecked by `bun run typecheck`.

3. Deploy the profile, restart Pi inside a kitty window that has remote control
   enabled, then use `/subagents-fleet` → `Enter`/`H`.

Child-agent allowlists do **not** need this extension: inspector actions run in
the session that owns the run.

## Tests

```sh
cd extensions && bun test pi-kitty-inspector
```

The suite drives a real `kitten` stub executable on `PATH`, so argv is verified
through an actual `execFile` spawn rather than an in-process fake.

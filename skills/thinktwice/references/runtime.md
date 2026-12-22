# When the thinktwice hook fails or stays silent

thinktwice runs on Bun through getty-bun. The plugin's starter installs the pinned Bun into
`<GETTY_HOME>/runtimes/bun/` (`GETTY_HOME` defaults to `~/.getty`); `hooks/hooks.json` calls
it in two ways:

- `ensure`, at session start and next to the check on every shell command (Bash,
  PowerShell or Monitor tool): installs a missing Bun. When it fails, the command still runs.
- `run-ready dist/hook.js`, on every shell command: the check. It never installs. While Bun is
  missing it exits 0 and the command runs **unchecked**; that is also so for the first
  shell command when no session start installed Bun before it.

`hooks/codex-hooks.json` does the same for Codex, with other outcomes: 6.

`<plugin root>` below is three directories above this file
(`<plugin root>/skills/thinktwice/references/runtime.md`); the starters are
`<plugin root>/bootstrap/getty-bun.sh` and `getty-bun.ps1`.

The check has `"onFailure": "block"`: from Claude Code 2.1.295 on, a crash, an exit code other
than 0 and 2, a timeout, invalid output or a damaged Bun blocks the command (what of this ran
live: `<plugin root>/README.md`, "When the hook itself fails"). Before 2.1.295 such a command
runs unchecked (documented); tell the user, and do not use that window for a command a rule
would stop.

**While the check fails, every shell command of yours is blocked**, the `status` and `ensure`
lines below included. Then give the user the line to run in a terminal of their own, and wait
for what it printed. The other way out is also the user's: switch the plugin off with
`/plugin`, after which nothing is checked. Do neither for them, and do not reach the same
effect through another tool.

## 1. Which line

- `agent-bun-runtime: HANDLER_FAILED: <file>: …` with `THINKTWICE_ON_FAILURE=closed`:
  the configuration is broken (bad JSON, a bad regex, a rule without `why` or `id`, a
  handler without `url` or `tool`). The hook exits 2 and every shell command is refused
  until the file is fixed. That fix is the user's: tell them the file and the cause, and do
  not change thinktwice's configuration files unless they ask you to (SKILL.md, "The hook
  itself fails"). The user checks the fix in their own terminal with
  `<plugin root>/bin/thinktwice rules` and `selftest` (both exit 1 and name the file while
  it is broken). Without
  `closed` a broken file does not fail the hook: it is skipped, the other files apply,
  and the user gets a notice naming it on every shell command; the agent sees it at the end
  of a refusal or as added context next to a command's result
  (SKILL.md, "The hook itself fails"). On Claude Code 2.1.339 in
  `-p` with `stream-json`, Linux x64, the notice was an event `type: "system"`,
  `subtype: "informational"`, each line of `content` prefixed with
  `PreToolUse:Bash says: `; not yet seen in an interactive session.
- `agent-bun-runtime: HOOK_INPUT_INVALID: stdin holds more than 1048576 bytes …`: this one
  command is too large (over 1 MiB with the hook's other input), and only it is blocked; no
  defect. Write the content with the file tools and send a shorter command.
- `agent-bun-runtime: …` otherwise: an error inside thinktwice. Report the line verbatim;
  it is a defect of the installed release.
- `getty-bun: … run-ready skipped dist/hook.js`: Bun is not installed yet, the command ran
  unchecked. Go on with 2.
- `getty-bun: unsupported target …`: thinktwice cannot run on this system, and every shell
  command is blocked. Only switching the plugin off helps; the user does that.
- `getty-bun: …` otherwise: the starter, before thinktwice ran. Go on with 2.
- No line, and no command is ever stopped: go to 5.

## 2. The runtime state

Pick the command by where the shell runs:

- Linux, macOS, WSL (WSL is a Linux of its own, with its own `~/.getty`):
  `sh "<plugin root>/bootstrap/getty-bun.sh" status`
- Native Windows:
  `powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "<plugin root>\bootstrap\getty-bun.ps1" status`
- Git Bash (MSYS, Cygwin): the `sh` line; `getty-bun.sh` forwards to the PowerShell
  starter itself.

Report the JSON as printed (`pin`, `target`, `slot`, `state`), and claim nothing beyond it:

| `state` | Next step |
|---|---|
| `ready` | Bun is there; the failure is in the hook entry (1) or in 4. |
| `missing` | Run the same starter with `ensure` (3). |
| `mismatch` | A damaged Bun: every shell command is blocked. Report the `slot` path. Do not delete it: removing a slot needs every plugin using it idle and the user's decision; the user deletes it and runs `ensure`, which installs it again. |
| `undeclared` | The plugin does not run on this platform; nothing to repair. |

Exit 1 instead of JSON: the starter cannot tell (an unsupported target, such as musl or
Windows on ARM); report its line.

## 3. `ensure` fails

`ensure` may wait up to `GETTY_BUN_LOCK_WAIT` seconds (default 300) for another install;
that is normal after an install or update. On failure report its `getty-bun: ` line
verbatim:

- Download failed (offline, GitHub blocked): the user can set `GETTY_BUN_MIRROR` to a
  mirror of Bun's release archives (the pinned SHA256 still decides). Set neither it nor
  `GETTY_HOME` unless the user asks.
- No `curl`/`wget`, or no unpacker (Info-ZIP `unzip`, `bsdtar`, `python3`): on a Linux
  family the starter knows from `/etc/os-release` (apt, dnf or yum, zypper, pacman, apk)
  the line ends with the package command; the user runs it. Elsewhere, macOS included, it
  names the tool only; the user installs it with the system's package manager.
- `flock` (Linux), `perl` (macOS), `mktemp` or `sha256sum`/`shasum` not found: the line
  names the tool and gives no command; the user installs it with the system's package
  manager (`flock` is in util-linux).
- Windows: if PowerShell refuses the script, a Group Policy execution policy or
  application control (AppLocker, WDAC, antivirus) may block it; under Git Bash that shows
  as exit 126 with the shell's own line. Report the error text; change no policy.

## 4. A `ready` slot, and the hook still fails

- Exit 126 or a crash without a `getty-bun: ` line: the slot may hold a damaged executable.
  Report the slot path; the way out is the one of `mismatch`.
- A timeout (600 s): most likely a slow `pattern` or `unless`. The user runs
  `<plugin root>/bin/thinktwice rules` in their own terminal; it names such patterns.
- `<plugin root>/dist/hook.js` missing, or `gettyBun.bunVersion` in
  `<plugin root>/package.json` different from the `# version` line of
  `<plugin root>/bootstrap/getty-bun.sh`: a defect of the installed release. Report it;
  never patch the installed plugin.

## 5. No command is ever stopped

- `thinktwice rules`: without a configuration file thinktwice does nothing by design
  (`thinktwice init` writes one). A command you expect to be stopped: test it with
  `selftest` and `examples`.
- The command ran without a tool call, so thinktwice did not see it: injected by a skill while it
  loads (`` !`command` ``), started by Claude Code itself (a hook, a plugin monitor, an MCP or
  language server) or typed by the user with `!`. The whole list: `<plugin root>/README.md`,
  "What is checked".
- `/plugin`: thinktwice installed and enabled. `/hooks`: its `PreToolUse` hook on
  `Bash|PowerShell|Monitor` listed (0.11.2 and earlier: `Bash` only; PowerShell runs unchecked,
  and a Monitor command is checked only from Claude Code 2.1.314 on, documented).
  `Only hooks from managed settings run here` there means the organization set
  `allowManagedHooksOnly`; `disableAllHooks` turns every hook off. Report what you see;
  change no setting and accept no trust prompt for the user.

## 6. Under Codex

Sections 2 to 4 hold there too; the way to switch the plugin off is
`codex plugin remove thinktwice@getty`, the user's to run.

- **No command is ever stopped:** first ask the user to look at `/hooks`. Codex skips a hook
  that is not approved, without an error, and Bash runs **unchecked**. Installing the plugin
  approves nothing, and from Codex 0.164 on every update of the plugin needs a new review;
  until then `codex exec` 0.175.0 printed only `hook: PreToolUse Failed`, without a reason,
  and ran the command.
  Never approve the hooks for the user or write that state into Codex's `config.toml`.
- `thinktwice: the check itself failed, so the command was not run`: Linux and macOS, after a
  crash, a damaged Bun or a failing starter. The command is blocked, and every other one as
  long as the check fails. The cause is in the line before it, if there is one.
- Runs unchecked in spite of the failure: a timeout (600 s); on Windows every failure of the
  starter or the hook; a Bun that is not installed yet. Tell the user when you learn of it,
  and do not use that window for a command a rule would stop.
- The hooks set no `onFailure: "block"`: Codex 0.153.4 ignores it, and from 0.173 on it would
  block every Bash command after each update until the hooks are reviewed. Do not add it.
- An `ask` rule refuses; the user runs the command themselves. The configuration files are
  the same as under Claude Code (`~/.claude/thinktwice.json` and the project's `.claude/`).
- `thinktwice` may not be on the `PATH`: run `<plugin root>/bin/thinktwice`.

Report what ran and what it printed. `ensure` is fine to run without asking again; never
edit the plugin's `bootstrap/` files or its pin on the user's machine.

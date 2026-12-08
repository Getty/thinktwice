# When the thinktwice hook fails or stays silent

thinktwice runs on Bun through getty-bun. The hook line in `hooks/hooks.json` calls the
plugin's starter, which installs the pinned Bun into `<GETTY_HOME>/runtimes/bun/`
(`GETTY_HOME` defaults to `~/.getty`) on the first Bash command and then runs the bundled
entry `dist/hook.js`. `<plugin root>` below is three directories above this file
(`<plugin root>/skills/thinktwice/references/runtime.md`); the starters are
`<plugin root>/bootstrap/getty-bun.sh` and `getty-bun.ps1`.

A hook that exits 1 is a non-blocking error for Claude Code (documented, not yet run with
thinktwice): the command runs **unchecked**. Tell the user that thinktwice is not guarding
until it is fixed, and do not use that window for a command a rule would stop.

## 1. Which line

- `agent-bun-runtime: HANDLER_FAILED: <file>: …` with `THINKTWICE_ON_FAILURE=closed`:
  the configuration is broken (bad JSON, a bad regex, a rule without `why` or `id`, a
  handler without `url` or `tool`). The hook exits 2 and every Bash command is refused
  until the file is fixed: fix it with the file tools, then run `thinktwice rules` and
  `thinktwice selftest` (both exit 1 and name the file while it is broken). Without
  `closed` a broken file does not fail the hook: it is skipped, the other files apply,
  and the user gets a notice naming it on every Bash command; the agent sees it only at
  the end of a refusal (SKILL.md, "The hook itself fails"). On Claude Code 2.1.339 in
  `-p` with `stream-json`, Linux x64, the notice was an event `type: "system"`,
  `subtype: "informational"`, each line of `content` prefixed with
  `PreToolUse:Bash says: `; not yet seen in an interactive session.
- `getty-bun: …`: the starter, before thinktwice ran. Go on with 2.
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
| `mismatch` | Report the `slot` path. Do not delete it: removing a slot needs every plugin using it idle and the user's decision; the next `ensure` installs it again. |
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
  Report the slot path (no repair by hand; see `mismatch`).
- `<plugin root>/dist/hook.js` missing, or `gettyBun.bunVersion` in
  `<plugin root>/package.json` different from the `# version` line of
  `<plugin root>/bootstrap/getty-bun.sh`: a defect of the installed release. Report it;
  never patch the installed plugin.

## 5. No command is ever stopped

- `thinktwice rules`: without a configuration file thinktwice does nothing by design
  (`thinktwice init` writes one). A command you expect to be stopped: test it with
  `selftest` and `examples`.
- `/plugin`: thinktwice installed and enabled. `/hooks`: its `PreToolUse` hook on `Bash`
  listed. `Only hooks from managed settings run here` there means the organization set
  `allowManagedHooksOnly`; `disableAllHooks` turns every hook off. Report what you see;
  change no setting and accept no trust prompt for the user.

Report what ran and what it printed. `ensure` is fine to run without asking again; never
edit the plugin's `bootstrap/` files or its pin on the user's machine.

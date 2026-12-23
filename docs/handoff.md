# Handoff, 2026-12-02

Started in the hub `~/dev/perl-developer`. Origin: the Python tool `tools/think-twice` on the
maintainer's server (regex rules, `# ack:<id> <reason>`, JSONL log). This repo is its
rebuild as a plugin on getty-bun, with handlers added.

## Done

- `src/` complete: rules (`pattern`, `commands`, `unless`, `action`), actions `ack`,
  `block`, `ask`, handler; handlers `http` and `mcp` with `onError`, `mayAllow`,
  `reasonPath`, `decisionPath`, `body`/`arguments` templates, verdict cache; CLI.
- `bun run typecheck` clean; `bun test ./test/`: 1158 pass, 16 skip (the Windows branches)
  on Linux x64, Bun 1.4.5 (2026-12-22):
  - `core`, `config`: rules, acks, heredocs, config files; `evaluate()` with one call per
    handler for all its rules.
  - `handlers`: payload, `render`, `interpret`; HTTP handler against `Bun.serve` (JSON,
    plain text, `body` + `reasonPath` OpenAI style, `decisionPath`, `${VAR}` in URL and
    headers, HTTP error with each `onError`, `mayAllow`, refused redirect, timeout);
    verdict cache (per session/command/handler, failures not kept, expiry, damaged
    entry, pruning after a day, `cache: 0`); a handler inside `evaluate()`.
  - `mcp`: streamable HTTP (JSON; SSE in 7-byte pieces with CRLF, comments,
    notifications, a stray answer, multi-line `data:`; session and protocol headers,
    DELETE at the end), tool/RPC/HTTP errors, servers from `.mcp.json` and
    `~/.claude.json` (lookup order: start folder before project, `THINKTWICE_MCP_FILES`); stdio with
    `test/fixtures/mcp-stdio.ts` on `process.execPath` (cwd, env, noise, a request from
    the server, exit, timeout, missing binary).
  - `hook`: `makeHandler` through `main()` with `claudeCode` (the recorded
    `test/fixtures/pre-tool-use.bash.json`) and `codex`; log entries; context handed
    to the handler; a broken configuration file is skipped and named, the valid files
    still apply; exit 2 only with `THINKTWICE_ON_FAILURE=closed` (k24).
  - `cli`: every command; `selftest` and `init` with `examples/thinktwice.json`.
  - `version`: `src/version.ts` equals `package.json`.
  - `entry`: `dist/hook.js` (both hosts, unknown host, `THINKTWICE_ON_FAILURE=closed`
    gives exit 2) and `bin/thinktwice` through `bootstrap/getty-bun.sh`, on Windows through
    `bootstrap/getty-bun.cmd` under cmd.exe, PowerShell 5.1 and pwsh (k13). It tests the
    committed `dist/`, so build first; it uses the runtime in `GETTY_HOME` or `~/.getty`.
  - Temporary directories live under one `thinktwice-test-*` root that
    `test/lib/setup.ts` (preloaded via `bunfig.toml`) removes after the run.
- `dist/hook.js`, `dist/cli.js` built with Bun 1.4.5. Headless Claude Code sessions
  ran the hook (2.1.337, then 2.1.339 on 2026-12-08, card k17); README "What has run so
  far" has the state. 2026-12-10 (k37): with a broken file and a command let through, the
  agent gets `add-context`; live on Claude Code 2.1.341 (`-p`, haiku) and codex-cli 0.153.4,
  Linux x64: the model quoted the context and left the file alone.

## Decisions taken

- SDK pin `@getty/agent-bun-runtime` exactly, from npm, with `bun.lock`;
  `.claude/skilletor.json` names the same tag as `ref` (k1, 2026-12-06). Since 2026-12-11:
  0.3.4 / `v0.3.4` (0.3.3 before, k37).
- Starters: rendered from agent-bun-runtime at that tag, v0.3.4 (pin 1.4.5, no platforms
  line).
- Hook lines, all through the `.cmd` polyglot, timeout 600 (k39, 2026-12-22): on Bash,
  PowerShell and Monitor `run-ready dist/hook.js` with `onFailure: "block"`, beside it `ensure`; on SessionStart
  `ensure` (both `"continue"`). Not `run` with `"block"`: a failed download would then block
  every Bash command. The handler timeout is capped at 100 s.
- Handlers and MCP server names may come from the project (`.claude/thinktwice.json`,
  `.claude/thinktwice.local.json`, `.mcp.json`): a project's file is as trusted as its
  `settings.json` hooks.
- A handler's `allow` counts only with `mayAllow: true`; otherwise it becomes `ack`.
  `onError: "allow"` is the configuration's own choice and lets the command run without
  `mayAllow` (pinned in `test/handlers.test.ts`).
- License Artistic-2.0, like the newer plugins (the Python original said MIT).
- Config keys are camelCase (`onError`, `mayAllow`, `reasonPath`, `decisionPath`).
- 2026-12-08 (hub agent-developer k17): the stop text asks for the user's own words that
  approved the action, quoted in the ack (k25); a broken file is skipped and reported
  (k24); project files are found upward from the start folder to the user's git root,
  never above it, nearest folder wins (k23); checked text over 32 KiB is stopped
  unchecked, not ack-able, and `selftest` warns about slow patterns (k30); `parse: "json"`
  per handler, `allow` still bound to `mayAllow` (k6); a Windows job in CI (k13).
- 2026-12-10 (hub brief consumer-0.3.3, Getty: "thinktwice kannste dann fertig machen"):
  SDK 0.3.3; a broken file tells the agent through `add-context` that the fix is the user's
  (k37); `cat <<'EOF' > FILE` is a second safe heredoc form (k21, the main agent's reading
  of the brief as Getty's go); a heredoc FILE under `dev`/`proc`/`sys` (any case), `~user`,
  `//` or with `..` is checked whole (k38); `commands` end at `.` too (k31); `rules` names
  each rule's file, the log says `blocked` (k26); a missing ack names the `ask` beside it
  (k29); more starter commands (k27, the main agent's selection); version 0.11.1.

- 2026-12-22 (hub brief thinktwice-windows): Claude Code's `PowerShell` tool is checked like
  `Bash` (k42, matcher `Bash|PowerShell`); there `commands` ignore case and find
  `git.exe push`, and there is no heredoc exception. In the Bash tool `commands` stay exact
  on Linux and macOS; on Windows they match as in PowerShell since k47. Three
  starter rules win-delete, win-disk, win-power (k43; checked as text only, never run live).
  Both tools ran in headless sessions on a Windows 11 test machine, with marker commands and
  rules of their own; the suite and the hook lines passed there on the final tree (k44).

- 2026-12-22 (hub brief thinktwice-monitor): `Monitor` is in the matcher and counts as Bash
  (k45). Claude Code hands its commands to a `Bash` matcher since 2.1.314 (documented;
  measured on 2.1.356, Linux), so this closes the gap for earlier versions. `selftest` stays
  exact on every platform (k47, the main agent's choice: rule files are shared). Commands a
  skill injects run unchecked: k48.
- 2026-12-23 (hub brief release-prep, k50): the suite, the hook lines and headless sessions
  (Claude Code 2.1.357, Haiku) ran on a Windows 11 VM at `2b9585d`: Monitor, the wide
  `commands` in Bash (k47), heredocs, a failing hook, a start without the runtime. No bug found.

## Open

These points are karr cards now (`karr board`); the list keeps their background.
No work on that server or for its tool remains (Getty, 2026-12-06).

1. Done (k6): the HTTP handler is checked against a local OpenAI-compatible test server
   that `test/handlers.openai.test.ts` starts itself (no model, no credentials; Getty,
   2026-12-11), with and without `parse: "json"`, errors through `onError`. The MCP handler
   ran live on 2026-12-08 against the hub's MCP hub and a local stdio server, in a headless
   session too (k6 notes). The reasonPath question is decided: `parse: "json"`. k32 (a
   cached `allow` and a later `mayAllow: false`) is fixed in `46bc127`.
2. `README.md`, `skills/thinktwice/SKILL.md` (writing rules and handlers, what to do when
   a command was stopped), a setup skill per `getty-bun-integration`.
3. `.github/workflows/ci.yml` runs Linux, macOS and Windows (job `windows` since k13) and
   the hook-line step of `check`; all green in CI run 51175033427 on `2b9585d`.
4. Codex (k7, 2026-12-22): `.codex-plugin/plugin.json` and `hooks/codex-hooks.json` are there;
   the entry in the `getty` marketplace is the hub's, after the first tag that holds them.
   Ran live on codex-cli 0.153.4 and 0.175.0 (Linux x64, mock model; README, "Codex").
   Open: a run on Windows (a failing check lets the command run there, k41), and whether the guard
   gets `onFailure: "block"` (Codex 0.173 or later; it would also block Bash after every
   update until the hooks are approved again): Getty's decision.
5. Publish: `Getty/thinktwice` is public since 2026-12-06. v0.11.0, v0.11.1 and v0.11.2 are
   tagged and on `origin`; the `getty` marketplace pins `v0.11.2`. 0.11.3 is
   approved (Getty, 2026-12-23) and stamped (k51); the push, its tag and the marketplace `ref`
   are done from the hub.

## When every point is done

Delete this file, drop the line "Open work and state: `docs/handoff.md`." from
`CLAUDE.md`, and clean up: leftovers in the repo (stale notes, unused files), local
nothing left in `/tmp`. Getty asked for this
on 2026-12-02.

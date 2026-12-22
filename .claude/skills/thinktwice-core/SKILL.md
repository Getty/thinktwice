---
name: thinktwice-core
description: Use when working in thinktwice — the Claude Code plugin that stops a Bash, PowerShell or Monitor command when a configured rule matches: its layout, the check command, the getty-bun runtime pin, dist/ and Changes, and the traps of its tests.
---

# thinktwice: what is true in this repository

A `PreToolUse` hook on `Bash`, `PowerShell` and `Monitor` (treated as Bash) that stops a command when a rule matches its text. Matching
is programmatic (regex `pattern`, `commands` lists, `unless`); a model is only asked,
optionally, what the damage could be, through a handler (HTTPS endpoint or MCP tool).
Source: `CLAUDE.md`, `Changes`.

## Layout

| Path | What |
|---|---|
| `src/core.ts` | rules, `# ack:` lines, heredocs, `evaluate()` |
| `src/config.ts` | `~/.claude/thinktwice.json`, `<project>/.claude/thinktwice.json`, `<project>/.claude/thinktwice.local.json` (in that order), validation |
| `src/handlers.ts` | handler payload, templates, answer parsing, verdict cache, `assess()` |
| `src/mcp.ts` | minimal MCP client (streamable HTTP, stdio) |
| `src/handler.ts`, `src/hook.ts` | hook handler and entry (`dist/hook.js <host>`, host `claude-code` or `codex`) |
| `src/cli.ts`, `bin/thinktwice` | the `thinktwice` command (`dist/cli.js`) |
| `src/version.ts` | must equal `package.json` `version` (`test/version.test.ts`) |
| `hooks/hooks.json` | the check on Bash, PowerShell and Monitor: `bootstrap/getty-bun.cmd run-ready dist/hook.js claude-code` with `onFailure: "block"`; `ensure` beside it and on SessionStart installs Bun, `onFailure: "continue"`; timeout 600 |
| `.codex-plugin/plugin.json`, `hooks/codex-hooks.json` | the Codex plugin: same check through `getty-bun.sh`; on Linux and macOS a failure ends with exit 2 and blocks, on Windows not yet |
| `bootstrap/` | getty-bun starters, rendered from agent-bun-runtime at its tag; never edited by hand |
| `examples/thinktwice.json` | starter rules, written by `thinktwice init` |
| `test/` | `bun test`; `test/lib/setup.ts` is preloaded (`bunfig.toml`), fixtures in `test/fixtures/` |

## The check

```sh
BUN=$(sh bootstrap/getty-bun.sh status | jq -r .slot)/bin/bun
$BUN run typecheck && $BUN test ./test/ && $BUN run build
```

Source: `CLAUDE.md`, `package.json` `scripts`. Run it with the Bun the starter pins
(`package.json` `gettyBun.bunVersion`), not a system Bun.

## Traps

- `dist/hook.js` and `dist/cli.js` are committed and rebuilt with every change under
  `src/`. `test/entry.test.ts` tests the committed `dist/`: build before testing it.
- `test/entry.test.ts` uses the runtime in `GETTY_HOME` or `~/.getty`: through
  `getty-bun.sh` on Linux and macOS, through `getty-bun.cmd` under cmd.exe, PowerShell 5.1 and
  pwsh on Windows (CI job `windows`); `.github/scripts/hook-line.ts` runs the exact lines of
  `hooks/hooks.json` in CI. Tests and live runs use a temporary `HOME`, `GETTY_HOME`, `CODEX_HOME`, never
  the real `~/.claude`, `~/.getty` or `~/.codex`.
- Temporary directories live under one `thinktwice-test-*` root that `test/lib/setup.ts`
  removes after the run; a new test uses it instead of its own temp dir.
- The SDK `@getty/agent-bun-runtime` is pinned exactly (no `^`), and the starters in
  `bootstrap/` come from the same agent-bun-runtime tag; `.claude/skilletor.json` names
  that tag as `ref` of the source `agent-bun-runtime`. All three move together.
- A handler's `allow` counts only with `mayAllow: true`, otherwise it becomes `ack`;
  `onError: "allow"` lets the command run without `mayAllow` (pinned in
  `test/handlers.test.ts`). The handler timeout is capped at 100 s.
- Config keys are camelCase (`onError`, `mayAllow`, `reasonPath`, `decisionPath`).

## Commits, Changes, release

- `Changes` is in CPAN format with a `{{$NEXT}}` section for unreleased user-visible
  changes; the team build itself is no entry there.
- The version line of the agent-developer family is 0.11.x: the first release is 0.11.0
  (`package.json`, `src/version.ts`, `.codex-plugin/plugin.json`, `Changes`;
  `.claude-plugin/plugin.json` carries no version field yet).
- Licence Artistic-2.0. The repository `Getty/thinktwice` is public; a push to `main`
  reaches users once the plugin is in the `getty` marketplace.
- Open work and decisions so far: `docs/handoff.md`; the cards are on the karr board.

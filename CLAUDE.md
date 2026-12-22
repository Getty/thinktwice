# thinktwice

Claude Code plugin: a `PreToolUse` hook on `Bash`, `PowerShell` and `Monitor` that stops a command
when a configured rule matches its text. Matching is programmatic (regex, command lists); a model is only
asked, optionally, what the damage could be, through a handler (HTTPS endpoint or MCP tool).

Runs on Getty's Bun runtime: `@getty/agent-bun-runtime` (SDK, bundled into `dist/`) and the
getty-bun starters in `bootstrap/`. Contract and SDK: skills `getty-bun-integration`,
`getty-bun-install`, `getty-bun` (source `agent-bun-runtime` in `.claude/skilletor.json`).

| Path | What |
|---|---|
| `src/core.ts` | rules, `# ack:` lines, heredocs, `evaluate()` |
| `src/config.ts` | `~/.claude/thinktwice.json`, `<project>/.claude/thinktwice.json`, `<project>/.claude/thinktwice.local.json` (in that order), validation |
| `src/handlers.ts` | handler payload, templates, answer parsing, verdict cache, `assess()` |
| `src/mcp.ts` | minimal MCP client (streamable HTTP, stdio) |
| `src/handler.ts`, `src/hook.ts` | hook handler and entry (`dist/hook.js <host>`) |
| `src/cli.ts`, `bin/thinktwice` | the `thinktwice` command (`dist/cli.js`) |
| `examples/thinktwice.json` | starter rules, written by `thinktwice init` |

```sh
BUN=$(sh bootstrap/getty-bun.sh status | jq -r .slot)/bin/bun
$BUN run typecheck && $BUN test ./test/ && $BUN run build   # dist/ is committed
```

`dist/` is rebuilt and committed with every change under `src/`. `bootstrap/` is rendered
unchanged from agent-bun-runtime. Changes go into `Changes` (CPAN format).

Part of the agent-developer family (hub `~/dev/agent-developer`), version line 0.11.x.

## The agent team

Start Claude in this folder. The session you talk to hands the work to the right agent.

- `thinktwice-worker`: TypeScript on getty-bun: rules, handlers, CLI, SDK pin and starters,
  the Codex side, README and `skills/thinktwice`.
- `thinktwice-test-writer`: bun tests, hook fixtures, live tests of the handlers and the live
  run of the hook in a headless Claude Code session.
- `thinktwice-reviewer`: reviews finished work against its card and the getty-bun contract;
  changes nothing.
- `thinktwice-release-manager`: commits reviewed work, keeps `Changes` and the built `dist/`,
  checks a release.

`OWNERS` is the authoritative write-path map. Work is tracked with karr (`karr board`); rules
in `.claude/rules/thinktwice-rules.md`. Nothing is pushed, released or posted without your
word, unless the project rules allow it: the karr board, which goes to `origin` with every
change.

Open work and state: `docs/handoff.md`.

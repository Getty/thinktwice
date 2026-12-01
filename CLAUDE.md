# thinktwice

Claude Code plugin: a `PreToolUse` hook on `Bash` that stops a command when a configured
rule matches its text. Matching is programmatic (regex, command lists); a model is only
asked, optionally, what the damage could be, through a handler (HTTPS endpoint or MCP tool).

Runs on Getty's Bun runtime: `@getty/agent-bun-runtime` (SDK, bundled into `dist/`) and the
getty-bun starters in `bootstrap/`. Contract and SDK: skills `getty-bun-integration`,
`getty-bun-install`, `getty-bun` (source `agent-bun-runtime` in `.claude/skilletor.json`).

| Path | What |
|---|---|
| `src/core.ts` | rules, `# ack:` lines, heredocs, `evaluate()` |
| `src/config.ts` | `~/.claude/thinktwice.json` + `<project>/.claude/thinktwice.json`, validation |
| `src/handlers.ts` | handler payload, templates, answer parsing, verdict cache, `assess()` |
| `src/mcp.ts` | minimal MCP client (streamable HTTP, stdio) |
| `src/handler.ts`, `src/hook.ts` | hook handler and entry (`dist/hook.js <host>`) |
| `src/cli.ts`, `bin/thinktwice` | the `thinktwice` command (`dist/cli.js`) |
| `examples/thinktwice.json` | starter rules, written by `thinktwice init` |

```sh
BUN=$(sh bootstrap/getty-bun.sh status | jq -r .slot)/bin/bun
$BUN run typecheck && $BUN test ./test/ && $BUN run build   # dist/ is committed
```

`dist/` is rebuilt and committed with every change under `src/`. `bootstrap/` is copied
unchanged from agent-bun-runtime. Changes go into `Changes` (CPAN format).

Open work and state: `docs/handoff.md`.

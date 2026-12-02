# Handoff, 2026-12-02

Started in the hub `~/dev/perl-developer`. Origin: the Python tool `tools/think-twice` in
`getty@pikachu:~/homelab` (regex rules, `# ack:<id> <reason>`, JSONL log). This repo is its
rebuild as a plugin on getty-bun, with handlers added.

## Done

- `src/` complete: rules (`pattern`, `commands`, `unless`, `action`), actions `ack`,
  `block`, `ask`, handler; handlers `http` and `mcp` with `onError`, `mayAllow`,
  `reasonPath`, `decisionPath`, `body`/`arguments` templates, verdict cache; CLI.
- `bun run typecheck` clean; `bun test ./test/`: 158 pass on Linux x64, Bun 1.4.5:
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
    `~/.claude.json` (lookup order, `THINKTWICE_MCP_FILES`); stdio with
    `test/fixtures/mcp-stdio.ts` on `process.execPath` (cwd, env, noise, a request from
    the server, exit, timeout, missing binary).
  - `hook`: `makeHandler` through `main()` with `claudeCode` (the recorded
    `test/fixtures/pre-tool-use.bash.json`) and `codex`; log entries; context handed
    to the handler; broken configuration is exit 1 with the file named.
  - `cli`: every command; `selftest` and `init` with `examples/thinktwice.json`.
  - `version`: `src/version.ts` equals `package.json`.
  - `entry`: `dist/hook.js` (both hosts, unknown host, `THINKTWICE_ON_FAILURE=closed`
    gives exit 2) and `bin/thinktwice` through `bootstrap/getty-bun.sh`. It tests the
    committed `dist/`, so build first; it uses the runtime in `GETTY_HOME` or
    `~/.getty`, skipped on Windows.
  - Temporary directories live under one `thinktwice-test-*` root that
    `test/lib/setup.ts` (preloaded via `bunfig.toml`) removes after the run.
- `dist/hook.js`, `dist/cli.js` built with Bun 1.4.5. No Claude Code session has run
  the hook yet.

## Decisions taken

- SDK pin `@getty/agent-bun-runtime` 0.2.1, the upcoming release (branch `next-0.2.1`,
  not on npm yet; npm has 0.2.0). `node_modules` holds a tarball packed from that branch.
  No `bun.lock` yet: write it with `bun install` once 0.2.1 is published, then commit it.
  `.claude/skilletor.json` names `ref: v0.2.1`, which resolves after the tag exists.
- Starters: copied from agent-bun-runtime `bootstrap/` (pin 1.4.5, no platforms line;
  identical in v0.2.0 and `next-0.2.1`).
- Hook line: the `.cmd` polyglot with `run`, timeout 600. The handler timeout is capped
  at 100 s.
- Handlers and MCP server names may come from the project (`.claude/thinktwice.json`,
  `.mcp.json`): a project's file is as trusted as its `settings.json` hooks.
- A handler's `allow` counts only with `mayAllow: true`; otherwise it becomes `ack`.
  `onError: "allow"` is the configuration's own choice and lets the command run without
  `mayAllow` (pinned in `test/handlers.test.ts`).
- License Artistic-2.0, like the newer plugins (the Python original said MIT).
- Config keys are camelCase (`onError`, `mayAllow`, `reasonPath`, `decisionPath`).

## Open

1. Live check of an MCP handler against a real server (the hub's MCP hub on
   `127.0.0.1:3081`) and of an HTTP handler against an OpenAI-compatible endpoint.
   Open question for the latter: with `reasonPath` the value found is taken as text, so a
   model answering `{"decision":"deny","reason":…}` inside `choices.0.message.content`
   gives an `ack` whose reason is that raw JSON; `decisionPath` cannot reach into it.
   Decide whether a string found at `reasonPath` that decodes to an object with
   `decision`/`reason` is read like a direct answer.
2. `README.md`, `skills/thinktwice/SKILL.md` (writing rules and handlers, what to do when
   a command was stopped), a setup skill per `getty-bun-integration`.
3. `.github/workflows/ci.yml`: starter `ensure`, `bun install --frozen-lockfile`,
   typecheck, test, rebuild `dist/` and `git diff --exit-code`, starters `cmp` against
   agent-bun-runtime at the tag, pin check. `test/entry.test.ts` needs the `ensure`
   first and runs on the rebuilt `dist/`.
4. Codex: the entry already takes `codex` (an `ask` becomes a deny there); manifest, hook
   file and marketplace entry are missing.
5. Publish: GitHub `Getty/thinktwice` (public), entry in `~/dev/marketplace`
   (`.claude-plugin/marketplace.json`, README table and install lines), after
   agent-bun-runtime 0.2.1 is released.
6. Then: move `~/homelab` on pikachu from `tools/think-twice` to the plugin
   (`.claude/think-twice.json` becomes `.claude/thinktwice.json`; `level` is still read).

## When every point is done

Delete this file, drop the line "Open work and state: `docs/handoff.md`." from
`CLAUDE.md`, and clean up: leftovers in the repo (stale notes, unused files), local
`node_modules` tarball once 0.2.1 is on npm, nothing left in `/tmp`. Getty asked for this
on 2026-12-02.

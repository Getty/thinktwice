# Handoff, 2026-12-01

Started in the hub `~/dev/perl-developer`. Origin: the Python tool `tools/think-twice` in
`getty@pikachu:~/homelab` (regex rules, `# ack:<id> <reason>`, JSONL log). This repo is its
rebuild as a plugin on getty-bun, with handlers added.

## Done

- `src/` complete: rules (`pattern`, `commands`, `unless`, `action`), actions `ack`,
  `block`, `ask`, handler; handlers `http` and `mcp` with `onError`, `mayAllow`,
  `reasonPath`, `decisionPath`, `body`/`arguments` templates, verdict cache; CLI.
- `bun run typecheck` clean; `bun test ./test/`: 58 pass (`test/core.test.ts`,
  `test/config.test.ts`).
- `dist/hook.js`, `dist/cli.js` built with Bun 1.4.5. Executed by hand on Linux x64:
  `bin/thinktwice selftest` and `check` against `examples/thinktwice.json`, and
  `sh bootstrap/getty-bun.sh run dist/hook.js claude-code` with a `rm -rf /` payload
  (deny JSON, exit 0). No Claude Code session has run the hook yet.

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
- License Artistic-2.0, like the newer plugins (the Python original said MIT).
- Config keys are camelCase (`onError`, `mayAllow`, `reasonPath`, `decisionPath`).

## Open

1. Tests: handlers against a local server (`Bun.serve`: JSON, plain text, `reasonPath`,
   HTTP error with each `onError`, `mayAllow`, cache, refused redirect), MCP over
   streamable HTTP (JSON and SSE answer) and stdio (fixture server run with
   `process.execPath`), the handler through `main()` with both codecs and
   `test/fixtures/pre-tool-use.bash.json` (recorded by loadguard, Claude Code 2.1.283),
   the CLI, `examples/thinktwice.json` selftest, `src/version.ts` equal to `package.json`,
   the bundled entry through the starter.
2. Live check of an MCP handler against a real server (the hub's MCP hub on
   `127.0.0.1:3081`) and of an HTTP handler against an OpenAI-compatible endpoint.
3. `README.md`, `skills/thinktwice/SKILL.md` (writing rules and handlers, what to do when
   a command was stopped), a setup skill per `getty-bun-integration`.
4. `.github/workflows/ci.yml`: starter `ensure`, `bun install --frozen-lockfile`,
   typecheck, test, rebuild `dist/` and `git diff --exit-code`, starters `cmp` against
   agent-bun-runtime at the tag, pin check.
5. Codex: the entry already takes `codex` (an `ask` becomes a deny there); manifest, hook
   file and marketplace entry are missing.
6. Publish: GitHub `Getty/thinktwice` (public), entry in `~/dev/marketplace`
   (`.claude-plugin/marketplace.json`, README table and install lines), after
   agent-bun-runtime 0.2.1 is released.
7. Then: move `~/homelab` on pikachu from `tools/think-twice` to the plugin
   (`.claude/think-twice.json` becomes `.claude/thinktwice.json`; `level` is still read).

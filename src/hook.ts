// Hook entry: `getty-bun.sh run-ready dist/hook.js <host>`, host being claude-code or codex.
//
// A failing hook exits 1; whether the command then runs is the host's decision, and
// hooks/hooks.json asks Claude Code (2.1.295 or later) to block it ("onFailure": "block").
// A broken configuration file is no failure: it is skipped and reported, the valid files
// still apply, since one bad file must not take the shell away.
//
// THINKTWICE_ON_FAILURE=closed makes a broken file a failure too, and a failure of the
// handler exits 2, which blocks without onFailure as well. Exit 2 is safe here because the
// entry serves PreToolUse only.
//
// For codex a failure of the handler always exits 2, since hooks/codex-hooks.json sets no
// "onFailure" (why: README, "Codex"). A broken file is still skipped there unless
// THINKTWICE_ON_FAILURE=closed: loadConfig reads the variable itself.

import { type HookCodec, main } from "@getty/agent-bun-runtime";
import { claudeCode } from "@getty/agent-bun-runtime/claude-code";
import { codex } from "@getty/agent-bun-runtime/codex";

import { handler } from "./handler.ts";

const codecs: Record<string, HookCodec> = { "claude-code": claudeCode, codex };
const host = process.argv[2] ?? "";
const codec = codecs[host];
if (codec === undefined) {
  process.stderr.write(`thinktwice: unknown host ${JSON.stringify(process.argv[2])}\n`);
  process.exit(1);
}
const onFailure = host === "codex" || process.env.THINKTWICE_ON_FAILURE === "closed" ? "closed" : "open";
process.exit(await main({ codec, handler, onFailure }));

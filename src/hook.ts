// Hook entry: `getty-bun.sh run dist/hook.js <host>`, host being claude-code or codex.
//
// Serves PreToolUse only, so THINKTWICE_ON_FAILURE=closed may turn a failing
// hook (a broken configuration, say) into a refused command. By default a broken
// configuration file is skipped and reported, the valid files still apply, and a
// failing hook lets the command run: one bad file must not take the shell away.

import { type HookCodec, main } from "@getty/agent-bun-runtime";
import { claudeCode } from "@getty/agent-bun-runtime/claude-code";
import { codex } from "@getty/agent-bun-runtime/codex";

import { handler } from "./handler.ts";

const codecs: Record<string, HookCodec> = { "claude-code": claudeCode, codex };
const codec = codecs[process.argv[2] ?? ""];
if (codec === undefined) {
  process.stderr.write(`thinktwice: unknown host ${JSON.stringify(process.argv[2])}\n`);
  process.exit(1);
}
const onFailure = process.env.THINKTWICE_ON_FAILURE === "closed" ? "closed" : "open";
process.exit(await main({ codec, handler, onFailure }));

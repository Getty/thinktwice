// The bundled entries in dist/, started the way the plugin starts them: through
// the POSIX starter, on the pinned Bun. Tests what is committed, so run
// `bun run build` first after a change under src/.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { VERSION } from "../src/version.ts";
import { context, writeConfig } from "./lib/helper.ts";

const ROOT = dirname(import.meta.dir);
const EXAMPLES = join(ROOT, "examples", "thinktwice.json");
const RECORDED = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "pre-tool-use.bash.json"), "utf8")) as Record<string, unknown>;

async function start(argv: string[], input: string, env: Record<string, string> = {}) {
  const ctx = context();
  const proc = Bun.spawn(argv, {
    cwd: ctx.project,
    stdin: new TextEncoder().encode(input),
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      // The runtime the developer already has; HOME is the test's own.
      GETTY_HOME: process.env.GETTY_HOME || join(homedir(), ".getty"),
      ...ctx.env,
      CLAUDE_PROJECT_DIR: ctx.project,
      THINKTWICE_CONFIG: EXAMPLES,
      ...env,
    },
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, stdout, stderr };
}

const hook = (host: string, input: unknown, env: Record<string, string> = {}) =>
  start(["sh", join(ROOT, "bootstrap", "getty-bun.sh"), "run", "dist/hook.js", host], JSON.stringify(input), env);
const claude = (command: string) => ({ ...RECORDED, tool_input: { command } });
const codex = (command: string) => ({ hook_event_name: "PreToolUse", session_id: "s", turn_id: "t", cwd: "/", tool_name: "Bash", tool_input: { command } });

describe.skipIf(process.platform === "win32")("dist/ through getty-bun.sh", () => {
  test("claude-code: rm -rf / is blocked", async () => {
    const r = await hook("claude-code", claude("rm -rf /"));
    expect([r.code, r.stderr]).toEqual([0, ""]);
    const out = JSON.parse(r.stdout) as { hookSpecificOutput: Record<string, string> };
    expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain("⛔ [rm-root] blocked");
  });

  test("claude-code: the recorded command passes", async () => {
    expect(await hook("claude-code", RECORDED)).toEqual({ code: 0, stdout: "", stderr: "" });
  });

  test("codex: git push needs an acknowledgement", async () => {
    const r = await hook("codex", codex("git push origin main"));
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout) as { hookSpecificOutput: Record<string, string> };
    expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain("# ack:publish <reason");
  });

  test("an unknown host", async () => {
    const r = await hook("hermes", claude("ls"));
    expect(r.code).toBe(1);
    expect(r.stderr).toBe('thinktwice: unknown host "hermes"\n');
  });

  test("a broken configuration lets the command run with a notice, unless THINKTWICE_ON_FAILURE=closed", async () => {
    const ctx = context();
    const path = writeConfig(ctx, "{broken");
    const open = await hook("claude-code", claude("ls"), { THINKTWICE_CONFIG: path });
    expect([open.code, open.stderr]).toEqual([0, ""]);
    const notice = JSON.parse(open.stdout) as { systemMessage: string; hookSpecificOutput?: unknown };
    expect(Object.keys(notice)).toEqual(["systemMessage"]);
    expect(notice.systemMessage).toContain(path);
    expect(notice.systemMessage).toMatch(/skipped/i);
    expect(notice.systemMessage).toMatch(/fix/i);
    const closed = await hook("claude-code", claude("ls"), { THINKTWICE_CONFIG: path, THINKTWICE_ON_FAILURE: "closed" });
    expect([closed.code, closed.stdout]).toEqual([2, ""]);
    expect(closed.stderr).toContain(path);
  });

  test("a stdio MCP handler gets the user's NODE_PATH and BUN_OPTIONS, no GETTY_BUN_*", async () => {
    const ctx = context();
    const path = writeConfig(ctx, {
      rules: [{ id: "probe", pattern: "\\bprobe-env\\b", action: "damage", why: "Shows the server's environment." }],
      handlers: {
        damage: {
          type: "mcp",
          command: [process.execPath, join(import.meta.dir, "fixtures", "mcp-stdio.ts")],
          env: { FIXTURE_MODE: "env" },
          tool: "assess",
          cache: 0,
          timeout: 20,
        },
      },
    });
    // A short PATH: the server's whole env goes into the reason, which handlers.ts cuts at
    // 4000 chars, and a runner's long PATH would cut off the env=... JSON. The starter
    // needs only uname, tr and sed on it (/usr/bin on Linux and macOS).
    const r = await hook("claude-code", claude("probe-env"), {
      THINKTWICE_CONFIG: path,
      PATH: "/usr/bin:/bin",
      NODE_PATH: "/user/node_modules",
      BUN_OPTIONS: "--smol",
    });
    expect([r.code, r.stderr]).toEqual([0, ""]);
    const out = JSON.parse(r.stdout) as { hookSpecificOutput: Record<string, string> };
    // The verdict's reason shows the server's answer: "Assessment (damage): env={...}".
    const reason = out.hookSpecificOutput.permissionDecisionReason!;
    expect(reason.length, `reason of ${reason.length} chars may be cut at 4000: ${reason.slice(-200)}`).toBeLessThan(4000);
    const found = /\benv=(\{.*\})$/m.exec(reason);
    expect(found).not.toBeNull();
    const env = JSON.parse(found![1]!) as Record<string, string>;
    expect(env.NODE_PATH).toBe("/user/node_modules");
    expect(env.BUN_OPTIONS).toBe("--smol");
    expect(Object.keys(env).filter((k) => k.startsWith("GETTY_BUN_"))).toEqual([]);
  });

  test("bin/thinktwice runs dist/cli.js", async () => {
    const bin = join(ROOT, "bin", "thinktwice");
    expect(await start(["sh", bin, "--version"], "")).toEqual({ code: 0, stdout: `thinktwice ${VERSION}\n`, stderr: "" });
    expect(await start(["sh", bin, "selftest"], "")).toEqual({ code: 0, stdout: "thinktwice: 8 rules, all examples hold\n", stderr: "" });
  });
});

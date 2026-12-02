import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { type HookCodec, main } from "@getty/agent-bun-runtime";
import { claudeCode } from "@getty/agent-bun-runtime/claude-code";
import { codex } from "@getty/agent-bun-runtime/codex";

import { makeHandler } from "../src/handler.ts";
import type { Assess, Context, Env, Verdict } from "../src/types.ts";
import { RULES, context, writeConfig } from "./lib/helper.ts";

// Recorded by loadguard from Claude Code 2.1.283.
const RECORDED = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "pre-tool-use.bash.json"), "utf8")) as Record<string, unknown>;

const claudeInput = (command: string, extra: Record<string, unknown> = {}) => ({ ...RECORDED, tool_input: { command }, ...extra });
const codexInput = (command: string, cwd: string) => ({
  hook_event_name: "PreToolUse",
  session_id: "019a-codex-session",
  turn_id: "turn-1",
  transcript_path: null,
  cwd,
  model: "gpt-5.5-codex",
  permission_mode: "default",
  tool_name: "Bash",
  tool_input: { command },
  tool_use_id: "call_1",
});

const never: Assess = async () => {
  throw new Error("no handler expected");
};

async function hook(codec: HookCodec, input: unknown, env: Env, assess: Assess = never) {
  const bytes = new TextEncoder().encode(JSON.stringify(input));
  const out: Uint8Array[] = [];
  const err: string[] = [];
  const code = await main({
    codec,
    handler: makeHandler(assess),
    stdin: new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
    stdout: (b) => out.push(b),
    stderr: (t) => err.push(t),
    env,
    cwd: "/",
  });
  const stdout = Buffer.concat(out).toString("utf8");
  return { code, stdout, json: stdout ? (JSON.parse(stdout) as { hookSpecificOutput: Record<string, string> }) : undefined, stderr: err.join("") };
}

/** A project with the test rules; Claude Code names it in CLAUDE_PROJECT_DIR. */
function project(raw: unknown[] = RULES, extra: Record<string, unknown> = {}): { ctx: Context; env: Env } {
  const ctx = context();
  writeConfig(ctx, { rules: raw, ...extra });
  return { ctx, env: { ...ctx.env, CLAUDE_PROJECT_DIR: ctx.project } };
}

function logEntries(ctx: Context): Record<string, unknown>[] {
  const path = ctx.env.THINKTWICE_LOG!;
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe("Claude Code", () => {
  test("the recorded command passes without a word", async () => {
    const { ctx, env } = project();
    expect(await hook(claudeCode, RECORDED, env)).toEqual({ code: 0, stdout: "", json: undefined, stderr: "" });
    expect(logEntries(ctx)).toEqual([]);
  });

  test("a matching command is denied with the reason, and logged", async () => {
    const { ctx, env } = project();
    const r = await hook(claudeCode, claudeInput("ssh root@nas 'zfs destroy tank/old'"), env);
    expect(r.code).toBe(0);
    expect(r.stdout.endsWith("}\n")).toBe(true);
    expect(r.json!.hookSpecificOutput.hookEventName).toBe("PreToolUse");
    expect(r.json!.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(r.json!.hookSpecificOutput.permissionDecisionReason).toContain("[zfs-destroy] Deletes data for good.");
    expect(r.json!.hookSpecificOutput.permissionDecisionReason).toContain("# ack:zfs-destroy <reason");
    const [entry] = logEntries(ctx);
    expect(entry).toMatchObject({
      event: "denied",
      rules: ["zfs-destroy"],
      acks: {},
      handlers: {},
      session: RECORDED.session_id,
      agent: null,
      mode: "default",
      cwd: RECORDED.cwd,
      command: "ssh root@nas 'zfs destroy tank/old'",
    });
  });

  test("an acknowledged command runs, and the acknowledgement is logged", async () => {
    const { ctx, env } = project();
    const command = "# ack:zfs-destroy the user approved deleting tank/old\nzfs destroy tank/old";
    expect((await hook(claudeCode, claudeInput(command), env)).stdout).toBe("");
    expect(logEntries(ctx)).toMatchObject([{ event: "acked", rules: ["zfs-destroy"], acks: { "zfs-destroy": "the user approved deleting tank/old" } }]);
  });

  test("ask goes to the permission prompt", async () => {
    const { ctx, env } = project([{ ...RULES[1], action: "ask" }]);
    const r = await hook(claudeCode, claudeInput("reboot"), env);
    expect(r.json!.hookSpecificOutput.permissionDecision).toBe("ask");
    expect(r.json!.hookSpecificOutput.permissionDecisionReason).toContain("needs the user's confirmation");
    expect(logEntries(ctx)).toMatchObject([{ event: "asked" }]);
  });

  test("the handler gets the session, agent, mode, project and working directory", async () => {
    const { ctx, env } = project([{ ...RULES[1], action: "damage" }], { handlers: { damage: { type: "http", url: "https://judge.example/a" } } });
    const seen: Context[] = [];
    const allow: Assess = async (_name, _h, _rules, _command, _text, _acks, c) => {
      seen.push(c);
      return { decision: "allow", reason: "a test VM" } satisfies Verdict;
    };
    const r = await hook(claudeCode, claudeInput("reboot", { agent_type: "Explore", permission_mode: "bypassPermissions" }), env, allow);
    expect(r.stdout).toBe("");
    expect(seen[0]).toMatchObject({
      project: ctx.project,
      cwd: RECORDED.cwd,
      sessionId: RECORDED.session_id,
      agentType: "Explore",
      permissionMode: "bypassPermissions",
      home: ctx.home,
    });
    expect(logEntries(ctx)).toMatchObject([
      { event: "allowed", rules: ["reboot"], handlers: { damage: { decision: "allow", cached: false } }, agent: "Explore", mode: "bypassPermissions" },
    ]);
  });

  test("without CLAUDE_PROJECT_DIR the working directory is the project", async () => {
    const { ctx } = project();
    const r = await hook(claudeCode, claudeInput("reboot", { cwd: ctx.project }), ctx.env);
    expect(r.json!.hookSpecificOutput.permissionDecision).toBe("deny");
  });

  test("other tools and other events are left alone", async () => {
    const { env } = project();
    expect((await hook(claudeCode, { ...claudeInput("reboot"), tool_name: "Write" }, env)).stdout).toBe("");
    const post = { ...claudeInput("reboot"), hook_event_name: "PostToolUse", tool_response: { stdout: "" } };
    expect((await hook(claudeCode, post, env)).stdout).toBe("");
  });

  test("no configuration: no decision", async () => {
    const ctx = context();
    expect((await hook(claudeCode, claudeInput("reboot"), { ...ctx.env, CLAUDE_PROJECT_DIR: ctx.project })).stdout).toBe("");
  });

  test("a broken configuration fails the hook with the file named", async () => {
    const ctx = context();
    const path = writeConfig(ctx, "{broken");
    const r = await hook(claudeCode, claudeInput("ls"), { ...ctx.env, CLAUDE_PROJECT_DIR: ctx.project });
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toStartWith("agent-bun-runtime: HANDLER_FAILED: ");
    expect(r.stderr).toContain(path);
  });
});

describe("Codex", () => {
  test("a matching command is denied", async () => {
    const { ctx, env } = project();
    const r = await hook(codex, codexInput("zfs destroy tank/old", ctx.project), env);
    expect(r.json!.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(r.json!.hookSpecificOutput.permissionDecisionReason).toContain("[zfs-destroy]");
    expect(logEntries(ctx)).toMatchObject([{ event: "denied", session: "019a-codex-session", mode: "default", cwd: ctx.project }]);
  });

  test("a harmless or acknowledged command passes", async () => {
    const { env, ctx } = project();
    expect((await hook(codex, codexInput("ls -la", ctx.project), env)).stdout).toBe("");
    const acked = "# ack:zfs-destroy the user approved deleting tank/old\nzfs destroy tank/old";
    expect((await hook(codex, codexInput(acked, ctx.project), env)).stdout).toBe("");
  });

  test("ask becomes a deny: the user runs the command", async () => {
    const { ctx, env } = project([{ ...RULES[1], action: "ask" }]);
    const r = await hook(codex, codexInput("reboot", ctx.project), env);
    expect(r.code).toBe(0);
    expect(r.json!.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(r.json!.hookSpecificOutput.permissionDecisionReason).toContain("needs the user's confirmation");
    expect(r.json!.hookSpecificOutput.permissionDecisionReason).toContain("cannot ask the user from a hook");
    expect(logEntries(ctx)).toMatchObject([{ event: "asked" }]);
  });

  test("other tools are left alone", async () => {
    const { ctx, env } = project();
    const patch = { ...codexInput("*** Begin Patch\nreboot\n*** End Patch", ctx.project), tool_name: "apply_patch" };
    expect((await hook(codex, patch, env)).stdout).toBe("");
  });
});

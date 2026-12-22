import { beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";

import { type HookCodec, main } from "@getty/agent-bun-runtime";
import { claudeCode } from "@getty/agent-bun-runtime/claude-code";
import { codex } from "@getty/agent-bun-runtime/codex";

import { makeHandler } from "../src/handler.ts";
import { assess as callHandler } from "../src/handlers.ts";
import type { Assess, Context, Env, Verdict } from "../src/types.ts";
import { RULES, assertNoGitAbove, context, tree, writeConfig } from "./lib/helper.ts";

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

type Output = { systemMessage?: string; hookSpecificOutput?: Record<string, string> };

/** The hook's JSON answer; fails when there is none. */
function notice(r: { stdout: string }): Output {
  expect(r.stdout).not.toBe("");
  return JSON.parse(r.stdout) as Output;
}

/**
 * k37: a broken file and the command let through: the user gets the notice (systemMessage), the agent
 * gets it too (hookSpecificOutput.additionalContext, an `add-context` effect), followed by one sentence:
 * tell the user, and do not change thinktwice's configuration files unless the user asks for it.
 */
function expectContext(out: Output, path: string): void {
  expect(Object.keys(out).sort()).toEqual(["hookSpecificOutput", "systemMessage"]);
  const specific = out.hookSpecificOutput!;
  expect(specific.hookEventName).toBe("PreToolUse");
  expect(specific.permissionDecision).toBeUndefined();
  const text = specific.additionalContext!;
  expect(text).toBeDefined();
  expect(text).toContain(path);
  expect(text).toStartWith(out.systemMessage!);
  const sentence = text.slice(out.systemMessage!.length);
  expect(sentence).toMatch(/tell the user/i);
  expect(sentence).toMatch(/(not|never) (change|edit|modify|touch|rewrite)/i);
  expect(sentence).toMatch(/unless the user asks/i);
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

  // k26 (the test writer's choice, see test/cli.test.ts): `blocked` for a refusal by a block rule or
  // by a handler's deny, `denied` for a missing acknowledgement (and the length limit).
  test("k26: a block rule is logged as `blocked`, a missing acknowledgement as `denied`", async () => {
    const { ctx, env } = project();
    const blocked = await hook(claudeCode, claudeInput("rm -rf /"), env);
    expect(blocked.json!.hookSpecificOutput.permissionDecision).toBe("deny");
    await hook(claudeCode, claudeInput("reboot"), env);
    expect(logEntries(ctx)).toMatchObject([{ event: "blocked" }, { event: "denied", rules: ["reboot"] }]);
  });

  test("k26: a block beside an unacknowledged ack rule is `blocked`; a handler's deny is `blocked`", async () => {
    const { ctx, env } = project([{ ...RULES[1], action: "damage" }, RULES[2]], { handlers: { damage: { type: "http", url: "https://judge.example/a" } } });
    const deny: Assess = async () => ({ decision: "deny", reason: "production" }) satisfies Verdict;
    await hook(claudeCode, claudeInput("reboot"), env, deny);
    const ackRule = project([RULES[0], RULES[2]]);
    await hook(claudeCode, claudeInput("zfs destroy x; rm -rf /"), ackRule.env);
    expect(logEntries(ctx)).toMatchObject([{ event: "blocked", rules: ["reboot"] }]);
    expect(logEntries(ackRule.ctx)).toMatchObject([{ event: "blocked" }]);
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

  test("with THINKTWICE_ON_FAILURE=closed loadConfig throws, so the hook fails (exit 1 here, exit 2 in entry.test.ts) with the file named", async () => {
    const ctx = context();
    const path = writeConfig(ctx, "{broken");
    const r = await hook(claudeCode, claudeInput("ls"), { ...ctx.env, CLAUDE_PROJECT_DIR: ctx.project, THINKTWICE_ON_FAILURE: "closed" });
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toStartWith("agent-bun-runtime: HANDLER_FAILED: ");
    expect(r.stderr).toContain(path);
  });

  test("a broken file lets the command run and tells the user: path, cause, skipped, how to fix", async () => {
    const ctx = context();
    const path = writeConfig(ctx, { rules: [{ id: "x" }] });
    const r = await hook(claudeCode, claudeInput("ls"), { ...ctx.env, CLAUDE_PROJECT_DIR: ctx.project });
    expect(r.code).toBe(0);
    expect(r.stderr).toBe("");
    const out = notice(r);
    expectContext(out, path);
    expect(out.systemMessage).toContain(path);
    expect(out.systemMessage).toContain("needs a 'why'");
    expect(out.systemMessage).toMatch(/skipped/i);
    expect(out.systemMessage).toMatch(/fix/i);
  });

  test("the notice comes with every call, not once", async () => {
    const ctx = context();
    writeConfig(ctx, "{broken");
    const env = { ...ctx.env, CLAUDE_PROJECT_DIR: ctx.project };
    const first = await hook(claudeCode, claudeInput("ls"), env);
    const second = await hook(claudeCode, claudeInput("pwd"), env);
    expect(notice(first).systemMessage).toBeDefined();
    expect(notice(second).systemMessage).toBe(notice(first).systemMessage);
  });

  test("a valid file of another source still stops; the reason names the broken file, the user is told as well", async () => {
    const ctx = context();
    writeConfig(ctx, { rules: [RULES[1]] }, "user");
    const path = writeConfig(ctx, { rules: [{ id: "x" }] });
    const r = await hook(claudeCode, claudeInput("reboot"), { ...ctx.env, CLAUDE_PROJECT_DIR: ctx.project });
    expect(r.code).toBe(0);
    const out = notice(r);
    expect(out.hookSpecificOutput!.permissionDecision).toBe("deny");
    const reason = out.hookSpecificOutput!.permissionDecisionReason!;
    expect(reason).toContain("[reboot] Interrupts services.");
    expect(reason).toContain(path);
    expect(reason).toContain("needs a 'why'");
    expect(reason).toMatch(/skipped/i);
    expect(reason).toMatch(/fix/i);
    expect(out.systemMessage).toContain(path);
  });

  test("ask: the reason names the broken file too", async () => {
    const ctx = context();
    writeConfig(ctx, { rules: [{ ...RULES[1], action: "ask" }] }, "user");
    const path = writeConfig(ctx, "{broken", "local");
    const r = await hook(claudeCode, claudeInput("reboot"), { ...ctx.env, CLAUDE_PROJECT_DIR: ctx.project });
    const out = notice(r);
    expect(out.hookSpecificOutput!.permissionDecision).toBe("ask");
    expect(out.hookSpecificOutput!.permissionDecisionReason).toContain(path);
    expect(out.systemMessage).toContain(path);
  });

  test("an acknowledged command runs with the notice only", async () => {
    const ctx = context();
    writeConfig(ctx, { rules: [RULES[0]] }, "user");
    const path = writeConfig(ctx, "{broken");
    const command = "# ack:zfs-destroy the user approved deleting tank/old\nzfs destroy tank/old";
    const out = notice(await hook(claudeCode, claudeInput(command), { ...ctx.env, CLAUDE_PROJECT_DIR: ctx.project }));
    expectContext(out, path);
    expect(out.systemMessage).toContain(path);
  });

  test("rules of the broken file do not apply, not even its valid ones", async () => {
    const ctx = context();
    const path = writeConfig(ctx, { rules: [RULES[1], { id: "x" }] });
    const out = notice(await hook(claudeCode, claudeInput("reboot"), { ...ctx.env, CLAUDE_PROJECT_DIR: ctx.project }));
    expectContext(out, path);
    expect(out.systemMessage).toContain(path);
  });

  test("a valid configuration adds no notice to a stop", async () => {
    const { env } = project();
    const out = notice(await hook(claudeCode, claudeInput("reboot"), env));
    expect(out.systemMessage).toBeUndefined();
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

  test("a broken file: the command runs with a notice for the user", async () => {
    const ctx = context();
    const path = writeConfig(ctx, { rules: [{ id: "x" }] });
    const r = await hook(codex, codexInput("ls", ctx.project), { ...ctx.env, CLAUDE_PROJECT_DIR: ctx.project });
    expect(r.code).toBe(0);
    const out = notice(r);
    expectContext(out, path);
    expect(out.systemMessage).toContain(path);
    expect(out.systemMessage).toContain("needs a 'why'");
    expect(out.systemMessage).toMatch(/skipped/i);
    expect(out.systemMessage).toMatch(/fix/i);
  });

  test("a valid file still stops; the reason names the broken file", async () => {
    const ctx = context();
    writeConfig(ctx, { rules: [RULES[1]] }, "user");
    const path = writeConfig(ctx, "{broken");
    const r = await hook(codex, codexInput("reboot", ctx.project), { ...ctx.env, CLAUDE_PROJECT_DIR: ctx.project });
    const out = notice(r);
    expect(out.hookSpecificOutput!.permissionDecision).toBe("deny");
    expect(out.hookSpecificOutput!.permissionDecisionReason).toContain("[reboot]");
    expect(out.hookSpecificOutput!.permissionDecisionReason).toContain(path);
    expect(out.systemMessage).toContain(path);
  });

  test("other tools are left alone", async () => {
    const { ctx, env } = project();
    const patch = { ...codexInput("*** Begin Patch\nreboot\n*** End Patch", ctx.project), tool_name: "apply_patch" };
    expect((await hook(codex, patch, env)).stdout).toBe("");
  });
});

// k37: the agent learns of a broken file too when the command is let through: the handler returns an
// `add-context` effect (audience "model", placement "tool-result") beside `notify-user`.
describe("a broken file: add-context for the agent (k37)", () => {
  /** The effects the real handler returns, and what the codec wrote. */
  async function effects(codec: HookCodec, input: unknown, env: Env, assess: Assess = never) {
    const inner = makeHandler(assess);
    let got: unknown;
    const bytes = new TextEncoder().encode(JSON.stringify(input));
    const out: Uint8Array[] = [];
    await main({
      codec,
      handler: async (a) => (got = await inner(a)),
      stdin: new ReadableStream({
        start(c) {
          c.enqueue(bytes);
          c.close();
        },
      }),
      stdout: (b) => out.push(b),
      stderr: () => {},
      env,
      cwd: "/",
    });
    const list = (Array.isArray(got) ? got : [got]) as { kind: string; [k: string]: unknown }[];
    const stdout = Buffer.concat(out).toString("utf8");
    return { list, json: (stdout ? JSON.parse(stdout) : undefined) as Output | undefined };
  }
  const kinds = (list: { kind: string }[]) => list.map((e) => e.kind).sort();

  /** A valid user file (rules, a handler that may allow) and a broken project file. */
  function brokenWith(rules: unknown[], handlers: Record<string, unknown> = {}) {
    const ctx = context();
    writeConfig(ctx, { rules, handlers }, "user");
    const path = writeConfig(ctx, "{broken");
    return { ctx, path, env: { ...ctx.env, CLAUDE_PROJECT_DIR: ctx.project } };
  }
  const damage = { damage: { type: "http", url: "https://judge.example/a", mayAllow: true } };
  const allow: Assess = async () => ({ decision: "allow", reason: "a test VM" }) satisfies Verdict;

  test("no rule hit: the handler returns notify-user and add-context, the notice first in the context", async () => {
    const { env, path } = brokenWith([RULES[1]]);
    const { list, json } = await effects(claudeCode, claudeInput("ls"), env);
    expect(kinds(list)).toEqual(["add-context", "notify-user"]);
    const add = list.find((e) => e.kind === "add-context")!;
    const notify = list.find((e) => e.kind === "notify-user")!;
    expect(add).toMatchObject({ audience: "model", placement: "tool-result" });
    expect(String(add.text)).toStartWith(String(notify.text));
    expect(String(add.text)).toContain(path);
    expectContext(json!, path);
  });

  test("an acknowledged hit: the same two effects", async () => {
    const { env, path } = brokenWith([RULES[0]]);
    const command = "# ack:zfs-destroy the user approved deleting tank/old\nzfs destroy tank/old";
    const { list, json } = await effects(claudeCode, claudeInput(command), env);
    expect(kinds(list)).toEqual(["add-context", "notify-user"]);
    expectContext(json!, path);
  });

  test("a hit a handler allows: the same two effects", async () => {
    const { env, path, ctx } = brokenWith([{ ...RULES[1], action: "damage" }], damage);
    const { list, json } = await effects(claudeCode, claudeInput("reboot"), env, allow);
    expect(kinds(list)).toEqual(["add-context", "notify-user"]);
    expectContext(json!, path);
    expect(logEntries(ctx)).toMatchObject([{ event: "allowed" }]);
  });

  test("deny: the notice stays in the reason, no add-context (it would say it twice)", async () => {
    const { env, path } = brokenWith([RULES[1]]);
    const { list, json } = await effects(claudeCode, claudeInput("reboot"), env);
    expect(kinds(list)).toEqual(["notify-user", "tool-permission"]);
    expect(json!.hookSpecificOutput!.permissionDecision).toBe("deny");
    expect(json!.hookSpecificOutput!.permissionDecisionReason).toContain(path);
    expect(json!.hookSpecificOutput!.additionalContext).toBeUndefined();
    expect(json!.systemMessage).toContain(path);
  });

  test("ask on Claude Code: add-context as well, the reason goes to the user's prompt", async () => {
    const { env, path } = brokenWith([{ ...RULES[1], action: "ask" }]);
    const { list, json } = await effects(claudeCode, claudeInput("reboot"), env);
    expect(kinds(list)).toEqual(["add-context", "notify-user", "tool-permission"]);
    const specific = json!.hookSpecificOutput!;
    expect(specific.permissionDecision).toBe("ask");
    expect(specific.permissionDecisionReason).toContain(path);
    expect(specific.additionalContext).toStartWith(json!.systemMessage!);
    expect(specific.additionalContext).toMatch(/unless the user asks/i);
  });

  test("Codex: no rule hit gives add-context in hookSpecificOutput beside systemMessage", async () => {
    const { env, path, ctx } = brokenWith([RULES[1]]);
    const { list, json } = await effects(codex, codexInput("ls", ctx.project), env);
    expect(kinds(list)).toEqual(["add-context", "notify-user"]);
    expectContext(json!, path);
  });

  test("Codex: an ask is a deny already, so no add-context", async () => {
    const { env, path, ctx } = brokenWith([{ ...RULES[1], action: "ask" }]);
    const { list, json } = await effects(codex, codexInput("reboot", ctx.project), env);
    expect(kinds(list)).toEqual(["notify-user", "tool-permission"]);
    expect(json!.hookSpecificOutput!.permissionDecision).toBe("deny");
    expect(json!.hookSpecificOutput!.permissionDecisionReason).toContain(path);
    expect(json!.hookSpecificOutput!.additionalContext).toBeUndefined();
  });

  test("several broken files: one context text that names every file", async () => {
    const ctx = context();
    const a = writeConfig(ctx, "{broken", "user");
    const b = writeConfig(ctx, "{broken too", "local");
    const { json } = await effects(claudeCode, claudeInput("ls"), { ...ctx.env, CLAUDE_PROJECT_DIR: ctx.project });
    const text = json!.hookSpecificOutput!.additionalContext!;
    expect(text).toContain(a);
    expect(text).toContain(b);
  });

  // regression: with no broken file no add-context goes out, anywhere
  test("no broken file: no add-context for a pass, an ack, a handler allow, a deny, an ask", async () => {
    const ok = project([RULES[0], RULES[1]]);
    expect((await effects(claudeCode, claudeInput("ls"), ok.env)).list).toEqual([{ kind: "no-decision" }]);
    const acked = "# ack:zfs-destroy the user approved deleting tank/old\nzfs destroy tank/old";
    expect((await effects(claudeCode, claudeInput(acked), ok.env)).list).toEqual([{ kind: "no-decision" }]);
    const deny = await effects(claudeCode, claudeInput("reboot"), ok.env);
    expect(kinds(deny.list)).toEqual(["tool-permission"]);
    const asking = project([{ ...RULES[1], action: "ask" }]);
    const ask = await effects(claudeCode, claudeInput("reboot"), asking.env);
    expect(kinds(ask.list)).toEqual(["tool-permission"]);
    expect(ask.json!.hookSpecificOutput!.additionalContext).toBeUndefined();
    const handled = project([{ ...RULES[1], action: "damage" }], { handlers: damage });
    expect((await effects(claudeCode, claudeInput("reboot"), handled.env, allow)).list).toEqual([{ kind: "no-decision" }]);
  });
});

describe("a session started in a subfolder", () => {
  beforeAll(assertNoGitAbove);
  const DENY = "ssh root@nas 'zfs destroy tank/old'";

  test("a git repository: the file at the root applies and the command is denied", async () => {
    const ctx = context();
    const root = tree({ ".git/": "", ".claude/thinktwice.json": JSON.stringify({ rules: RULES }), "sub/deeper/": "" }, join(ctx.home, "..", "repo"));
    const r = await hook(claudeCode, claudeInput(DENY), { ...ctx.env, CLAUDE_PROJECT_DIR: join(root, "sub", "deeper") });
    expect(r.json!.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(r.json!.hookSpecificOutput.permissionDecisionReason).toContain("[zfs-destroy]");
  });

  test("a file above the git root is not read: the command runs", async () => {
    const ctx = context();
    const base = tree({ ".claude/thinktwice.json": JSON.stringify({ rules: RULES }), "repo/.git/": "", "repo/sub/": "" }, join(ctx.home, "..", "outer"));
    const r = await hook(claudeCode, claudeInput(DENY), { ...ctx.env, CLAUDE_PROJECT_DIR: join(base, "repo", "sub") });
    expect(r.stdout).toBe("");
  });

  test("no git: a file in a parent folder is not read, one in the start folder is", async () => {
    const ctx = context();
    const base = tree({ ".claude/thinktwice.json": JSON.stringify({ rules: RULES }), "sub/": "", "own/.claude/thinktwice.json": JSON.stringify({ rules: RULES }) }, join(ctx.home, "..", "nogit"));
    expect((await hook(claudeCode, claudeInput(DENY), { ...ctx.env, CLAUDE_PROJECT_DIR: join(base, "sub") })).stdout).toBe("");
    const own = await hook(claudeCode, claudeInput(DENY), { ...ctx.env, CLAUDE_PROJECT_DIR: join(base, "own") });
    expect(own.json!.hookSpecificOutput.permissionDecision).toBe("deny");
  });

  test("a handler gets the start folder and the project folder apart", async () => {
    const ctx = context();
    const root = tree(
      { ".git/": "", ".claude/thinktwice.json": JSON.stringify({ rules: [{ ...RULES[1], action: "damage" }], handlers: { damage: { type: "mcp", server: "judge", tool: "assess" } } }), "sub/deeper/": "" },
      join(ctx.home, "..", "repo2"),
    );
    const start = join(root, "sub", "deeper");
    const seen: Context[] = [];
    const assess: Assess = async (_n, _h, _r, _c, _t, _a, c) => {
      seen.push(c);
      return { decision: "ack", reason: "x" } as Verdict;
    };
    await hook(claudeCode, claudeInput("reboot"), { ...ctx.env, CLAUDE_PROJECT_DIR: start }, assess);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.project).toBe(root);
    expect(seen[0]!.start).toBe(start);
  });

  test.each(["file", "loop"])("a start that is unusable (%s): the user's file still applies", async (kind) => {
    const ctx = context();
    writeConfig(ctx, { rules: RULES }, "user");
    const base = tree({ "file": "x" }, join(ctx.home, "..", `bad-${kind}`));
    symlinkSync(join(base, "a"), join(base, "b"));
    symlinkSync(join(base, "b"), join(base, "a"));
    const start = kind === "file" ? join(base, "file") : join(base, "a");
    const r = await hook(claudeCode, claudeInput(DENY), { ...ctx.env, CLAUDE_PROJECT_DIR: start });
    expect(r.json!.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(r.json!.hookSpecificOutput.permissionDecisionReason).toContain("[zfs-destroy]");
  });
});

// k30: a command over the length limit is stopped at the hook, unchecked.
describe("length limit at the hook (k30)", () => {
  const LIMIT = 32 * 1024;
  const sized = (n: number) => "echo " + "a".repeat(n - 5);

  test("a command over the limit is denied with the way out, and logged", async () => {
    const { ctx, env } = project();
    const r = await hook(claudeCode, claudeInput(sized(LIMIT + 1)), env);
    expect(r.json!.hookSpecificOutput.permissionDecision).toBe("deny");
    const reason = r.json!.hookSpecificOutput.permissionDecisionReason!;
    expect(reason).toStartWith("thinktwice: this command was stopped.");
    expect(reason).toContain(String(LIMIT + 1));
    expect(reason).toContain("cat > FILE <<'EOF'");
    expect(logEntries(ctx)).toMatchObject([{ event: "denied" }]);
  });

  test("a command at the limit still passes", async () => {
    const { env } = project();
    expect((await hook(claudeCode, claudeInput(sized(LIMIT)), env)).stdout).toBe("");
  });

  test("an acknowledgement does not lift it, and a handler is not asked", async () => {
    const { env } = project([{ ...RULES[1], action: "damage" }], { handlers: { damage: { type: "http", url: "https://judge.example/a" } } });
    let called = 0;
    const counting: Assess = async () => {
      called++;
      return { decision: "allow", reason: "x" } satisfies Verdict;
    };
    const command = "# ack:reboot the user approved the restart of this host\n" + sized(LIMIT + 1) + "; reboot";
    const r = await hook(claudeCode, claudeInput(command), env, counting);
    expect(r.json!.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(called).toBe(0);
  });

  test("a safe heredoc of 1 MiB passes", async () => {
    const { env } = project();
    const command = `cat > big.txt <<'EOF'\n${"x".repeat(1024 * 1024 - 100)}\nEOF`;
    expect((await hook(claudeCode, claudeInput(command), env)).stdout).toBe("");
  });

  test("Codex gets the same refusal", async () => {
    const { ctx, env } = project();
    const r = await hook(codex, codexInput(sized(LIMIT + 1), ctx.project), env);
    expect(r.json!.hookSpecificOutput.permissionDecision).toBe("deny");
  });

  test("without any configuration the hook stays silent, whatever the length", async () => {
    const ctx = context();
    const env = { ...ctx.env, CLAUDE_PROJECT_DIR: ctx.project };
    expect(await hook(claudeCode, claudeInput(sized(LIMIT + 1)), env)).toEqual({ code: 0, stdout: "", json: undefined, stderr: "" });
  });
});

// k42: the PowerShell tool of Claude Code (input shape recorded on Claude Code 2.1.354, Windows).
describe("the PowerShell tool (k42)", () => {
  const PS = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "pre-tool-use.powershell.json"), "utf8")) as Record<string, unknown>;
  const psInput = (command: string, extra: Record<string, unknown> = {}) => ({ ...PS, tool_input: { command }, ...extra });
  const reasonOf = (r: { json?: { hookSpecificOutput: Record<string, string> } }) => {
    expect(r.json?.hookSpecificOutput.permissionDecision).toBe("deny");
    return r.json!.hookSpecificOutput.permissionDecisionReason!;
  };

  test("the recorded harmless command: no decision, no log", async () => {
    const { ctx, env } = project();
    expect(await hook(claudeCode, PS, env)).toEqual({ code: 0, stdout: "", json: undefined, stderr: "" });
    expect(logEntries(ctx)).toEqual([]);
  });

  test("an ack rule stops the command, and the log names the tool", async () => {
    const { ctx, env } = project();
    const r = await hook(claudeCode, psInput("zfs destroy tank/old"), env);
    expect(reasonOf(r)).toContain("# ack:zfs-destroy <reason");
    expect(logEntries(ctx)).toMatchObject([
      { event: "denied", tool: "PowerShell", rules: ["zfs-destroy"], session: PS.session_id, cwd: PS.cwd, command: "zfs destroy tank/old" },
    ]);
  });

  test("a Bash entry in the log names Bash", async () => {
    const { ctx, env } = project();
    await hook(claudeCode, claudeInput("reboot"), env);
    expect(logEntries(ctx)).toMatchObject([{ tool: "Bash" }]);
  });

  test.each([["LF", "\n"], ["CRLF", "\r\n"]])("an ack line ending in %s lets it run and is logged", async (_name, eol) => {
    const { ctx, env } = project();
    const r = await hook(claudeCode, psInput(`# ack:zfs-destroy the user approved deleting tank/old${eol}zfs destroy tank/old`), env);
    expect(r).toEqual({ code: 0, stdout: "", json: undefined, stderr: "" });
    expect(logEntries(ctx)).toMatchObject([
      { event: "acked", tool: "PowerShell", rules: ["zfs-destroy"], acks: { "zfs-destroy": "the user approved deleting tank/old" } },
    ]);
  });

  test("a block cannot be acknowledged", async () => {
    const { ctx, env } = project();
    const r = await hook(claudeCode, psInput("# ack:rm-rf-root,rm-r the user approved exactly this\r\nrm -rf /"), env);
    expect(reasonOf(r)).toContain("[rm-rf-root] blocked");
    expect(logEntries(ctx)).toMatchObject([{ event: "blocked", tool: "PowerShell" }]);
  });

  test("`commands` find the PowerShell forms", async () => {
    const { env } = project([{ id: "publish", commands: ["git push"], why: "Leaves this machine." }]);
    const r = await hook(claudeCode, psInput('& "C:\\Program Files\\Git\\cmd\\git.exe" Push'), env);
    expect(reasonOf(r)).toContain("[publish]");
  });

  test("a here-string holding a rule word is checked", async () => {
    const { env } = project();
    reasonOf(await hook(claudeCode, psInput("$s = @'\r\nzfs destroy tank/old\r\n'@\r\nSet-Content notes.md $s"), env));
  });

  test("a text that is a safe heredoc for Bash is checked whole", async () => {
    const { env } = project();
    const command = "cat > notes.md <<'EOF'\nzfs destroy tank/old\nEOF";
    expect((await hook(claudeCode, claudeInput(command), env)).stdout).toBe("");
    expect(reasonOf(await hook(claudeCode, psInput(command), env))).toContain("[zfs-destroy]");
  });

  test("the handler is told the tool", async () => {
    const { env } = project([{ ...RULES[1], action: "damage" }], { handlers: { damage: { type: "http", url: "https://judge.example/a" } } });
    const seen: Context[] = [];
    const allow: Assess = async (_name, _h, _rules, _command, _text, _acks, c) => {
      seen.push(c);
      return { decision: "allow", reason: "a test VM" } satisfies Verdict;
    };
    await hook(claudeCode, psInput("reboot"), env, allow);
    expect(seen.map((c) => c.tool)).toEqual(["PowerShell"]);
  });

  test("a broken file: the same notices as for Bash", async () => {
    const { ctx, env } = project();
    const path = writeConfig(ctx, "{broken", "local");
    // a command that goes on: the user's notice and the agent's context
    const passed = await hook(claudeCode, psInput("Write-Output ps-hello"), env);
    expectContext(notice(passed), path);
    expect(passed.stdout).toBe((await hook(claudeCode, claudeInput("ls"), env)).stdout);
    // a refusal: the notice for the user, and in the reason
    const denied = notice(await hook(claudeCode, psInput("reboot"), env));
    expect(denied.systemMessage).toContain(path);
    expect(denied.hookSpecificOutput!.permissionDecisionReason).toContain(denied.systemMessage!);
    expect(denied).toEqual(notice(await hook(claudeCode, claudeInput("reboot"), env)));
  });

  test("another tool is left alone", async () => {
    const { env } = project();
    expect((await hook(claudeCode, psInput("reboot", { tool_name: "Read" }), env)).stdout).toBe("");
  });
});

// k45: the Monitor tool of Claude Code runs `tool_input.command` in Bash. A matcher that names
// Monitor gets tool_name `Monitor`; thinktwice treats it as Bash, as Claude Code itself reports
// it to a `Bash` matcher. Input shape recorded on Claude Code 2.1.356, the command replaced.
describe("the Monitor tool (k45)", () => {
  const MON = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "pre-tool-use.monitor.json"), "utf8")) as Record<string, unknown>;
  const monInput = (command: string, extra: Record<string, unknown> = {}) => ({
    ...MON,
    tool_input: { ...(MON.tool_input as Record<string, unknown>), command },
    ...extra,
  });
  const reasonOf = (r: { json?: { hookSpecificOutput: Record<string, string> } }) => {
    expect(r.json?.hookSpecificOutput.permissionDecision).toBe("deny");
    return r.json!.hookSpecificOutput.permissionDecisionReason!;
  };

  test("the recorded harmless command: no decision, no log", async () => {
    const { ctx, env } = project();
    expect(MON.tool_name).toBe("Monitor");
    expect(await hook(claudeCode, MON, env)).toEqual({ code: 0, stdout: "", json: undefined, stderr: "" });
    expect(logEntries(ctx)).toEqual([]);
  });

  test("an ack rule stops the command, and the log says Bash", async () => {
    const { ctx, env } = project();
    const r = await hook(claudeCode, monInput("zfs destroy tank/old"), env);
    expect(reasonOf(r)).toContain("# ack:zfs-destroy <reason");
    expect(logEntries(ctx)).toMatchObject([
      { event: "denied", tool: "Bash", rules: ["zfs-destroy"], session: MON.session_id, cwd: MON.cwd, command: "zfs destroy tank/old" },
    ]);
  });

  test("an ack line lets it run and is logged", async () => {
    const { ctx, env } = project();
    const r = await hook(claudeCode, monInput("# ack:zfs-destroy the user approved deleting tank/old\nzfs destroy tank/old"), env);
    expect(r).toEqual({ code: 0, stdout: "", json: undefined, stderr: "" });
    expect(logEntries(ctx)).toMatchObject([
      { event: "acked", tool: "Bash", rules: ["zfs-destroy"], acks: { "zfs-destroy": "the user approved deleting tank/old" } },
    ]);
  });

  test("a block cannot be acknowledged", async () => {
    const { ctx, env } = project();
    const r = await hook(claudeCode, monInput("# ack:rm-rf-root,rm-r the user approved exactly this\nrm -rf /"), env);
    expect(reasonOf(r)).toContain("[rm-rf-root] blocked");
    expect(logEntries(ctx)).toMatchObject([{ event: "blocked", tool: "Bash" }]);
  });

  test("Bash syntax: the body of a safe heredoc is data, the same words outside one are checked", async () => {
    const { env } = project();
    const heredoc = "cat > notes.md <<'EOF'\nzfs destroy tank/old\nEOF";
    expect((await hook(claudeCode, monInput(heredoc), env)).stdout).toBe("");
    expect(reasonOf(await hook(claudeCode, monInput(`${heredoc}\nzfs destroy tank/old`), env))).toContain("[zfs-destroy]");
  });

  test("the handler's payload says Bash", async () => {
    const bodies: Record<string, unknown>[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        bodies.push((await req.json()) as Record<string, unknown>);
        return Response.json({ decision: "deny", reason: "no" });
      },
    });
    try {
      const { env } = project([{ ...RULES[1], action: "damage" }], {
        handlers: { damage: { type: "http", url: `http://127.0.0.1:${server.port}/`, cache: 0 } },
      });
      reasonOf(await hook(claudeCode, monInput("reboot"), env, callHandler));
      expect(bodies.map((b) => [b.tool, b.command])).toEqual([["Bash", "reboot"]]);
    } finally {
      server.stop(true);
    }
  });

  test("the ws source has no command: no decision, no log", async () => {
    const { ctx, env } = project();
    const ws = { ...MON, tool_input: { description: "reboot events", timeout_ms: 20000, ws: { url: "wss://example.invalid/reboot" } } };
    expect(await hook(claudeCode, ws, env)).toEqual({ code: 0, stdout: "", json: undefined, stderr: "" });
    expect(logEntries(ctx)).toEqual([]);
  });

  test.each(["monitor", "MonitorTask", "shell", "exec_command"])("an unknown tool name %j stays no decision, on both hosts", async (tool) => {
    const { ctx, env } = project();
    const nothing = { code: 0, stdout: "", json: undefined, stderr: "" };
    expect(await hook(claudeCode, monInput("reboot", { tool_name: tool }), env)).toEqual(nothing);
    expect(await hook(codex, { ...codexInput("reboot", ctx.project), tool_name: tool }, env)).toEqual(nothing);
    expect(logEntries(ctx)).toEqual([]);
  });
});

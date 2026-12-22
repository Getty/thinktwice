// hooks/hooks.json (k39): the guard on Bash blocks when the hook itself fails
// ("onFailure": "block"), and therefore never installs Bun (run-ready): with `run`, a failed
// download would block every command. `ensure`, which may fail, installs next to it and at
// session start.
//
// The behaviour is run with the lines of the file, `${CLAUDE_PLUGIN_ROOT}` replaced, under
// `sh -c`, the way a host runs a hook in shell form. Not on Windows: .github/scripts/hook-line.ts
// runs the line there. A host reads exit 0 as "no verdict unless stdout says one", exit 2 as
// the hook's own block, and any other exit as a failed hook, which "onFailure" decides.
//
// No run downloads Bun, see test/lib/hook-lines.ts.

import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { Context } from "../src/types.ts";
import { context, tmp, tree } from "./lib/helper.ts";
import {
  expectReadyRuntime,
  type Hook,
  lineEnv,
  readHooks,
  REAL_GETTY_HOME,
  ROOT,
  spawn,
  status,
  WIN,
} from "./lib/hook-lines.ts";

const starter = (args: string) => `. "\${CLAUDE_PLUGIN_ROOT}/bootstrap/getty-bun.cmd" ${args}; exit $LASTEXITCODE`;
const GUARD = { type: "command", command: starter("run-ready dist/hook.js claude-code"), timeout: 600, onFailure: "block" };
const ENSURE = { type: "command", command: starter("ensure"), timeout: 600, onFailure: "continue" };

const HOOKS = readHooks("hooks.json");

const MATCHER = "Bash|PowerShell|Monitor";
const onShell = (HOOKS.PreToolUse ?? []).filter((m) => m.matcher === MATCHER).flatMap((m) => m.hooks);
const onSessionStart = (HOOKS.SessionStart ?? []).flatMap((m) => m.hooks);

describe("hooks/hooks.json", () => {
  test("PreToolUse on Bash, PowerShell (k42) and Monitor (k45): one group, so no call is checked twice", () => {
    expect((HOOKS.PreToolUse ?? []).map((m) => m.matcher)).toStrictEqual([MATCHER]);
  });

  test("PreToolUse: the blocking guard with run-ready, and ensure that may fail", () => {
    const byCommand = (a: Hook, b: Hook) => a.command.localeCompare(b.command);
    expect([...onShell].sort(byCommand)).toStrictEqual([GUARD, ENSURE].sort(byCommand));
  });

  test("SessionStart: the same ensure, which may fail", () => {
    expect(onSessionStart).toStrictEqual([ENSURE]);
  });
});

/** The line in the file that starts the hook entry. */
// Any PreToolUse group: the matcher has its own test.
function guardLine(): string {
  const found = (HOOKS.PreToolUse ?? []).flatMap((m) => m.hooks).filter((h) => h.command.includes("dist/hook.js"));
  expect(found.length, "PreToolUse hooks that start dist/hook.js").toBe(1);
  return found[0]!.command;
}

/** The ensure line of SessionStart. */
function ensureLine(): string {
  const found = onSessionStart.filter((h) => / ensure;/.test(h.command));
  expect(found.length, "ensure hooks on SessionStart").toBe(1);
  return found[0]!.command;
}

/** One hook line under `sh -c`, with `command` as the command of the recorded payload of `tool`. */
function runLine(line: string, gettyHome: string, pluginRoot: string = ROOT, command = "rm -rf /", tool: "bash" | "powershell" | "monitor" = "bash") {
  const ctx = context();
  const recorded = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", `pre-tool-use.${tool}.json`), "utf8")) as Record<string, unknown>;
  const payload = JSON.stringify({ ...recorded, cwd: ctx.project, tool_input: { command } });
  const env = lineEnv(ctx, gettyHome, { CLAUDE_PLUGIN_ROOT: pluginRoot, CLAUDE_PROJECT_DIR: ctx.project });
  return spawn(["sh", "-c", line.replaceAll("${CLAUDE_PLUGIN_ROOT}", pluginRoot)], env, ctx.project, payload);
}

/** A failed hook for the host: neither a pass (0) nor the hook's own block (2), no answer on stdout. */
function expectFailedHook(r: { code: number; stdout: string; stderr: string }): void {
  expect(r.code, r.stderr).not.toBe(0);
  expect(r.code, r.stderr).not.toBe(2);
  expect(r.stdout).toBe("");
}

describe.skipIf(WIN)("the lines of hooks/hooks.json under sh -c", () => {
  test("guard, Bun not installed yet: the command passes unchecked, nothing is installed", async () => {
    const gettyHome = tmp();
    const r = await runLine(guardLine(), gettyHome);
    expect([r.code, r.stdout], r.stderr).toEqual([0, ""]);
    expect(r.stderr).toContain("run-ready skipped dist/hook.js");
    expect(readdirSync(gettyHome)).toEqual([]);
  });

  test("guard, damaged slot: a failed hook", async () => {
    const gettyHome = tmp();
    const { slot } = await status(gettyHome);
    expect(slot.startsWith(gettyHome + "/")).toBe(true);
    mkdirSync(slot, { recursive: true });
    const r = await runLine(guardLine(), gettyHome);
    expectFailedHook(r);
    expect(r.stderr).toContain("does not match the pin");
    expect(existsSync(join(slot, "bin"))).toBe(false);
  });

  test("guard, the entry crashes: a failed hook", async () => {
    await expectReadyRuntime();
    const plugin = tree({ "dist/hook.js": 'throw new Error("broken-entry-marker");\n' });
    cpSync(join(ROOT, "bootstrap"), join(plugin, "bootstrap"), { recursive: true });
    const r = await runLine(guardLine(), REAL_GETTY_HOME, plugin);
    expectFailedHook(r);
    expect(r.stderr).toContain("broken-entry-marker");
  });

  test("guard, a sound run: rm -rf / is denied", async () => {
    await expectReadyRuntime();
    const r = await runLine(guardLine(), REAL_GETTY_HOME);
    expect([r.code, r.stderr]).toEqual([0, ""]);
    const out = JSON.parse(r.stdout) as { hookSpecificOutput: Record<string, string> };
    expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain("[rm-root]");
  });

  // k42; runs the committed dist/, so green only after a build.
  test("guard, a PowerShell payload: rm -rf / is denied", async () => {
    await expectReadyRuntime();
    const r = await runLine(guardLine(), REAL_GETTY_HOME, ROOT, "rm -rf /", "powershell");
    expect([r.code, r.stderr]).toEqual([0, ""]);
    expect(r.stdout, "the guard said nothing: the command passed").not.toBe("");
    const out = JSON.parse(r.stdout) as { hookSpecificOutput: Record<string, string> };
    expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain("[rm-root]");
  });

  // k45; runs the committed dist/, so green only after a build.
  test("guard, a Monitor payload: rm -rf / is denied", async () => {
    await expectReadyRuntime();
    const r = await runLine(guardLine(), REAL_GETTY_HOME, ROOT, "rm -rf /", "monitor");
    expect([r.code, r.stderr]).toEqual([0, ""]);
    expect(r.stdout, "the guard said nothing: the command passed").not.toBe("");
    const out = JSON.parse(r.stdout) as { hookSpecificOutput: Record<string, string> };
    expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain("[rm-root]");
  });

  // The stdout of a SessionStart hook goes into the model's context.
  test("ensure, Bun installed: exit 0, nothing on stdout", async () => {
    await expectReadyRuntime();
    const r = await runLine(ensureLine(), REAL_GETTY_HOME);
    expect([r.code, r.stdout], r.stderr).toEqual([0, ""]);
  });
});

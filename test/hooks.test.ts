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
// No run downloads Bun: GETTY_BUN_MIRROR points where nothing listens. The ready runtime is
// the one in GETTY_HOME, else ~/.getty, as for test/entry.test.ts.

import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import type { Context } from "../src/types.ts";
import { context, tmp, tree } from "./lib/helper.ts";

const ROOT = dirname(import.meta.dir);
const WIN = process.platform === "win32";

const starter = (args: string) => `. "\${CLAUDE_PLUGIN_ROOT}/bootstrap/getty-bun.cmd" ${args}; exit $LASTEXITCODE`;
const GUARD = { type: "command", command: starter("run-ready dist/hook.js claude-code"), timeout: 600, onFailure: "block" };
const ENSURE = { type: "command", command: starter("ensure"), timeout: 600, onFailure: "continue" };

interface Hook {
  type: string;
  command: string;
  timeout?: number;
  onFailure?: string;
  async?: boolean;
}
interface Matcher {
  matcher?: string;
  hooks: Hook[];
}
const HOOKS = (JSON.parse(readFileSync(join(ROOT, "hooks", "hooks.json"), "utf8")) as { hooks: Record<string, Matcher[] | undefined> }).hooks;

const onBash = (HOOKS.PreToolUse ?? []).filter((m) => m.matcher === "Bash").flatMap((m) => m.hooks);
const onSessionStart = (HOOKS.SessionStart ?? []).flatMap((m) => m.hooks);

describe("hooks/hooks.json", () => {
  test("PreToolUse on Bash: the blocking guard with run-ready, and ensure that may fail", () => {
    const byCommand = (a: Hook, b: Hook) => a.command.localeCompare(b.command);
    expect([...onBash].sort(byCommand)).toStrictEqual([GUARD, ENSURE].sort(byCommand));
  });

  test("SessionStart: the same ensure, which may fail", () => {
    expect(onSessionStart).toStrictEqual([ENSURE]);
  });
});

/** The line in the file that starts the hook entry. */
function guardLine(): string {
  const found = onBash.filter((h) => h.command.includes("dist/hook.js"));
  expect(found.length, "hooks on Bash that start dist/hook.js").toBe(1);
  return found[0]!.command;
}

/** The ensure line of SessionStart. */
function ensureLine(): string {
  const found = onSessionStart.filter((h) => / ensure;/.test(h.command));
  expect(found.length, "ensure hooks on SessionStart").toBe(1);
  return found[0]!.command;
}

const REAL_GETTY_HOME = process.env.GETTY_HOME || join(homedir(), ".getty");

function hookEnv(ctx: Context, gettyHome: string, pluginRoot: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    ...ctx.env,
    GETTY_HOME: gettyHome,
    GETTY_BUN_MIRROR: "http://127.0.0.1:9",
    CLAUDE_PLUGIN_ROOT: pluginRoot,
    CLAUDE_PROJECT_DIR: ctx.project,
    THINKTWICE_CONFIG: join(ROOT, "examples", "thinktwice.json"),
  };
}

async function spawn(argv: string[], env: Record<string, string>, cwd: string, input: string) {
  const proc = Bun.spawn(argv, {
    cwd,
    env,
    stdin: new TextEncoder().encode(input),
    stdout: "pipe",
    stderr: "pipe",
    timeout: 20_000,
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, stdout, stderr };
}

/** One hook line under `sh -c`, with `command` as the Bash command of the recorded payload. */
function runLine(line: string, gettyHome: string, pluginRoot: string = ROOT, command = "rm -rf /") {
  const ctx = context();
  const recorded = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "pre-tool-use.bash.json"), "utf8")) as Record<string, unknown>;
  const payload = JSON.stringify({ ...recorded, cwd: ctx.project, tool_input: { command } });
  return spawn(["sh", "-c", line.replaceAll("${CLAUDE_PLUGIN_ROOT}", pluginRoot)], hookEnv(ctx, gettyHome, pluginRoot), ctx.project, payload);
}

/** What `getty-bun.sh status` says about the slot under `gettyHome`; it writes nothing. */
async function status(gettyHome: string): Promise<{ slot: string; state: string }> {
  const ctx = context();
  const r = await spawn(["sh", join(ROOT, "bootstrap", "getty-bun.sh"), "status"], hookEnv(ctx, gettyHome, ROOT), ctx.project, "");
  expect([r.code, r.stderr]).toEqual([0, ""]);
  return JSON.parse(r.stdout) as { slot: string; state: string };
}

/** A failed hook for the host: neither a pass (0) nor the hook's own block (2), no answer on stdout. */
function expectFailedHook(r: { code: number; stdout: string; stderr: string }): void {
  expect(r.code, r.stderr).not.toBe(0);
  expect(r.code, r.stderr).not.toBe(2);
  expect(r.stdout).toBe("");
}

async function expectReadyRuntime(): Promise<void> {
  expect((await status(REAL_GETTY_HOME)).state, `runtime under ${REAL_GETTY_HOME}`).toBe("ready");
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

  // The stdout of a SessionStart hook goes into the model's context.
  test("ensure, Bun installed: exit 0, nothing on stdout", async () => {
    await expectReadyRuntime();
    const r = await runLine(ensureLine(), REAL_GETTY_HOME);
    expect([r.code, r.stdout], r.stderr).toEqual([0, ""]);
  });
});

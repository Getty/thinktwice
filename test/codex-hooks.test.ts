// The Codex side of the plugin (k7): .codex-plugin/plugin.json and hooks/codex-hooks.json.
//
// The guard does not rely on "onFailure": Codex 0.153.4 ignores it, and from 0.173 on a trust
// error counts as a failed hook. Exit 2 blocks on every version, but only with something on
// stderr: exit 2 and a silent stderr is a failed hook, and the command runs. So the POSIX line
// of the guard writes its own line before it exits 2.
//
// The behaviour is run with the lines of the file under `sh -c`, PLUGIN_ROOT in the
// environment. Not on Windows. No run downloads Bun, see test/lib/hook-lines.ts.

import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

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

const FAILED = "thinktwice: the check itself failed, so the command was not run";

const posix = (args: string) => `sh "\${PLUGIN_ROOT}/bootstrap/getty-bun.sh" ${args}`;
const windows = (args: string) =>
  `powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "\${PLUGIN_ROOT}\\bootstrap\\getty-bun.ps1" ${args}`;
const GUARD = {
  type: "command",
  command: `${posix("run-ready dist/hook.js codex")} || { echo '${FAILED}' >&2; exit 2; }`,
  commandWindows: windows("run-ready dist/hook.js codex"),
  timeout: 600,
};
const ENSURE = { type: "command", command: posix("ensure"), commandWindows: windows("ensure"), timeout: 600 };

// Read in each test, so a missing file fails the tests that need it and no other.
const events = () => readHooks("codex-hooks.json");
const onBash = () => (events().PreToolUse ?? []).filter((m) => m.matcher === "Bash").flatMap((m) => m.hooks);
const onSessionStart = () => (events().SessionStart ?? []).flatMap((m) => m.hooks);

function only(hooks: Hook[], part: string, what: string): string {
  const found = hooks.filter((h) => h.command.includes(part));
  expect(found.length, what).toBe(1);
  return found[0]!.command;
}
const guardLine = () => only(onBash(), "dist/hook.js", "hooks on Bash that start dist/hook.js");
const ensureLine = () => only(onSessionStart(), " ensure", "ensure hooks on SessionStart");

describe(".codex-plugin/plugin.json", () => {
  const read = (path: string) => JSON.parse(readFileSync(join(ROOT, path), "utf8")) as Record<string, unknown>;

  test("name, version of package.json, description, licence, skills and hooks", () => {
    const manifest = read(".codex-plugin/plugin.json");
    expect(manifest).toMatchObject({
      name: "thinktwice",
      version: read("package.json").version,
      license: "Artistic-2.0",
      skills: "./skills/",
      hooks: "./hooks/codex-hooks.json",
    });
    expect(typeof manifest.description).toBe("string");
    expect(manifest.description).not.toBe("");
  });

  test("the skills and hooks paths exist", () => {
    const manifest = read(".codex-plugin/plugin.json") as { skills: string; hooks: string };
    expect(statSync(join(ROOT, manifest.skills)).isDirectory()).toBe(true);
    expect(statSync(join(ROOT, manifest.hooks)).isFile()).toBe(true);
  });
});

describe("hooks/codex-hooks.json", () => {
  test("no other events, and PreToolUse on Bash only", () => {
    expect(Object.keys(events()).sort()).toEqual(["PreToolUse", "SessionStart"]);
    expect((events().PreToolUse ?? []).map((m) => m.matcher)).toEqual(["Bash"]);
  });

  test("PreToolUse on Bash: the guard with run-ready, and ensure beside it", () => {
    const byCommand = (a: Hook, b: Hook) => a.command.localeCompare(b.command);
    expect([...onBash()].sort(byCommand)).toStrictEqual([GUARD, ENSURE].sort(byCommand));
  });

  test("SessionStart: the same ensure", () => {
    expect(onSessionStart()).toStrictEqual([ENSURE]);
  });
});

/** One hook line under `sh -c`, with `command` as the Bash command of a Codex payload. */
function runLine(line: string, gettyHome: string, pluginRoot: string = ROOT, command = "rm -rf /") {
  const ctx = context();
  const payload = JSON.stringify({
    hook_event_name: "PreToolUse",
    session_id: "019a-codex-session",
    turn_id: "t",
    cwd: ctx.project,
    tool_name: "Bash",
    tool_input: { command },
  });
  const env = lineEnv(ctx, gettyHome, { PLUGIN_ROOT: pluginRoot, CODEX_HOME: join(ctx.home, ".codex") });
  return spawn(["sh", "-c", line], env, ctx.project, payload);
}

/** Exit 2 with a reason on stderr: Codex blocks the command. */
function expectBlocked(r: { code: number; stdout: string; stderr: string }): void {
  expect([r.code, r.stdout], r.stderr).toEqual([2, ""]);
  expect(r.stderr).toContain(FAILED);
}

/** A plugin with the real starters and `source` as its hook entry. */
function pluginWithEntry(source: string): string {
  const plugin = tree({ "dist/hook.js": source });
  cpSync(join(ROOT, "bootstrap"), join(plugin, "bootstrap"), { recursive: true });
  return plugin;
}

describe.skipIf(WIN)("the lines of hooks/codex-hooks.json under sh -c", () => {
  test("guard, a sound run: rm -rf / is denied", async () => {
    await expectReadyRuntime();
    const r = await runLine(guardLine(), REAL_GETTY_HOME);
    expect([r.code, r.stderr]).toEqual([0, ""]);
    const out = JSON.parse(r.stdout) as { hookSpecificOutput: Record<string, string> };
    expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain("[rm-root]");
  });

  test("guard, a harmless command: exit 0, nothing on stdout", async () => {
    await expectReadyRuntime();
    const r = await runLine(guardLine(), REAL_GETTY_HOME, ROOT, "ls -la");
    expect([r.code, r.stdout], r.stderr).toEqual([0, ""]);
  });

  test("guard, Bun not installed yet: the command passes unchecked, nothing is installed", async () => {
    const gettyHome = tmp();
    const r = await runLine(guardLine(), gettyHome);
    expect([r.code, r.stdout], r.stderr).toEqual([0, ""]);
    expect(r.stderr).toContain("run-ready skipped dist/hook.js");
    expect(readdirSync(gettyHome)).toEqual([]);
  });

  test("guard, damaged slot: blocked", async () => {
    const gettyHome = tmp();
    const { slot } = await status(gettyHome);
    expect(slot.startsWith(gettyHome + "/")).toBe(true);
    mkdirSync(slot, { recursive: true });
    const r = await runLine(guardLine(), gettyHome);
    expectBlocked(r);
    expect(r.stderr).toContain("does not match the pin");
    expect(existsSync(join(slot, "bin"))).toBe(false);
  });

  test("guard, the entry crashes: blocked", async () => {
    await expectReadyRuntime();
    const plugin = pluginWithEntry('throw new Error("broken-entry-marker");\n');
    const r = await runLine(guardLine(), REAL_GETTY_HOME, plugin);
    expectBlocked(r);
    expect(r.stderr).toContain("broken-entry-marker");
  });

  test("guard, the entry exits 1 without a word: blocked, with a reason on stderr", async () => {
    await expectReadyRuntime();
    const r = await runLine(guardLine(), REAL_GETTY_HOME, pluginWithEntry("process.exit(1);\n"));
    expectBlocked(r);
  });

  test("ensure, Bun installed: exit 0, nothing on stdout", async () => {
    await expectReadyRuntime();
    const r = await runLine(ensureLine(), REAL_GETTY_HOME);
    expect([r.code, r.stdout], r.stderr).toEqual([0, ""]);
  });
});

// The entry itself exits 2 for codex, without the "|| exit 2" of the POSIX line. That does not
// reach Windows: commandWindows runs under PowerShell -Command, which makes the 2 a 1, so a
// failing hook does not block there. This runs the committed dist/, on the Bun of this test
// run: build after a change under src/.
describe("dist/hook.js on input it cannot read", () => {
  async function run(host: string) {
    const ctx = context();
    const argv = [process.execPath, join(ROOT, "dist", "hook.js"), host];
    return spawn(argv, lineEnv(ctx, REAL_GETTY_HOME), ctx.project, "not json");
  }

  test("codex: exit 2, the reason on stderr, nothing on stdout", async () => {
    const r = await run("codex");
    expect([r.code, r.stdout], r.stderr).toEqual([2, ""]);
    expect(r.stderr).toContain("agent-bun-runtime: ");
  });

  test("claude-code: still exit 1", async () => {
    const r = await run("claude-code");
    expect([r.code, r.stdout], r.stderr).toEqual([1, ""]);
    expect(r.stderr).toContain("agent-bun-runtime: ");
  });
});

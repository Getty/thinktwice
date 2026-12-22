// The bundled entries in dist/, started the way the plugin starts them, on the pinned Bun:
// through getty-bun.sh (Linux, macOS), and on Windows through getty-bun.cmd, once under
// cmd.exe and once under PowerShell, there in the dot form of the hook lines of
// hooks/hooks.json, but with `run`. Tests what is committed, so run `bun run build` first
// after a change under src/.
//
// Windows: only the CI job on a Windows runner runs the three getty-bun.cmd suites; everywhere
// else they show as skipped. The sh suite does not run on Windows on purpose; the way through
// Git Bash is checked by .github/scripts/hook-line.ts.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { VERSION } from "../src/version.ts";
import type { Context } from "../src/types.ts";
import { context, writeConfig } from "./lib/helper.ts";

const ROOT = dirname(import.meta.dir);
const EXAMPLES = join(ROOT, "examples", "thinktwice.json");
const RECORDED = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "pre-tool-use.bash.json"), "utf8")) as Record<string, unknown>;

const WIN = process.platform === "win32";
const CMD = join(ROOT, "bootstrap", "getty-bun.cmd");
const SH = join(ROOT, "bootstrap", "getty-bun.sh");

// What a child needs of the system on Windows: the starter finds powershell.exe through
// SystemRoot and its architecture through PROCESSOR_*, cmd.exe is ComSpec, PATHEXT and PATH
// find the rest. Nothing of the user's own profile, nothing else of the parent's environment.
const WINDOWS_SYSTEM = [
  "SystemRoot", "SystemDrive", "windir", "ComSpec", "PATHEXT", "PATH", "PSModulePath", "OS",
  "PROCESSOR_ARCHITECTURE", "PROCESSOR_ARCHITEW6432", "NUMBER_OF_PROCESSORS",
  "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "ProgramData", "CommonProgramFiles", "ALLUSERSPROFILE",
  "TEMP", "TMP", "USERNAME", "COMPUTERNAME",
];

function baseEnv(ctx: Context): Record<string, string> {
  const gettyHome = process.env.GETTY_HOME || join(homedir(), ".getty");
  if (!WIN) return { PATH: process.env.PATH ?? "/usr/bin:/bin", GETTY_HOME: gettyHome };
  const env: Record<string, string> = {};
  for (const name of WINDOWS_SYSTEM) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  // The test's own profile: HOME is what config.ts reads first, USERPROFILE and the state
  // under LOCALAPPDATA are what a Windows hook would have. GETTY_HOME stays the developer's
  // runtime, so the starter finds the pinned Bun there (GETTY_HOME if set, else the real
  // homedir()\.getty, where the CI job has the cached slot; the job sets no GETTY_HOME).
  return {
    ...env,
    GETTY_HOME: gettyHome,
    USERPROFILE: ctx.home,
    APPDATA: join(ctx.home, "AppData", "Roaming"),
    LOCALAPPDATA: join(ctx.home, "AppData", "Local"),
  };
}

async function start(argv: string[], input: string, env: Record<string, string> = {}) {
  const ctx = context();
  const proc = Bun.spawn(argv, {
    cwd: ctx.project,
    stdin: new TextEncoder().encode(input),
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...baseEnv(ctx),
      ...ctx.env,
      CLAUDE_PROJECT_DIR: ctx.project,
      THINKTWICE_CONFIG: EXAMPLES,
      ...env,
    },
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  // cmd.exe and PowerShell end lines with CRLF; what the entries wrote is LF.
  const lf = (text: string) => (WIN ? text.replaceAll("\r\n", "\n") : text);
  return { code, stdout: lf(stdout), stderr: lf(stderr) };
}

/** The command line that runs `entry` with `args` on the pinned Bun, started one way. */
type Launch = (entry: string, args: string[]) => string[];

const viaSh: Launch = (entry, args) => ["sh", SH, "run", entry, ...args];
// cmd /c: the batch part of getty-bun.cmd, which starts getty-bun.ps1 under Windows PowerShell 5.1.
const viaCmd: Launch = (entry, args) => ["cmd.exe", "/d", "/c", CMD, "run", entry, ...args];
// The dot form of the hook lines of hooks/hooks.json under a PowerShell hook shell, with `run`
// (the PreToolUse line itself uses `run-ready`): the dot runs getty-bun.cmd through cmd.exe,
// and the exit code is the entry's (2 included).
const viaPowerShell = (exe: string): Launch => (entry, args) => [
  exe, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
  `. '${CMD}' run ${entry} ${args.join(" ")}; exit $LASTEXITCODE`,
];

const claude = (command: string) => ({ ...RECORDED, tool_input: { command } });
const codex = (command: string) => ({ hook_event_name: "PreToolUse", session_id: "s", turn_id: "t", cwd: "/", tool_name: "Bash", tool_input: { command } });

function cases(launch: Launch, cli: (args: string[]) => string[], cliName: string): void {
  const hook = (host: string, input: unknown, env: Record<string, string> = {}) =>
    start(launch("dist/hook.js", [host]), JSON.stringify(input), env);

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
    // k37: the agent gets the notice too, as additionalContext. This test runs the committed dist/:
    // it fails when dist/hook.js was not rebuilt from src/handler.ts.
    const notice = JSON.parse(open.stdout) as { systemMessage: string; hookSpecificOutput?: { hookEventName: string; additionalContext?: string; permissionDecision?: string } };
    expect(Object.keys(notice).sort()).toEqual(["hookSpecificOutput", "systemMessage"]);
    expect(notice.hookSpecificOutput!.hookEventName).toBe("PreToolUse");
    expect(notice.hookSpecificOutput!.permissionDecision).toBeUndefined();
    expect(notice.hookSpecificOutput!.additionalContext).toStartWith(notice.systemMessage);
    expect(notice.hookSpecificOutput!.additionalContext).toMatch(/unless the user asks/i);
    expect(notice.systemMessage).toContain(path);
    expect(notice.systemMessage).toMatch(/skipped/i);
    expect(notice.systemMessage).toMatch(/fix/i);
    const closed = await hook("claude-code", claude("ls"), { THINKTWICE_CONFIG: path, THINKTWICE_ON_FAILURE: "closed" });
    expect([closed.code, closed.stdout]).toEqual([2, ""]);
    expect(closed.stderr).toContain(path);
  });

  test.skipIf(WIN)("a stdio MCP handler gets the user's NODE_PATH and BUN_OPTIONS, no GETTY_BUN_*", async () => {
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

  // Two starts through the launcher: about 3.5 s under PowerShell 7 alone, more than the default 5 s in a full run.
  test(cliName, async () => {
    expect(await start(cli(["--version"]), "")).toEqual({ code: 0, stdout: `thinktwice ${VERSION}\n`, stderr: "" });
    expect(await start(cli(["selftest"]), "")).toEqual({ code: 0, stdout: "thinktwice: 11 rules, all examples hold\n", stderr: "" });
  }, 30_000);
}

// bin/thinktwice is a sh script: its own test (the command the plugin puts on PATH) stays on sh.
describe.skipIf(WIN)("dist/ through getty-bun.sh", () => {
  cases(viaSh, (args) => ["sh", join(ROOT, "bin", "thinktwice"), ...args], "bin/thinktwice runs dist/cli.js");
});

const POWERSHELL = WIN ? Bun.which("powershell.exe") : null;
const PWSH = WIN ? Bun.which("pwsh.exe") : null;

describe.skipIf(!WIN)("dist/ through getty-bun.cmd under cmd.exe (Windows only)", () => {
  cases(viaCmd, (args) => viaCmd("dist/cli.js", args), "dist/cli.js runs: --version, selftest");
});

describe.skipIf(!WIN)("dist/ through getty-bun.cmd under Windows PowerShell (Windows only)", () => {
  cases(viaPowerShell(POWERSHELL ?? "powershell.exe"), (args) => viaPowerShell(POWERSHELL ?? "powershell.exe")("dist/cli.js", args), "dist/cli.js runs: --version, selftest");
});

// PowerShell 7 is on every Windows runner the job uses; missing there is a failure, not a skip.
describe.skipIf(!WIN)("dist/ through getty-bun.cmd under PowerShell 7 (Windows only)", () => {
  if (PWSH === null) {
    test("pwsh.exe is on PATH", () => {
      throw new Error("pwsh.exe not found on PATH: install PowerShell 7 or drop this suite");
    });
  } else {
    cases(viaPowerShell(PWSH), (args) => viaPowerShell(PWSH)("dist/cli.js", args), "dist/cli.js runs: --version, selftest");
  }
});

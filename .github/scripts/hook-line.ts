// The hook lines of hooks/hooks.json (and, at the end, of hooks/codex-hooks.json), run the way Claude Code runs a hook in shell form
// (k13, k39): `${CLAUDE_PLUGIN_ROOT}` replaced by this checkout, which is exported too, as
// a host does; a PreToolUse payload recorded from Claude Code on stdin; a temporary HOME,
// USERPROFILE, project and state directory; the starter rules of examples/thinktwice.json.
//
// Hook shells: on Windows, Windows PowerShell 5.1, PowerShell 7 and Git Bash. Claude Code
// runs a shell-form hook under Git Bash and under PowerShell where Git Bash is missing
// (skill getty-bun-integration, claude-code.md); which PowerShell, and with which flags, is
// not documented, so both run. Elsewhere sh and bash, so that the script runs locally too.
// A shell that is missing is a failure, never a skip.
//
// Per shell, the guard line (`run-ready dist/hook.js`): `rm -rf /` is denied, as a Bash, a
// PowerShell and a Monitor command (exit 0, the deny on stdout, nothing on stderr); the
// recorded command (`pwd`) passes (exit 0, nothing on stdout or stderr); a broken
// configuration with THINKTWICE_ON_FAILURE=closed ends with exit 2, which under PowerShell
// only the line's `; exit $LASTEXITCODE` keeps; with an empty GETTY_HOME (Bun not installed
// yet) it exits 0 with nothing on stdout and installs nothing.
// The `ensure` line, the same on Bash|PowerShell|Monitor and on SessionStart: exit 0, nothing
// on stdout, with the runtime ready.
//
// The lines of hooks/codex-hooks.json, whose text test/codex-hooks.test.ts holds, run after
// that in the shells Codex may use: `command` under sh and bash, `commandWindows` under both
// PowerShells (not Git Bash). The guard denies `rm -rf /`; `ensure` exits 0 with nothing on
// stdout.
//
// GETTY_HOME is the runtime the starter's `ensure` installed (GETTY_HOME, else ~/.getty,
// read before HOME is replaced), and GETTY_BUN_MIRROR points where nothing listens, so no run
// downloads Bun. Exit 1 on any deviation, also when the lines in hooks/hooks.json are not the
// documented ones.
//
//   "$BUN" .github/scripts/hook-line.ts

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..", "..");
const IS_WIN = process.platform === "win32";

function fail(message: string): never {
  process.stderr.write(`hook-line: ${message}\n`);
  process.exit(1);
}

interface HookEntry {
  type: string;
  command: string;
}
const hooks = JSON.parse(readFileSync(join(ROOT, "hooks", "hooks.json"), "utf8")) as {
  hooks: Record<"PreToolUse" | "SessionStart", { matcher?: string; hooks: HookEntry[] }[]>;
};
const onShell = hooks.hooks.PreToolUse.filter((m) => m.matcher === "Bash|PowerShell|Monitor").flatMap((m) => m.hooks);
const onSessionStart = hooks.hooks.SessionStart.flatMap((m) => m.hooks);
// The Claude Code hook line of skill getty-bun-integration (claude-code.md, "Windows: the
// dot-sourced polyglot"), entry dist/hook.js with the host word claude-code. Another host
// word (codex) gives the same deny, so the runs below cannot tell; this comparison does.
const starter = (args: string) => `. "\${CLAUDE_PLUGIN_ROOT}/bootstrap/getty-bun.cmd" ${args}; exit $LASTEXITCODE`;
const GUARD = starter("run-ready dist/hook.js claude-code");
const ENSURE = starter("ensure");
function expectLines(where: string, found: HookEntry[], expected: string[]): void {
  const lines = found.map((h) => (h.type === "command" ? h.command : `(type ${h.type})`));
  if (JSON.stringify(lines) === JSON.stringify(expected)) return;
  fail(`the hook lines on ${where} in hooks/hooks.json are not the documented ones\n  found:    ${lines.join("\n            ")}\n  expected: ${expected.join("\n            ")}`);
}
expectLines("Bash|PowerShell|Monitor", onShell, [GUARD, ENSURE]);
expectLines("SessionStart", onSessionStart, [ENSURE]);
const inCheckout = (template: string) => template.replaceAll("${CLAUDE_PLUGIN_ROOT}", ROOT);
const codexHooks = JSON.parse(readFileSync(join(ROOT, "hooks", "codex-hooks.json"), "utf8")) as {
  hooks: { PreToolUse: { hooks: { command: string; commandWindows: string }[] }[] };
};
const [codexGuard, codexEnsure] = codexHooks.hooks.PreToolUse[0]!.hooks.map((h) =>
  (IS_WIN ? h.commandWindows : h.command).replaceAll("${PLUGIN_ROOT}", ROOT),
);
if (!codexGuard?.includes("dist/hook.js codex") || !codexEnsure?.includes(" ensure")) fail("hooks/codex-hooks.json: not the guard, then ensure");
const guard = inCheckout(GUARD);
const ensure = inCheckout(ENSURE);

/** Git for Windows' bash.exe, never the WSL launcher in System32. */
function gitBash(): string | null {
  const g = Bun.spawnSync({ cmd: ["git", "--exec-path"], stdout: "pipe", stderr: "ignore" });
  const candidates: string[] = [];
  if (g.exitCode === 0) {
    // <git>/mingw64/libexec/git-core -> <git>/bin/bash.exe
    const p = g.stdout.toString().trim();
    candidates.push(resolve(p, "..", "..", "..", "bin", "bash.exe"), resolve(p, "..", "..", "bin", "bash.exe"));
  }
  if (process.env.ProgramFiles) candidates.push(join(process.env.ProgramFiles, "Git", "bin", "bash.exe"));
  return candidates.find((c) => existsSync(c)) ?? null;
}

const powerShell = (bin: string, line: string) => [bin, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", line];
const posix = (bin: string, line: string) => [bin, "-c", line];
const shells: { name: string; bin: string | null; argv: (bin: string, line: string) => string[] }[] = IS_WIN
  ? [
      { name: "Windows PowerShell 5.1", bin: Bun.which("powershell"), argv: powerShell },
      { name: "PowerShell 7", bin: Bun.which("pwsh"), argv: powerShell },
      { name: "Git Bash", bin: gitBash(), argv: posix },
    ]
  : [
      { name: "sh", bin: Bun.which("sh"), argv: posix },
      { name: "bash", bin: Bun.which("bash"), argv: posix },
    ];

const gettyHome = process.env.GETTY_HOME || join(homedir(), ".getty");
const recorded = JSON.parse(readFileSync(join(ROOT, "test", "fixtures", "pre-tool-use.bash.json"), "utf8")) as Record<string, unknown>;
const tmp = mkdtempSync(join(tmpdir(), "thinktwice-hook-line-"));
const home = join(tmp, "home");
const project = join(tmp, "project");
for (const d of [home, project]) mkdirSync(d, { recursive: true });
const broken = join(tmp, "broken.json");
writeFileSync(broken, "{broken");

const env: Record<string, string | undefined> = {
  ...process.env,
  HOME: home,
  USERPROFILE: home,
  GETTY_HOME: gettyHome,
  GETTY_BUN_MIRROR: "http://127.0.0.1:9",
  CLAUDE_PLUGIN_ROOT: ROOT,
  PLUGIN_ROOT: ROOT,
  CLAUDE_PROJECT_DIR: project,
  THINKTWICE_CONFIG: join(ROOT, "examples", "thinktwice.json"),
  THINKTWICE_STATE: join(tmp, "state"),
};
for (const k of ["THINKTWICE_ON_FAILURE", "THINKTWICE_LOG", "THINKTWICE_MCP_FILES"]) delete env[k];

async function run(argv: string[], payload: unknown, extra: Record<string, string> = {}) {
  const proc = Bun.spawn(argv, {
    cwd: project,
    env: { ...env, ...extra },
    stdin: new TextEncoder().encode(JSON.stringify(payload)),
    stdout: "pipe",
    stderr: "pipe",
    timeout: 120_000,
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, stdout, stderr };
}

const payload = (command: string) => ({ ...recorded, cwd: project, tool_input: { command } });

let failed = false;
const show = (r: { code: number; stdout: string; stderr: string }) =>
  `exit ${r.code}, stdout ${JSON.stringify(r.stdout)}, stderr ${JSON.stringify(r.stderr)}`;
function check(shell: string, what: string, ok: boolean, r: { code: number; stdout: string; stderr: string }) {
  process.stdout.write(`${ok ? "ok  " : "FAIL"} ${shell}: ${what}${ok ? "" : `\n     ${show(r)}`}\n`);
  if (!ok) failed = true;
}

function denied(stdout: string): boolean {
  try {
    const out = JSON.parse(stdout) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
    return out.hookSpecificOutput?.permissionDecision === "deny" && (out.hookSpecificOutput.permissionDecisionReason ?? "").includes("[rm-root]");
  } catch {
    return false;
  }
}

process.stdout.write(`guard line:  ${guard}\nensure line: ${ensure}\nCodex guard line:  ${codexGuard}\nCodex ensure line: ${codexEnsure}\nGETTY_HOME: ${gettyHome}\n`);
try {
  for (const [i, shell] of shells.entries()) {
    if (shell.bin === null) {
      process.stdout.write(`FAIL ${shell.name}: not found on this machine\n`);
      failed = true;
      continue;
    }
    const argv = shell.argv(shell.bin, guard);
    process.stdout.write(`-- ${shell.name} (${shell.bin})\n`);

    const deny = await run(argv, payload("rm -rf /"));
    check(shell.name, "rm -rf / is denied by [rm-root]", deny.code === 0 && deny.stderr === "" && denied(deny.stdout), deny);

    const denyPs = await run(argv, { ...payload("rm -rf /"), tool_name: "PowerShell" });
    check(shell.name, "rm -rf / of the PowerShell tool is denied by [rm-root]", denyPs.code === 0 && denyPs.stderr === "" && denied(denyPs.stdout), denyPs);

    const denyMon = await run(argv, { ...payload("rm -rf /"), tool_name: "Monitor" });
    check(shell.name, "rm -rf / of the Monitor tool is denied by [rm-root]", denyMon.code === 0 && denyMon.stderr === "" && denied(denyMon.stdout), denyMon);

    const pass = await run(argv, payload(String((recorded.tool_input as { command: string }).command)));
    check(shell.name, "the recorded command passes", pass.code === 0 && pass.stdout === "" && pass.stderr === "", pass);

    const closed = await run(argv, payload("ls"), { THINKTWICE_CONFIG: broken, THINKTWICE_ON_FAILURE: "closed" });
    check(shell.name, "a broken configuration with THINKTWICE_ON_FAILURE=closed exits 2", closed.code === 2 && closed.stdout === "", closed);

    const empty = join(tmp, `getty-home-${i}`);
    mkdirSync(empty);
    const skipped = await run(argv, payload("rm -rf /"), { GETTY_HOME: empty });
    const untouched = readdirSync(empty).length === 0;
    check(shell.name, "Bun not installed: the guard exits 0, says nothing on stdout, installs nothing",
      skipped.code === 0 && skipped.stdout === "" && skipped.stderr.includes("run-ready skipped dist/hook.js") && untouched, skipped);

    const ensured = await run(shell.argv(shell.bin, ensure), { ...recorded, cwd: project });
    check(shell.name, "ensure with the runtime ready: exit 0, nothing on stdout", ensured.code === 0 && ensured.stdout === "", ensured);

    if (shell.name === "Git Bash") continue;
    const codexDeny = await run(shell.argv(shell.bin, codexGuard), { ...payload("rm -rf /"), turn_id: "t" });
    check(shell.name, "Codex: rm -rf / is denied by [rm-root]", codexDeny.code === 0 && codexDeny.stderr === "" && denied(codexDeny.stdout), codexDeny);
    const codexEnsured = await run(shell.argv(shell.bin, codexEnsure), payload("ls"));
    check(shell.name, "Codex: ensure with the runtime ready: exit 0, nothing on stdout", codexEnsured.code === 0 && codexEnsured.stdout === "", codexEnsured);
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);

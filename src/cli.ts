// The `thinktwice` command: `getty-bun.sh run dist/cli.js <command> ...`.

import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { ConfigError, claudeDir, configFiles, findProject, homeOf, loadConfig, logPath, problems } from "./config.ts";
import { evaluate, selftest, slowPatterns, stripAcks } from "./core.ts";
import { assess } from "./handlers.ts";
import type { Assess, Context, Env, LoadedConfig } from "./types.ts";
import { VERSION } from "./version.ts";

const USAGE = `thinktwice: a pause before risky shell commands

  thinktwice check [--assess] [--powershell] '<command>'
                             the decision for one command
  thinktwice rules           the active rules and where they come from
  thinktwice selftest        check every rule against its examples
  thinktwice init [--user]   write a starter thinktwice.json
  thinktwice log [-n N]      the last refusals and acknowledgements

\`check\` leaves handlers alone unless --assess is given. With --powershell the
command is checked as one of the PowerShell tool, otherwise as one of Bash; on
Windows \`commands\` match as in PowerShell for both. \`selftest\` reads the
examples as Bash commands and compares \`commands\` exactly on every platform.`;

export interface Io {
  env: Env;
  cwd: string;
  out: (line: string) => void;
  err: (line: string) => void;
}

class Exit extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
  }
}

function context(io: Io): Context {
  const start = io.env.CLAUDE_PROJECT_DIR || io.cwd;
  return {
    env: io.env,
    home: homeOf(io.env),
    start,
    project: findProject(start),
    cwd: io.cwd,
    sessionId: "thinktwice-check",
  };
}

function load(ctx: Context): LoadedConfig {
  const config = loadConfig(ctx);
  if (config === undefined) {
    throw new Exit(1, `thinktwice: no configuration (looked for ${configFiles(ctx).join(", ")}); try \`thinktwice init\``);
  }
  return config;
}

/** One `!` line per pattern that may run in quadratic or exponential time. */
function slowLines(config: LoadedConfig): string[] {
  return config.rules.flatMap(slowPatterns).map((w) => `! ${w}`);
}

/** One `!` line per skipped file, as `problems` are shown. */
function brokenLines(config: LoadedConfig): string[] {
  return config.broken.map((b) => `! ${b.path}: ${b.error} (file skipped, none of its rules apply)`);
}

const dry: Assess = async () => ({
  decision: "ack",
  reason: "not asked; `thinktwice check --assess` calls the handler.",
});

async function check(args: string[], io: Io): Promise<number> {
  const live = args.includes("--assess");
  const powershell = args.includes("--powershell");
  const rest = args.filter((a) => a !== "--assess" && a !== "--powershell");
  if (rest.length !== 1) throw new Exit(2, "usage: thinktwice check [--assess] [--powershell] '<command>'");
  const ctx: Context = { ...context(io), tool: powershell ? "PowerShell" : "Bash" };
  const config = load(ctx);
  for (const line of brokenLines(config)) io.err(line);
  const d = await evaluate(rest[0]!, config, ctx, live ? assess : dry);
  const ids = d.hits.map((r) => r.id).join(", ") || "none";
  io.out(`${d.action}  (rules: ${ids}${d.acked.length > 0 ? `; acknowledged: ${d.acked.join(", ")}` : ""})`);
  if (d.reason) io.out("\n" + d.reason);
  return 0;
}

function rules(io: Io): number {
  const config = load(context(io));
  for (const src of config.sources) io.out(`# ${src}`);
  const width = Math.max(4, ...config.rules.map((r) => r.id.length));
  for (const r of config.rules) {
    io.out(`${r.id.padEnd(width)}  ${(r.action ?? config.defaultAction).padEnd(8)}  ${r.why}  (from ${r.source})`);
  }
  for (const [name, h] of Object.entries(config.handlers)) {
    const command = Array.isArray(h.command) ? h.command.join(" ") : h.command;
    io.out(`# handler ${name}: ${h.type} ${h.url ?? h.server ?? command ?? ""}${h.type === "mcp" ? ` tool ${h.tool}` : ""}`);
  }
  for (const p of problems(config)) io.out(`! ${p}`);
  const slow = slowLines(config);
  for (const line of [...slow, ...brokenLines(config)]) io.out(line);
  return config.broken.length > 0 || slow.length > 0 ? 1 : 0;
}

function test(io: Io): number {
  const config = load(context(io));
  const errors = [...selftest(config.rules), ...problems(config)];
  const k = config.broken.length;
  const skipped = k === 0 ? "" : `; ${k} broken file${k === 1 ? "" : "s"} skipped, none of ${k === 1 ? "its" : "their"} rules checked`;
  io.out(errors.join("\n") || `thinktwice: ${config.rules.length} rules, all examples hold${skipped}`);
  const without = config.rules.filter((r) => !r.examples?.hit?.length).map((r) => r.id);
  if (without.length > 0) io.out(`no 'hit' example: ${without.join(", ")}`);
  const slow = slowLines(config);
  for (const line of [...slow, ...brokenLines(config)]) io.out(line);
  return errors.length > 0 || slow.length > 0 || config.broken.length > 0 ? 1 : 0;
}

function init(args: string[], io: Io): number {
  const ctx = context(io);
  const base = args.includes("--user") ? claudeDir(ctx) : join(ctx.project, ".claude");
  const target = join(base, "thinktwice.json");
  if (existsSync(target)) throw new Exit(1, `thinktwice: ${target} exists, left as it is`);
  mkdirSync(base, { recursive: true });
  // The entry is <root>/dist/cli.js (or src/cli.ts): the examples sit beside its directory.
  copyFileSync(join(dirname(import.meta.dir), "examples", "thinktwice.json"), target);
  io.out(`wrote ${target}\nedit it, then run \`thinktwice selftest\``);
  return 0;
}

function showLog(args: string[], io: Io): number {
  const n = args[0] === "-n" && /^\d+$/.test(args[1] ?? "") ? Number(args[1]) : 20;
  let lines: string[] = [];
  try {
    lines = readFileSync(logPath(context(io)), "utf8").split("\n").filter(Boolean).slice(-n);
  } catch {
    // no log yet
  }
  for (const line of lines) {
    let e: Record<string, unknown>;
    try {
      e = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const acks = Object.entries((e.acks ?? {}) as Record<string, string>).map(([k, v]) => `${k}: ${v}`).join("; ");
    io.out(`${e.ts}  ${String(e.event).padEnd(7)}  ${((e.rules ?? []) as string[]).join(",")}${acks ? `  [${acks}]` : ""}`);
    const [first = "", ...more] = stripAcks(String(e.command ?? "")).split("\n");
    const rest = more.length === 0 ? "" : ` (+${more.length} line${more.length === 1 ? "" : "s"})`;
    io.out(`    ${first.slice(0, 160)}${rest}`);
  }
  return 0;
}

export async function run(argv: string[], io: Io): Promise<number> {
  const [command, ...args] = argv;
  try {
    switch (command) {
      case "check":
        return await check(args, io);
      case "rules":
        return rules(io);
      case "selftest":
        return test(io);
      case "init":
        return init(args, io);
      case "log":
        return showLog(args, io);
      case "--version":
      case "-V":
        io.out(`thinktwice ${VERSION}`);
        return 0;
      default:
        io.out(USAGE);
        return command === "help" || command === "--help" || command === "-h" ? 0 : 2;
    }
  } catch (e) {
    if (e instanceof Exit) {
      io.err(e.message);
      return e.code;
    }
    if (e instanceof ConfigError) {
      io.err(`thinktwice: ${e.message}`);
      return 1;
    }
    throw e;
  }
}

if (import.meta.main) {
  process.exit(
    await run(process.argv.slice(2), {
      env: process.env,
      cwd: process.cwd(),
      out: (line) => console.log(line),
      err: (line) => console.error(line),
    }),
  );
}

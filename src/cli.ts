// The `thinktwice` command: `getty-bun.sh run dist/cli.js <command> ...`.

import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { ConfigError, claudeDir, configFiles, homeOf, loadConfig, logPath, problems } from "./config.ts";
import { evaluate, selftest, stripAcks } from "./core.ts";
import { assess } from "./handlers.ts";
import type { Assess, Config, Context, Env } from "./types.ts";
import { VERSION } from "./version.ts";

const USAGE = `thinktwice: a pause before risky shell commands

  thinktwice check [--assess] '<command>'   the decision for one command
  thinktwice rules                          the active rules and where they come from
  thinktwice selftest                       check every rule against its examples
  thinktwice init [--user]                  write a starter thinktwice.json
  thinktwice log [-n N]                     the last refusals and acknowledgements

\`check\` leaves handlers alone unless --assess is given.`;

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
  return {
    env: io.env,
    home: homeOf(io.env),
    project: io.env.CLAUDE_PROJECT_DIR || io.cwd,
    cwd: io.cwd,
    sessionId: "thinktwice-check",
  };
}

function load(ctx: Context): Config {
  const config = loadConfig(ctx);
  if (config === undefined) {
    throw new Exit(1, `thinktwice: no configuration (looked for ${configFiles(ctx).join(", ")}); try \`thinktwice init\``);
  }
  return config;
}

const dry: Assess = async () => ({
  decision: "ack",
  reason: "not asked; `thinktwice check --assess` calls the handler.",
});

async function check(args: string[], io: Io): Promise<number> {
  const live = args.includes("--assess");
  const rest = args.filter((a) => a !== "--assess");
  if (rest.length !== 1) throw new Exit(2, "usage: thinktwice check [--assess] '<command>'");
  const ctx = context(io);
  const d = await evaluate(rest[0]!, load(ctx), ctx, live ? assess : dry);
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
    io.out(`${r.id.padEnd(width)}  ${(r.action ?? config.defaultAction).padEnd(8)}  ${r.why}`);
  }
  for (const [name, h] of Object.entries(config.handlers)) {
    const command = Array.isArray(h.command) ? h.command.join(" ") : h.command;
    io.out(`# handler ${name}: ${h.type} ${h.url ?? h.server ?? command ?? ""}${h.type === "mcp" ? ` tool ${h.tool}` : ""}`);
  }
  for (const p of problems(config)) io.out(`! ${p}`);
  return 0;
}

function test(io: Io): number {
  const config = load(context(io));
  const errors = [...selftest(config.rules), ...problems(config)];
  io.out(errors.join("\n") || `thinktwice: ${config.rules.length} rules, all examples hold`);
  const without = config.rules.filter((r) => !r.examples?.hit?.length).map((r) => r.id);
  if (without.length > 0) io.out(`no 'hit' example: ${without.join(", ")}`);
  return errors.length > 0 ? 1 : 0;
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

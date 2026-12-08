// Where the rules and handlers come from.
//
//   ~/.claude/thinktwice.json                  for every project of this user
//   <project>/.claude/thinktwice.json          for one project
//   <project>/.claude/thinktwice.local.json    for one project, not committed
//
// <project> is found from the start folder (CLAUDE_PROJECT_DIR, else the working
// directory), resolved to its real path, upwards: the nearest folder with one of the
// two project files, at most up to the git root, never above it, since a project file
// can start a stdio handler. The git root is the nearest folder with a `.git` entry;
// on POSIX only one the user owns counts, another user's `.git` is as if there were
// none. Without a git root, or without such a folder, it is the start folder as given.
// Only the nearest folder counts; levels are not merged.
//
// All three are read in this order; a rule or handler of a later file replaces
// the one of the same name from an earlier file. THINKTWICE_CONFIG names one
// file to read instead of all three. A broken file is skipped whole and reported;
// the valid ones still count.

import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { BUILTIN_ACTIONS, ID_RE, compileRule } from "./core.ts";
import type { Config, Context, Env, Handler, LoadedConfig, Rule } from "./types.ts";

export const MAX_TIMEOUT = 100;
const ON_ERROR = ["ack", "block", "allow"];
const LOOPBACK = ["localhost", "127.0.0.1", "[::1]"];
const ENV_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

export class ConfigError extends Error {}

/** Fill `${VAR}` and `${VAR:-default}` from the environment. */
export function expandEnv(value: string, env: Env): string {
  return value.replace(ENV_RE, (_all, name: string, fallback: string | undefined) => {
    const got = env[name];
    if (got !== undefined) return got;
    if (fallback === undefined) throw new ConfigError(`environment variable ${name} is not set`);
    return fallback;
  });
}

/** Commands leave the machine only over TLS; plain http is for loopback. */
export function checkUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ConfigError(`not an https:// URL: ${url}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new ConfigError(`not an https:// URL: ${url}`);
  }
  if (parsed.protocol === "http:" && !LOOPBACK.includes(parsed.hostname)) {
    throw new ConfigError(`http:// is only accepted for loopback, use https://: ${url}`);
  }
  return url;
}

function seconds(name: string, raw: Record<string, unknown>, key: string, fallback: number): number {
  const value = raw[key];
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new ConfigError(`handler '${name}': '${key}' must be a number of seconds`);
  }
  return value;
}

export function compileHandler(name: string, raw: unknown): Handler {
  if (!ID_RE.test(name) || BUILTIN_ACTIONS.includes(name)) {
    throw new ConfigError(`handler name '${name}' is reserved or malformed`);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ConfigError(`handler '${name}' is not an object`);
  }
  const r = raw as Record<string, unknown>;
  if (r.type === "http") {
    if (typeof r.url !== "string") throw new ConfigError(`handler '${name}' needs a 'url'`);
  } else if (r.type === "mcp") {
    if (typeof r.tool !== "string") throw new ConfigError(`handler '${name}' needs a 'tool'`);
    const given = ["server", "url", "command"].filter((k) => r[k]);
    if (given.length !== 1) {
      throw new ConfigError(`handler '${name}' needs exactly one of 'server', 'url', 'command'`);
    }
  } else {
    throw new ConfigError(`handler '${name}': type must be 'http' or 'mcp'`);
  }
  if (typeof r.url === "string" && !r.url.includes("${")) checkUrl(r.url);
  const onError = r.onError ?? "ack";
  if (typeof onError !== "string" || !ON_ERROR.includes(onError)) {
    throw new ConfigError(`handler '${name}': onError must be one of ${ON_ERROR.join(", ")}`);
  }
  for (const key of ["reasonPath", "decisionPath", "server"]) {
    if (r[key] !== undefined && typeof r[key] !== "string") {
      throw new ConfigError(`handler '${name}': '${key}' is a string`);
    }
  }
  if (r.parse !== undefined) {
    if (r.parse !== "json") throw new ConfigError(`handler '${name}': parse must be 'json'`);
    if (!r.reasonPath && !r.decisionPath) {
      throw new ConfigError(`handler '${name}': parse needs reasonPath or decisionPath`);
    }
    if (r.reasonPath && r.decisionPath && r.reasonPath !== r.decisionPath) {
      throw new ConfigError(`handler '${name}': with parse, reasonPath and decisionPath must be the same path`);
    }
  }
  return {
    ...(r as object),
    type: r.type,
    timeout: Math.min(seconds(name, r, "timeout", 20), MAX_TIMEOUT),
    cache: seconds(name, r, "cache", 900),
    onError: onError as Handler["onError"],
    mayAllow: r.mayAllow === true,
  } as Handler;
}

export function homeOf(env: Env): string {
  return env.HOME || env.USERPROFILE || homedir();
}

export function claudeDir(ctx: Pick<Context, "env" | "home">): string {
  return ctx.env.CLAUDE_CONFIG_DIR || join(ctx.home, ".claude");
}

const PROJECT_FILES = ["thinktwice.json", "thinktwice.local.json"];

function hasProjectFile(dir: string): boolean {
  return PROJECT_FILES.some((f) => existsSync(join(dir, ".claude", f)));
}

/**
 * The project folder for a session started in `start`: from the real path of `start`
 * upwards, the nearest folder up to and including the git root that holds a project
 * file (its real path), else `start` as given. Without a git root, `start`.
 *
 * A git root is a folder with a `.git` entry (directory or file). With `uid` (POSIX)
 * it counts only when that entry itself belongs to `uid`. Another user's `.git` ends the
 * search like no git root: their folders above `start` must not configure, or start
 * stdio handlers in, this user's session. lstat, not stat, is meant to keep a `.git`
 * symlink another user placed from passing as its target's owner (not tested: that
 * needs a second user). An lstat that fails other than with ENOENT (start is a file,
 * a symlink loop, no permission) ends the search like no git root too.
 */
export function findProject(start: string, uid: number | undefined = process.getuid?.()): string {
  let real = start;
  try {
    real = realpathSync(start);
  } catch {
    // keep the path as given
  }
  const dirs: string[] = [];
  for (let dir = real; ; dir = dirname(dir)) {
    dirs.push(dir);
    let git: ReturnType<typeof lstatSync>;
    try {
      git = lstatSync(join(dir, ".git"), { throwIfNoEntry: false });
    } catch {
      return start;
    }
    if (git !== undefined) {
      if (uid !== undefined && git.uid !== uid) return start;
      return dirs.find(hasProjectFile) ?? start;
    }
    if (dirname(dir) === dir) return start;
  }
}

export function configFiles(ctx: Pick<Context, "env" | "home" | "project">): string[] {
  if (ctx.env.THINKTWICE_CONFIG) return [ctx.env.THINKTWICE_CONFIG];
  const files = [
    join(claudeDir(ctx), "thinktwice.json"),
    join(ctx.project, ".claude", "thinktwice.json"),
    join(ctx.project, ".claude", "thinktwice.local.json"),
  ];
  return [...new Set(files)];
}

interface FileConfig {
  handlers: Record<string, Handler>;
  action?: string;
  rules: Rule[];
}

/** One file, read and checked whole; throws on the first problem. */
function readConfigFile(path: string): FileConfig {
  const data: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new ConfigError("top level is not an object");
  }
  const d = data as Record<string, unknown>;
  const file: FileConfig = { handlers: {}, rules: [] };
  for (const [name, raw] of Object.entries((d.handlers ?? {}) as Record<string, unknown>)) {
    file.handlers[name] = compileHandler(name, raw);
  }
  if (d.action !== undefined) {
    if (typeof d.action !== "string" || !ID_RE.test(d.action)) {
      throw new ConfigError(`unusable default action ${JSON.stringify(d.action)}`);
    }
    file.action = d.action;
  }
  if (d.rules !== undefined && !Array.isArray(d.rules)) throw new ConfigError("'rules' is a list");
  const seen = new Set<string>();
  for (const raw of (d.rules ?? []) as unknown[]) {
    const rule = compileRule(raw, path);
    if (seen.has(rule.id)) throw new ConfigError(`rule id '${rule.id}' appears twice`);
    seen.add(rule.id);
    file.rules.push(rule);
  }
  return file;
}

/**
 * The merged configuration, or undefined when no file exists. A file that cannot be
 * read or checked is skipped whole and listed in `broken`; the others still count.
 * With THINKTWICE_ON_FAILURE=closed a broken file throws instead.
 */
export function loadConfig(ctx: Pick<Context, "env" | "home" | "project">): LoadedConfig | undefined {
  const named = Boolean(ctx.env.THINKTWICE_CONFIG);
  const files = configFiles(ctx).filter((f) => named || existsSync(f));
  if (files.length === 0) return undefined;
  const closed = ctx.env.THINKTWICE_ON_FAILURE === "closed";
  const config: LoadedConfig = { rules: [], handlers: {}, defaultAction: "ack", sources: [], broken: [] };
  const rules = new Map<string, Rule>();
  for (const path of files) {
    let file: FileConfig;
    try {
      file = readConfigFile(path);
    } catch (e) {
      const error = (e as Error).message;
      if (closed) throw new ConfigError(`${path}: ${error}`);
      config.broken.push({ path, error });
      continue;
    }
    Object.assign(config.handlers, file.handlers);
    if (file.action !== undefined) config.defaultAction = file.action;
    for (const rule of file.rules) {
      rules.delete(rule.id);
      rules.set(rule.id, rule);
    }
    config.sources.push(path);
  }
  config.rules = [...rules.values()];
  return config;
}

/** What is configured but cannot work as written. */
export function problems(config: Config): string[] {
  const out: string[] = [];
  for (const r of config.rules) {
    const action = r.action ?? config.defaultAction;
    if (!BUILTIN_ACTIONS.includes(action) && config.handlers[action] === undefined) {
      out.push(`[${r.id}] action '${action}' is neither ack, block, ask nor a configured handler`);
    }
    for (const k of r.unknown ?? []) out.push(`[${r.id}] unknown key '${k}'`);
  }
  return out;
}

export function stateDir(ctx: Pick<Context, "env" | "home">): string {
  if (ctx.env.THINKTWICE_STATE) return ctx.env.THINKTWICE_STATE;
  if (process.platform === "win32" && ctx.env.LOCALAPPDATA) return join(ctx.env.LOCALAPPDATA, "thinktwice");
  return join(ctx.env.XDG_STATE_HOME || join(ctx.home, ".local", "state"), "thinktwice");
}

export function logPath(ctx: Pick<Context, "env" | "home">): string {
  return ctx.env.THINKTWICE_LOG || join(stateDir(ctx), "log.jsonl");
}

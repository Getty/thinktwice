import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { compileRule } from "../../src/core.ts";
import type { Config, Context, Rule } from "../../src/types.ts";

// Every directory a test makes lives under one root; test/lib/setup.ts removes
// it after the run (bun test fires no process "exit" event).
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "thinktwice-test-")));

export function cleanup(): void {
  rmSync(ROOT, { recursive: true, force: true });
}

/**
 * The "no git" tests need a temporary folder with no `.git` in any folder above it.
 * Throws with the reason, instead of failing on a wrong answer, when one is there.
 */
export function assertNoGitAbove(): void {
  for (let dir = ROOT; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) {
      throw new Error(`the test folder ${ROOT} lies below a git root (${dir}): set TMPDIR to a folder outside any repository`);
    }
    if (dirname(dir) === dir) return;
  }
}

export function tmp(): string {
  return mkdtempSync(join(ROOT, "t-"));
}

/** A context whose home, project and state are fresh directories. */
export function context(env: Record<string, string> = {}): Context {
  const root = tmp();
  const home = join(root, "home");
  const project = join(root, "project");
  mkdirSync(join(home, ".claude"), { recursive: true });
  mkdirSync(join(project, ".claude"), { recursive: true });
  return {
    env: { HOME: home, THINKTWICE_STATE: join(root, "state"), THINKTWICE_LOG: join(root, "log.jsonl"), ...env },
    home,
    project,
    start: project,
    cwd: project,
    sessionId: "s1",
  };
}

export function writeConfig(ctx: Context, data: unknown, where: "project" | "user" | "local" = "project"): string {
  const path = join(where === "user" ? ctx.home : ctx.project, ".claude", where === "local" ? "thinktwice.local.json" : "thinktwice.json");
  writeFileSync(path, typeof data === "string" ? data : JSON.stringify(data));
  return path;
}

export const RULES = [
  { id: "zfs-destroy", level: "think", pattern: "\\bz(fs|pool)\\s+destroy\\b", why: "Deletes data for good." },
  { id: "reboot", pattern: "\\breboot\\b", why: "Interrupts services.", check: "Which host?" },
  { id: "rm-rf-root", action: "block", pattern: "\\brm\\s+-[a-zA-Z]*r[a-zA-Z]*\\s+/(\\s|$)", why: "Deletes the root file system." },
  { id: "rm-r", pattern: "\\brm\\s+-[a-zA-Z]*r", unless: "\\brm\\s+-[a-zA-Z]*r[a-zA-Z]*\\s+/tmp/", why: "Recursive delete." },
];

export function rules(raw: unknown[] = RULES): Rule[] {
  return raw.map((r) => compileRule(r, "test"));
}

export function config(raw: unknown[] = RULES, extra: Partial<Config> = {}): Config {
  return { rules: rules(raw), handlers: {}, defaultAction: "ack", sources: ["test"], ...extra };
}

/** A directory tree under the test root: `files` maps a relative path to its text; a path ending in "/" is an empty directory. */
export function tree(files: Record<string, string>, base: string = tmp()): string {
  for (const [rel, text] of Object.entries(files)) {
    const path = join(base, rel);
    if (rel.endsWith("/")) {
      mkdirSync(path, { recursive: true });
    } else {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    }
  }
  return base;
}

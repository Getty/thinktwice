import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { compileRule } from "../../src/core.ts";
import type { Config, Context, Rule } from "../../src/types.ts";

// Every directory a test makes lives under one root; test/lib/setup.ts removes
// it after the run (bun test fires no process "exit" event).
const ROOT = mkdtempSync(join(tmpdir(), "thinktwice-test-"));

export function cleanup(): void {
  rmSync(ROOT, { recursive: true, force: true });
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

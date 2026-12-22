// What the tests of the hook files share: the file, and a run of one of its lines.
//
// No run downloads Bun: GETTY_BUN_MIRROR points where nothing listens. The ready runtime is
// the one in GETTY_HOME, else ~/.getty, as for test/entry.test.ts.

import { expect } from "bun:test";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import type { Context } from "../../src/types.ts";
import { context } from "./helper.ts";

export const ROOT = dirname(dirname(import.meta.dir));
export const WIN = process.platform === "win32";
export const REAL_GETTY_HOME = process.env.GETTY_HOME || join(homedir(), ".getty");

export interface Hook {
  type: string;
  command: string;
  commandWindows?: string;
  timeout?: number;
  onFailure?: string;
  async?: boolean;
}
export interface Matcher {
  matcher?: string;
  hooks: Hook[];
}

/** The events of `hooks/<name>`. */
export function readHooks(name: string): Record<string, Matcher[] | undefined> {
  return (JSON.parse(readFileSync(join(ROOT, "hooks", name), "utf8")) as { hooks: Record<string, Matcher[] | undefined> }).hooks;
}

/** The environment of one run; `host` holds what the host itself sets for a hook. */
export function lineEnv(ctx: Context, gettyHome: string, host: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    ...ctx.env,
    GETTY_HOME: gettyHome,
    GETTY_BUN_MIRROR: "http://127.0.0.1:9",
    THINKTWICE_CONFIG: join(ROOT, "examples", "thinktwice.json"),
    ...host,
  };
}

export async function spawn(argv: string[], env: Record<string, string>, cwd: string, input: string) {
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

/** What `getty-bun.sh status` says about the slot under `gettyHome`; it writes nothing. */
export async function status(gettyHome: string): Promise<{ slot: string; state: string }> {
  const ctx = context();
  const r = await spawn(["sh", join(ROOT, "bootstrap", "getty-bun.sh"), "status"], lineEnv(ctx, gettyHome), ctx.project, "");
  expect([r.code, r.stderr]).toEqual([0, ""]);
  return JSON.parse(r.stdout) as { slot: string; state: string };
}

export async function expectReadyRuntime(): Promise<void> {
  expect((await status(REAL_GETTY_HOME)).state, `runtime under ${REAL_GETTY_HOME}`).toBe("ready");
}

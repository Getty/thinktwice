// The hook handler: PreToolUse on Bash, for Claude Code and Codex.

import type { HookEffect, HookHandler } from "@getty/agent-bun-runtime";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

import { findProject, homeOf, loadConfig, logPath } from "./config.ts";
import { type Decision, evaluate, parseAcks } from "./core.ts";
import { assess as callHandler } from "./handlers.ts";
import type { Assess, BrokenFile, Context } from "./types.ts";

function text(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

export function log(event: string, ctx: Context, d: Decision, command: string): void {
  try {
    const path = logPath(ctx);
    mkdirSync(dirname(path), { recursive: true });
    const acks = parseAcks(command);
    const entry = {
      ts: new Date().toISOString(),
      event,
      rules: d.hits.map((r) => r.id),
      acks: Object.fromEntries(Object.entries(acks).filter(([id]) => d.acked.includes(id))),
      handlers: d.verdicts,
      session: ctx.sessionId ?? null,
      agent: ctx.agentType ?? null,
      mode: ctx.permissionMode ?? null,
      cwd: ctx.cwd ?? null,
      command: command.slice(0, 600),
    };
    appendFileSync(path, JSON.stringify(entry) + "\n");
  } catch {
    // logging never breaks the hook
  }
}

/**
 * What the user (every call) and the agent (in the reason of a refusal) learn about
 * skipped files. An interactive `ask` on Claude Code shows its reason to the user.
 */
export function brokenNotice(broken: BrokenFile[]): string | undefined {
  if (broken.length === 0) return undefined;
  const files = broken.map((b) => `  ${b.path}: ${b.error}`).join("\n");
  const one = broken.length === 1;
  const which = one ? "a broken configuration file" : `${broken.length} broken configuration files`;
  return (
    `thinktwice skipped ${which}; none of ${one ? "its" : "their"} rules or handlers apply until ${one ? "it is" : "they are"} fixed:\n${files}\n` +
    `Fix the ${one ? "file" : "files"}; \`thinktwice rules\` shows the problem.`
  );
}

/** The handler, with the call to HTTPS and MCP handlers replaceable for tests. */
export function makeHandler(assess: Assess = callHandler): HookHandler {
  return async ({ invocation, env }): Promise<HookEffect | HookEffect[]> => {
    if (invocation.event.nativeName !== "PreToolUse" || invocation.tool?.name !== "Bash") {
      return { kind: "no-decision" };
    }
    const input = invocation.tool.input as Record<string, unknown> | null;
    const command = text(input?.command) ?? "";
    const native = invocation.native.input;
    const cwd = invocation.location.hostWorkingDirectory ?? invocation.location.processCwd;
    const start = env.CLAUDE_PROJECT_DIR || cwd;
    const ctx: Context = {
      env,
      home: homeOf(env),
      start,
      project: findProject(start),
      cwd,
      ...(invocation.identity.hostSessionId ? { sessionId: invocation.identity.hostSessionId } : {}),
      ...(text(native.agent_type) ? { agentType: text(native.agent_type)! } : {}),
      ...(text(native.permission_mode) ? { permissionMode: text(native.permission_mode)! } : {}),
    };
    // A broken file is skipped and the valid ones still apply; the user is told on
    // every call (notify-user), the agent only in the reason of a refusal, since the
    // SDK has no PreToolUse placement for context: a deny, an ask on Codex (a deny
    // there) or an ask refused in -p. An interactive ask on Claude Code puts the reason
    // in the user's permission prompt. With THINKTWICE_ON_FAILURE=closed loadConfig
    // throws instead, and the entry's failure policy refuses the command.
    const config = loadConfig(ctx);
    if (config === undefined) return { kind: "no-decision" };
    const notice = brokenNotice(config.broken);
    const told = (effect: HookEffect): HookEffect | HookEffect[] =>
      notice === undefined ? effect : [{ kind: "notify-user", text: notice }, effect];
    const why = (reason: string): string => (notice === undefined ? reason : `${reason}\n\n${notice}`);
    const d = await evaluate(command, config, ctx, assess);

    if (d.action === "deny") {
      log("denied", ctx, d, command);
      return told({ kind: "tool-permission", decision: "deny", reason: why(d.reason) });
    }
    if (d.action === "ask") {
      log("asked", ctx, d, command);
      if (invocation.host.kind === "codex") {
        // Codex cannot ask from a hook: the user runs the command themselves.
        const reason = d.reason + "\n\nThis host cannot ask the user from a hook: the user runs the command themselves.";
        return told({ kind: "tool-permission", decision: "deny", reason: why(reason) });
      }
      return told({ kind: "tool-permission", decision: "ask", reason: why(d.reason) });
    }
    if (d.acked.length > 0) log("acked", ctx, d, command);
    else if (d.hits.length > 0) log("allowed", ctx, d, command);
    // no-decision goes with no other effect: the notice stands alone
    return notice === undefined ? { kind: "no-decision" } : { kind: "notify-user", text: notice };
  };
}

export const handler = makeHandler();

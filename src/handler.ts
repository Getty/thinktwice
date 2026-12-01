// The hook handler: PreToolUse on Bash, for Claude Code and Codex.

import type { HookEffect, HookHandler } from "@getty/agent-bun-runtime";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

import { homeOf, loadConfig, logPath } from "./config.ts";
import { type Decision, evaluate, parseAcks } from "./core.ts";
import { assess as callHandler } from "./handlers.ts";
import type { Assess, Context } from "./types.ts";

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

/** The handler, with the call to HTTPS and MCP handlers replaceable for tests. */
export function makeHandler(assess: Assess = callHandler): HookHandler {
  return async ({ invocation, env }): Promise<HookEffect> => {
    if (invocation.event.nativeName !== "PreToolUse" || invocation.tool?.name !== "Bash") {
      return { kind: "no-decision" };
    }
    const input = invocation.tool.input as Record<string, unknown> | null;
    const command = text(input?.command) ?? "";
    const native = invocation.native.input;
    const cwd = invocation.location.hostWorkingDirectory ?? invocation.location.processCwd;
    const ctx: Context = {
      env,
      home: homeOf(env),
      project: env.CLAUDE_PROJECT_DIR || cwd,
      cwd,
      ...(invocation.identity.hostSessionId ? { sessionId: invocation.identity.hostSessionId } : {}),
      ...(text(native.agent_type) ? { agentType: text(native.agent_type)! } : {}),
      ...(text(native.permission_mode) ? { permissionMode: text(native.permission_mode)! } : {}),
    };
    // A broken configuration throws: the SDK reports it on stderr and the
    // entry's failure policy decides whether the command runs.
    const config = loadConfig(ctx);
    if (config === undefined) return { kind: "no-decision" };
    const d = await evaluate(command, config, ctx, assess);

    if (d.action === "deny") {
      log("denied", ctx, d, command);
      return { kind: "tool-permission", decision: "deny", reason: d.reason };
    }
    if (d.action === "ask") {
      log("asked", ctx, d, command);
      if (invocation.host.kind === "codex") {
        // Codex cannot ask from a hook: the user runs the command themselves.
        const reason = d.reason + "\n\nThis host cannot ask the user from a hook: the user runs the command themselves.";
        return { kind: "tool-permission", decision: "deny", reason };
      }
      return { kind: "tool-permission", decision: "ask", reason: d.reason };
    }
    if (d.acked.length > 0) log("acked", ctx, d, command);
    else if (d.hits.length > 0) log("allowed", ctx, d, command);
    return { kind: "no-decision" };
  };
}

export const handler = makeHandler();

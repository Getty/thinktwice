// Handlers: what a matching rule can ask instead of only warning.
//
// A handler is an HTTPS endpoint or an MCP tool. It receives the command and
// the rules it matched and answers with a decision and a reason, usually a
// model's reading of the damage the command could do. Whether a command is
// handed to a handler at all is decided by the rules alone.
//
// Answer: {"decision": "ack" | "deny" | "ask" | "allow", "reason": "..."}
// or plain text, which counts as the reason of an `ack`. With `parse: "json"`
// such an answer sits at `reasonPath`/`decisionPath`, as JSON text or object.

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { ConfigError, checkUrl, expandEnv, stateDir } from "./config.ts";
import { McpError, callTool } from "./mcp.ts";
import type { Assess, Context, Handler, Rule, ShellTool, Verdict } from "./types.ts";
import { VERSION } from "./version.ts";

const DECISIONS = ["ack", "deny", "ask", "allow"];
const MAX_BODY = 1 << 20;
const MAX_REASON = 4000;
const PLACEHOLDER_RE = /\{(command|rules|why|check|cwd|project|payload)\}/g;

export class HandlerError extends Error {}

export interface Payload {
  thinktwice: 1;
  tool: ShellTool;
  command: string;
  rules: { id: string; why: string; check?: string }[];
  acks: Record<string, string>;
  cwd: string | null;
  project: string;
  session_id: string | null;
  agent_type: string | null;
  permission_mode: string | null;
}

export function buildPayload(rules: Rule[], command: string, acks: Record<string, string>, ctx: Context): Payload {
  const ids = rules.map((r) => r.id);
  return {
    thinktwice: 1,
    tool: ctx.tool ?? "Bash",
    command,
    rules: rules.map((r) => ({ id: r.id, why: r.why, ...(r.check ? { check: r.check } : {}) })),
    acks: Object.fromEntries(Object.entries(acks).filter(([id]) => ids.includes(id))),
    cwd: ctx.cwd ?? null,
    project: ctx.project,
    session_id: ctx.sessionId ?? null,
    agent_type: ctx.agentType ?? null,
    permission_mode: ctx.permissionMode ?? null,
  };
}

/**
 * Fill {command}, {rules}, {why}, {check}, {cwd}, {project} and {payload}
 * in every string of a `body` or `arguments` template.
 */
export function render(template: unknown, payload: Payload): unknown {
  const values: Record<string, string> = {
    command: payload.command,
    rules: payload.rules.map((r) => r.id).join(", "),
    why: payload.rules.map((r) => `${r.id}: ${r.why}`).join("\n"),
    check: payload.rules.filter((r) => r.check).map((r) => `${r.id}: ${r.check}`).join("\n"),
    cwd: payload.cwd ?? "",
    project: payload.project,
    payload: JSON.stringify(payload),
  };
  const walk = (node: unknown): unknown => {
    if (typeof node === "string") return node.replace(PLACEHOLDER_RE, (_all, key: string) => values[key]!);
    if (Array.isArray(node)) return node.map(walk);
    if (typeof node === "object" && node !== null) {
      return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, walk(v)]));
    }
    return node;
  };
  return walk(template);
}

/** `choices.0.message.content` into a decoded JSON answer. */
export function dig(obj: unknown, path: string): unknown {
  let node = obj;
  for (const part of path.split(".")) {
    const next: unknown =
      typeof node === "object" && node !== null
        ? Array.isArray(node)
          ? node[Number(part)]
          : (node as Record<string, unknown>)[part]
        : undefined;
    if (next === undefined) throw new HandlerError(`the answer has nothing at '${path}'`);
    node = next;
  }
  return node;
}

/** `parse: "json"`: the direct answer at the handler's path, decoded once if it is text. */
function parsed(handler: Handler, answer: unknown): Record<string, unknown> {
  const path = (handler.reasonPath || handler.decisionPath)!;
  if (typeof answer === "string") throw new HandlerError("the answer is not JSON, but reasonPath or decisionPath is set");
  let found = dig(answer, path);
  if (typeof found === "string") {
    try {
      found = JSON.parse(found);
    } catch {
      throw new HandlerError(`the text at '${path}' is not JSON`);
    }
  }
  if (typeof found !== "object" || found === null || !("decision" in found || "reason" in found)) {
    throw new HandlerError(`the JSON at '${path}' carries neither 'decision' nor 'reason'`);
  }
  return found as Record<string, unknown>;
}

/** Turn a handler's answer (decoded JSON or text) into a verdict. */
export function interpret(handler: Handler, answer: unknown): Verdict {
  if (typeof answer === "string") {
    try {
      const decoded: unknown = JSON.parse(answer);
      if (typeof decoded === "object" && decoded !== null) answer = decoded;
    } catch {
      // plain text
    }
  }
  if (handler.parse === "json") answer = parsed(handler, answer);
  let decision: unknown;
  let reason: unknown;
  if (!handler.parse && (handler.reasonPath || handler.decisionPath)) {
    if (typeof answer === "string") throw new HandlerError("the answer is not JSON, but reasonPath or decisionPath is set");
    reason = handler.reasonPath ? dig(answer, handler.reasonPath) : "";
    decision = handler.decisionPath ? dig(answer, handler.decisionPath) : "ack";
  } else if (typeof answer === "object" && answer !== null && ("decision" in answer || "reason" in answer)) {
    const a = answer as Record<string, unknown>;
    decision = a.decision || "ack";
    reason = a.reason || "";
  } else if (typeof answer === "string" && answer.trim() !== "") {
    decision = "ack";
    reason = answer;
  } else {
    throw new HandlerError("the answer carries neither 'decision' nor 'reason'");
  }
  const d = String(decision).trim().toLowerCase();
  if (!DECISIONS.includes(d)) throw new HandlerError(`unknown decision '${d.slice(0, 40)}'`);
  const text = typeof reason === "string" ? reason : JSON.stringify(reason);
  return { decision: d as Verdict["decision"], reason: text.trim().slice(0, MAX_REASON) };
}

export async function callHttp(handler: Handler, payload: Payload, ctx: Context): Promise<string> {
  const url = checkUrl(expandEnv(handler.url!, ctx.env));
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/plain",
    "User-Agent": `thinktwice/${VERSION}`,
  };
  for (const [k, v] of Object.entries(handler.headers ?? {})) headers[k] = expandEnv(String(v), ctx.env);
  const body = handler.body === undefined ? payload : render(handler.body, payload);
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(handler.timeout * 1000),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new HandlerError(`HTTP ${res.status}`);
    }
    return (await res.text()).slice(0, MAX_BODY);
  } catch (e) {
    if (e instanceof HandlerError) throw e;
    const err = e as Error;
    throw new HandlerError(err?.name === "TimeoutError" ? "timed out" : err?.message || String(e));
  }
}

export async function callMcp(handler: Handler, payload: Payload, ctx: Context): Promise<unknown> {
  const args = handler.arguments === undefined ? payload : render(handler.arguments, payload);
  let result: { structured: unknown; text: string };
  try {
    result = await callTool(handler, args, ctx);
  } catch (e) {
    if (e instanceof McpError) throw new HandlerError(e.message);
    throw e;
  }
  const s = result.structured;
  if (typeof s === "object" && s !== null && (handler.reasonPath || handler.decisionPath || "decision" in s || "reason" in s)) {
    return s;
  }
  return result.text;
}

function cacheFile(name: string, handler: Handler, rules: Rule[], text: string, ctx: Context): string {
  // every setting that shapes the verdict is part of the key; the keeping time is not
  const { cache: _, ...settings } = handler;
  const key = JSON.stringify([ctx.sessionId ?? "", ctx.tool ?? "Bash", name, settings, rules.map((r) => r.id).sort(), text]);
  return join(stateDir(ctx), "cache", createHash("sha256").update(key).digest("hex") + ".json");
}

function cacheGet(path: string, ttl: number): Verdict | undefined {
  try {
    const data = JSON.parse(readFileSync(path, "utf8")) as { ts: number; decision: Verdict["decision"]; reason: string };
    if (Date.now() / 1000 - data.ts <= ttl && DECISIONS.includes(data.decision)) {
      return { decision: data.decision, reason: String(data.reason ?? ""), cached: true };
    }
  } catch {
    // no usable entry
  }
  return undefined;
}

function cachePut(path: string, verdict: Verdict): void {
  try {
    const dir = dirname(path);
    mkdirSync(dir, { recursive: true });
    const now = Date.now();
    for (const old of readdirSync(dir)) {
      const file = join(dir, old);
      if (now - statSync(file).mtimeMs > 86_400_000) unlinkSync(file);
    }
    writeFileSync(path, JSON.stringify({ ts: now / 1000, decision: verdict.decision, reason: verdict.reason }));
  } catch {
    // the cache is a convenience
  }
}

/**
 * Ask a handler about one command. Never throws for a handler that fails:
 * it answers with its `onError` (default: fall back to an acknowledgement).
 */
export const assess: Assess = async (name, handler, rules, command, text, acks, ctx) => {
  const cache = handler.cache > 0 ? cacheFile(name, handler, rules, text, ctx) : undefined;
  if (cache) {
    const hit = cacheGet(cache, handler.cache);
    if (hit) {
      if (hit.decision === "allow" && !handler.mayAllow) hit.decision = "ack";
      return hit;
    }
  }
  const payload = buildPayload(rules, command, acks, ctx);
  let verdict: Verdict;
  try {
    const answer = handler.type === "http" ? await callHttp(handler, payload, ctx) : await callMcp(handler, payload, ctx);
    verdict = interpret(handler, answer);
  } catch (e) {
    if (!(e instanceof HandlerError) && !(e instanceof ConfigError)) throw e;
    const fallback = ({ ack: "ack", block: "deny", allow: "allow" } as const)[handler.onError];
    return { decision: fallback, reason: "", error: e.message.slice(0, 300) };
  }
  // A handler informs; it clears nothing unless the configuration lets it.
  if (verdict.decision === "allow" && !handler.mayAllow) verdict.decision = "ack";
  if (cache) cachePut(cache, verdict);
  return verdict;
};

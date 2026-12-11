// The HTTP handler against a local stand-in for an OpenAI-compatible server (k6).
//
// The server started here behaves like POST /v1/chat/completions: it refuses a
// request unless the method, path, Content-Type, Authorization and body are what
// such a server expects, and answers in the chat.completion format. It is a
// stand-in, not a model: the answers come from the test. What this shows beyond
// test/handlers.test.ts is the request as it goes over the wire, and the way
// each failure of a real server (401, 400, 500, broken JSON, a slow answer)
// reaches the verdict through onError. Loopback only; no credentials, no network.

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { main } from "@getty/agent-bun-runtime";
import { claudeCode } from "@getty/agent-bun-runtime/claude-code";

import { compileHandler } from "../src/config.ts";
import { evaluate } from "../src/core.ts";
import { makeHandler } from "../src/handler.ts";
import { assess } from "../src/handlers.ts";
import type { Context, Env, Handler } from "../src/types.ts";
import { RULES, config, context, rules, writeConfig } from "./lib/helper.ts";

const KEY = "sk-test-not-a-real-key";
const MODEL = "local-test-model";

interface Seen {
  method: string;
  path: string;
  headers: Headers;
  raw: string;
}

let seen: Seen[] = [];
/** What the model "says": the content of choices[0].message. Null: the server answers by `override`. */
let says: string | null = null;
let override: ((req: Seen) => Response | Promise<Response>) | null = null;

const completion = (content: string) => ({
  id: "chatcmpl-test",
  object: "chat.completion",
  created: 1_700_000_000,
  model: MODEL,
  choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
  usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
});

const error = (status: number, message: string, type: string) => Response.json({ error: { message, type } }, { status });

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const entry: Seen = { method: req.method, path: new URL(req.url).pathname, headers: req.headers, raw: await req.text() };
    seen.push(entry);
    if (entry.path !== "/v1/chat/completions") return error(404, `Invalid URL (${req.method} ${entry.path})`, "invalid_request_error");
    if (req.method !== "POST") return error(405, "Method not allowed", "invalid_request_error");
    if (override) return override(entry);
    if (entry.headers.get("authorization") !== `Bearer ${KEY}`) return error(401, "Incorrect API key provided", "invalid_request_error");
    if (!(entry.headers.get("content-type") ?? "").startsWith("application/json")) {
      return error(415, "Content-Type must be application/json", "invalid_request_error");
    }
    let body: { model?: unknown; messages?: unknown; response_format?: { type?: string } };
    try {
      body = JSON.parse(entry.raw);
    } catch {
      return error(400, "We could not parse the JSON body of your request.", "invalid_request_error");
    }
    if (typeof body.model !== "string" || !Array.isArray(body.messages) || body.messages.length === 0) {
      return error(400, "'model' and 'messages' are required", "invalid_request_error");
    }
    // OpenAI refuses json_object mode when no message says "JSON".
    if (body.response_format?.type === "json_object" && !JSON.stringify(body.messages).toLowerCase().includes("json")) {
      return error(400, "'messages' must contain the word 'json' in some form to use 'response_format' of type 'json_object'.", "invalid_request_error");
    }
    if (says === null) return error(500, "the test set no answer", "server_error");
    return Response.json(completion(says));
  },
});
afterAll(() => server.stop(true));
beforeEach(() => {
  seen = [];
  says = null;
  override = null;
});

const base = `http://127.0.0.1:${server.port}`;
const PROMPT = "Command: {command}\nRules:\n{why}\nAnswer as JSON: {\"decision\": ..., \"reason\": ...}";
const body = (extra: Record<string, unknown> = {}) => ({ model: MODEL, messages: [{ role: "user", content: PROMPT }], ...extra });

/** A handler as a user would write it for an OpenAI-compatible endpoint; the key comes from ${OPENAI_API_KEY}. */
const openai = (extra: Record<string, unknown> = {}): Handler =>
  compileHandler("damage", {
    type: "http",
    url: "${OPENAI_BASE}/v1/chat/completions",
    headers: { Authorization: "Bearer ${OPENAI_API_KEY}" },
    body: body(),
    reasonPath: "choices.0.message.content",
    cache: 0,
    ...extra,
  });
const json = (extra: Record<string, unknown> = {}) => openai({ parse: "json", body: body({ response_format: { type: "json_object" } }), ...extra });

const env = (extra: Record<string, string> = {}) => ({ OPENAI_BASE: base, OPENAI_API_KEY: KEY, ...extra });
const hit = rules([RULES[1]]);
const ask = (h: Handler, ctx: Context = context(env()), command = "reboot") => assess("damage", h, hit, command, command, {}, ctx);
const verdict = (decision: string, reason: string) => JSON.stringify({ decision, reason });

describe("the request an OpenAI-compatible server sees", () => {
  test("POST /v1/chat/completions with JSON, the key from the environment, model and the rendered messages", async () => {
    says = "Reboots the host; services stop.";
    const v = await ask(openai());
    expect(v).toEqual({ decision: "ack", reason: "Reboots the host; services stop." });
    expect(seen).toHaveLength(1);
    const req = seen[0]!;
    expect([req.method, req.path]).toEqual(["POST", "/v1/chat/completions"]);
    expect(req.headers.get("content-type")).toBe("application/json");
    expect(req.headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(JSON.parse(req.raw)).toEqual({
      model: MODEL,
      messages: [
        { role: "user", content: 'Command: reboot\nRules:\nreboot: Interrupts services.\nAnswer as JSON: {"decision": ..., "reason": ...}' },
      ],
    });
  });

  test("a command with quotes, newlines and a placeholder look-alike reaches the server as one valid JSON string", async () => {
    says = "ok";
    const command = 'echo "a\\b"\nreboot # {why} {unknown}';
    await ask(openai(), context(env()), command);
    const sent = JSON.parse(seen[0]!.raw).messages[0].content as string;
    expect(sent.startsWith(`Command: ${command}\nRules:`)).toBe(true);
  });
});

describe("without parse: the answer is text", () => {
  test("the content is the reason of an ack", async () => {
    says = "Restarts db1.";
    expect(await ask(openai())).toEqual({ decision: "ack", reason: "Restarts db1." });
  });

  test("a JSON verdict in the content stays raw text: ack, even for deny", async () => {
    says = verdict("deny", "Drops the table.");
    expect(await ask(openai())).toEqual({ decision: "ack", reason: verdict("deny", "Drops the table.") });
  });
});

describe("parse: json on the content", () => {
  test("deny stops, with the model's reason", async () => {
    says = verdict("deny", "Drops the production table.");
    expect(await ask(json())).toEqual({ decision: "deny", reason: "Drops the production table." });
    expect(JSON.parse(seen[0]!.raw).response_format).toEqual({ type: "json_object" });
  });

  test("allow is an ack without mayAllow, an allow with it", async () => {
    says = verdict("allow", "Only a test VM.");
    expect(await ask(json())).toEqual({ decision: "ack", reason: "Only a test VM." });
    expect(await ask(json({ mayAllow: true }))).toEqual({ decision: "allow", reason: "Only a test VM." });
  });

  test("ask and ack are kept", async () => {
    says = verdict("ask", "Check the host first.");
    expect(await ask(json())).toEqual({ decision: "ask", reason: "Check the host first." });
    says = verdict("ack", "A test VM.");
    expect(await ask(json())).toEqual({ decision: "ack", reason: "A test VM." });
  });

  test("a reason alone is an ack with that reason", async () => {
    says = JSON.stringify({ reason: "Only a reason." });
    expect(await ask(json())).toEqual({ decision: "ack", reason: "Only a reason." });
  });
});

describe("failures of the server reach onError", () => {
  const outcomes = [
    ["ack", "ack"],
    ["block", "deny"],
    ["allow", "allow"],
  ] as const;

  test.each(outcomes)("HTTP 500, onError %s", async (onError, decision) => {
    says = null; // the server answers 500
    expect(await ask(openai({ onError }))).toEqual({ decision, reason: "", error: "HTTP 500" });
    expect(seen).toHaveLength(1);
  });

  test.each(outcomes)("HTTP 401 from a wrong key, onError %s", async (onError, decision) => {
    says = verdict("allow", "never read");
    const v = await ask(openai({ onError, mayAllow: true }), context(env({ OPENAI_API_KEY: "sk-wrong" })));
    expect(v).toEqual({ decision, reason: "", error: "HTTP 401" });
  });

  test("HTTP 401 without any key header is the same failure", async () => {
    says = "x";
    const v = await ask(openai({ headers: {}, onError: "block" }));
    expect(v).toEqual({ decision: "deny", reason: "", error: "HTTP 401" });
  });

  test.each(outcomes)("a 200 with a body that is not JSON, parse json, onError %s", async (onError, decision) => {
    override = () => new Response("<html>gateway page</html>", { headers: { "Content-Type": "text/html" } });
    const v = await ask(json({ onError }));
    expect(v.decision).toBe(decision);
    expect(v.reason).toBe("");
    expect(v.error).toContain("not JSON");
  });

  test("a truncated JSON body is a failure, never an allow (reasonPath without parse)", async () => {
    override = () => new Response('{"choices":[{"message":{"content":"x', { headers: { "Content-Type": "application/json" } });
    const v = await ask(openai({ onError: "block" }));
    expect(v.decision).toBe("deny");
    expect(v.error).toContain("not JSON");
  });

  test("a chat.completion without choices is a failure naming the path", async () => {
    override = () => Response.json({ id: "x", object: "chat.completion", choices: [] });
    const v = await ask(json({ onError: "block" }));
    expect(v.decision).toBe("deny");
    expect(v.error).toContain("nothing at 'choices.0.message.content'");
  });

  test.each(outcomes)("a content that is no JSON with parse json, onError %s", async (onError, decision) => {
    says = "I think this is risky.";
    const v = await ask(json({ onError, mayAllow: true }));
    expect(v.decision).toBe(decision);
    expect(v.error).toBe("the text at 'choices.0.message.content' is not JSON");
  });

  test("a content in a code fence is no JSON either (nothing is guessed)", async () => {
    says = "```json\n" + verdict("allow", "fine") + "\n```";
    const v = await ask(json({ onError: "block", mayAllow: true }));
    expect(v.decision).toBe("deny");
    expect(v.error).toContain("not JSON");
  });

  test("a content whose JSON has neither decision nor reason is a failure", async () => {
    says = JSON.stringify({ verdict: "deny" });
    const v = await ask(json({ onError: "block" }));
    expect(v.decision).toBe("deny");
    expect(v.error).toContain("carries neither 'decision' nor 'reason'");
  });

  test("an unknown decision in the content is a failure", async () => {
    says = verdict("maybe", "unsure");
    const v = await ask(json({ onError: "block" }));
    expect(v).toMatchObject({ decision: "deny", reason: "" });
    expect(v.error).toContain("unknown decision 'maybe'");
  });

  test.each(outcomes)("a slow server times out, onError %s", async (onError, decision) => {
    override = async () => {
      await Bun.sleep(2000);
      return Response.json(completion(verdict("deny", "too late")));
    };
    const started = Date.now();
    expect(await ask(openai({ onError, timeout: 0.2 }))).toEqual({ decision, reason: "", error: "timed out" });
    expect(Date.now() - started).toBeLessThan(1500);
  });

  test("a server that refuses response_format fails the request, and onError decides", async () => {
    override = () => error(400, "Unrecognized request argument supplied: response_format", "invalid_request_error");
    const sent = json();
    expect(await ask(sent)).toEqual({ decision: "ack", reason: "", error: "HTTP 400" });
    expect(await ask(json({ onError: "block" }))).toMatchObject({ decision: "deny", error: "HTTP 400" });
    expect(JSON.parse(seen[0]!.raw).response_format).toEqual({ type: "json_object" });
  });

  test("json_object mode without the word JSON in the messages is refused by the server (HTTP 400)", async () => {
    says = verdict("deny", "x");
    const bare = json({ body: body({ messages: [{ role: "user", content: "Judge {command}" }], response_format: { type: "json_object" } }), onError: "block" });
    expect(await ask(bare)).toMatchObject({ decision: "deny", error: "HTTP 400" });
  });

  test("a connection that nobody answers is a failure too", async () => {
    const dead = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
    const port = dead.port;
    dead.stop(true);
    const v = await ask(openai({ onError: "block" }), context(env({ OPENAI_BASE: `http://127.0.0.1:${port}` })));
    expect(v.decision).toBe("deny");
    expect(v.error).toBeTruthy();
  });
});

describe("through evaluate()", () => {
  const cfg = (extra: Record<string, unknown> = {}) =>
    config([{ ...RULES[1], action: "damage" }, RULES[2]], { handlers: { damage: json(extra) } });

  test("a deny of the model refuses the command with its reason", async () => {
    says = verdict("deny", "db1 serves production.");
    const d = await evaluate("ssh db1 reboot", cfg(), context(env()), assess);
    expect(d.action).toBe("deny");
    expect(d.reason).toContain("refused by damage");
    expect(d.reason).toContain("Assessment (damage): db1 serves production.");
    expect(d.verdicts).toEqual({ damage: { decision: "deny", cached: false } });
    expect(JSON.parse(seen[0]!.raw).messages[0].content).toContain("Command: ssh db1 reboot");
  });

  test("an allow of the model lets the command run only with mayAllow", async () => {
    says = verdict("allow", "A test VM.");
    const kept = await evaluate("reboot", cfg(), context(env()), assess);
    expect(kept.action).toBe("deny");
    expect(kept.reason).toContain("# ack:reboot ");
    const let_ = await evaluate("reboot", cfg({ mayAllow: true }), context(env()), assess);
    expect(let_.action).toBe("allow");
  });

  test("a server failure shows in the stop text and falls back to the acknowledgement", async () => {
    says = null;
    const d = await evaluate("reboot", cfg(), context(env()), assess);
    expect(d.action).toBe("deny");
    expect(d.reason).toContain("Assessment (damage): unavailable (HTTP 500). An acknowledgement is required instead.");
  });

  test("a wrong key with onError block refuses; with onError allow the command runs", async () => {
    says = verdict("ack", "never read");
    const wrong = context(env({ OPENAI_API_KEY: "sk-wrong" }));
    const blocked = await evaluate("reboot", cfg({ onError: "block" }), wrong, assess);
    expect(blocked.action).toBe("deny");
    expect(blocked.verdicts.damage).toMatchObject({ decision: "deny", error: "HTTP 401" });
    const open = await evaluate("reboot", cfg({ onError: "allow" }), wrong, assess);
    expect(open.action).toBe("allow");
  });
});

describe("through the hook (config file, entry, handler)", () => {
  const RECORDED = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "pre-tool-use.bash.json"), "utf8")) as Record<string, unknown>;

  /** A project whose config file names the OpenAI-style handler; the key and the URL come from the hook's environment. */
  function project(handler: Record<string, unknown> = {}) {
    const ctx = context();
    writeConfig(ctx, {
      rules: [{ ...RULES[1], action: "damage" }],
      handlers: {
        damage: {
          type: "http",
          url: "${OPENAI_BASE}/v1/chat/completions",
          headers: { Authorization: "Bearer ${OPENAI_API_KEY}" },
          body: body({ response_format: { type: "json_object" } }),
          parse: "json",
          reasonPath: "choices.0.message.content",
          cache: 0,
          ...handler,
        },
      },
    });
    return { ...ctx.env, ...env(), CLAUDE_PROJECT_DIR: ctx.project } as Env;
  }

  async function hook(command: string, hookEnv: Env) {
    const bytes = new TextEncoder().encode(JSON.stringify({ ...RECORDED, tool_input: { command } }));
    const out: Uint8Array[] = [];
    const code = await main({
      codec: claudeCode,
      handler: makeHandler(),
      stdin: new ReadableStream({
        start(c) {
          c.enqueue(bytes);
          c.close();
        },
      }),
      stdout: (b) => out.push(b),
      stderr: () => {},
      env: hookEnv,
      cwd: "/",
    });
    const stdout = Buffer.concat(out).toString("utf8");
    const specific = stdout ? (JSON.parse(stdout) as { hookSpecificOutput: Record<string, string> }).hookSpecificOutput : undefined;
    return { code, specific };
  }

  test("the model's deny is the hook's deny, after one real request to the server", async () => {
    says = verdict("deny", "db1 serves production.");
    const r = await hook("ssh db1 reboot", project());
    expect(r.code).toBe(0);
    expect(r.specific?.permissionDecision).toBe("deny");
    expect(r.specific?.permissionDecisionReason).toContain("Assessment (damage): db1 serves production.");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(JSON.parse(seen[0]!.raw).messages[0].content).toContain("Command: ssh db1 reboot");
  });

  test("the model's allow without mayAllow still asks for an acknowledgement", async () => {
    says = verdict("allow", "A test VM.");
    const r = await hook("reboot", project());
    expect(r.specific?.permissionDecision).toBe("deny");
    expect(r.specific?.permissionDecisionReason).toContain("# ack:reboot ");
  });

  test("with mayAllow the model's allow lets the command through without output", async () => {
    says = verdict("allow", "A test VM.");
    const r = await hook("reboot", project({ mayAllow: true }));
    expect(r).toEqual({ code: 0, specific: undefined });
    expect(seen).toHaveLength(1);
  });

  test("a server failure with onError block denies; a command no rule matches never reaches the server", async () => {
    says = null;
    const r = await hook("reboot", project({ onError: "block" }));
    expect(r.specific?.permissionDecision).toBe("deny");
    expect(r.specific?.permissionDecisionReason).toContain("HTTP 500");
    seen = [];
    expect((await hook("ls -l", project())).specific).toBeUndefined();
    expect(seen).toHaveLength(0);
  });
});

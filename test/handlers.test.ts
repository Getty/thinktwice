import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { ConfigError, compileHandler, stateDir } from "../src/config.ts";
import { evaluate } from "../src/core.ts";
import { HandlerError, assess, buildPayload, interpret, render } from "../src/handlers.ts";
import type { Context, Handler } from "../src/types.ts";
import { VERSION } from "../src/version.ts";
import { RULES, config, context, rules } from "./lib/helper.ts";

interface Seen {
  method: string;
  path: string;
  headers: Headers;
  body: string;
}

let seen: Seen[] = [];
let reply: (body: string) => Response | Promise<Response> = () => new Response("");

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const body = await req.text();
    seen.push({ method: req.method, path: new URL(req.url).pathname, headers: req.headers, body });
    return reply(body);
  },
});
afterAll(() => server.stop(true));
beforeEach(() => {
  seen = [];
  reply = () => new Response("");
});

const url = (path = "/assess") => `http://127.0.0.1:${server.port}${path}`;
const http = (extra: Record<string, unknown> = {}): Handler =>
  compileHandler("damage", { type: "http", url: url(), cache: 0, ...extra });
const hit = rules([RULES[1]]);
const ask = (h: Handler, ctx: Context = context(), command = "reboot") => assess("damage", h, hit, command, command, {}, ctx);

describe("payload", () => {
  test("carries the command, the matched rules, their acknowledgements and the session", () => {
    const ctx = { ...context(), agentType: "Explore", permissionMode: "bypassPermissions" };
    const p = buildPayload(rules([RULES[0], RULES[1]]), "zfs destroy x && reboot", { reboot: "approved", other: "not matched" }, ctx);
    expect(p).toEqual({
      thinktwice: 1,
      tool: "Bash",
      command: "zfs destroy x && reboot",
      rules: [
        { id: "zfs-destroy", why: "Deletes data for good." },
        { id: "reboot", why: "Interrupts services.", check: "Which host?" },
      ],
      acks: { reboot: "approved" },
      cwd: ctx.cwd!,
      project: ctx.project,
      session_id: "s1",
      agent_type: "Explore",
      permission_mode: "bypassPermissions",
    });
  });

  test("what the context lacks is null", () => {
    const { cwd: _cwd, sessionId: _s, ...ctx } = context();
    const p = buildPayload(hit, "reboot", {}, ctx);
    expect([p.cwd, p.session_id, p.agent_type, p.permission_mode]).toEqual([null, null, null, null]);
  });

  test("render fills the placeholders in every string of a template", () => {
    const ctx = context();
    const p = buildPayload(rules([RULES[0], RULES[1]]), "zfs destroy x && reboot", {}, ctx);
    const out = render(
      { model: "m", n: 1, ok: true, none: null, messages: [{ content: "{command}|{rules}|{cwd}|{project}|{other}" }], why: "{why}", check: "{check}", all: "{payload}" },
      p,
    ) as Record<string, unknown>;
    expect(out.model).toBe("m");
    expect([out.n, out.ok, out.none]).toEqual([1, true, null]);
    expect((out.messages as { content: string }[])[0]!.content).toBe(
      `zfs destroy x && reboot|zfs-destroy, reboot|${ctx.cwd}|${ctx.project}|{other}`,
    );
    expect(out.why).toBe("zfs-destroy: Deletes data for good.\nreboot: Interrupts services.");
    expect(out.check).toBe("reboot: Which host?");
    expect(JSON.parse(out.all as string)).toEqual(p);
  });
});

describe("interpret", () => {
  const plain = http();

  test.each([
    [{ decision: "DENY ", reason: "  Deletes rpool.  " }, "deny", "Deletes rpool."],
    ['{"decision":"ask","reason":"Ask first."}', "ask", "Ask first."],
    [{ reason: "Only a reason." }, "ack", "Only a reason."],
    [{ decision: "allow" }, "allow", ""],
    ["Plain text is the reason.", "ack", "Plain text is the reason."],
    ['"a JSON string is text"', "ack", '"a JSON string is text"'],
    [{ decision: "ack", reason: { lines: ["a", "b"] } }, "ack", '{"lines":["a","b"]}'],
  ])("%j", (answer, decision, reason) => {
    expect(interpret(plain, answer)).toEqual({ decision: decision as "ack", reason });
  });

  test("a long reason is cut", () => {
    expect(interpret(plain, "x".repeat(5000)).reason).toHaveLength(4000);
  });

  test.each([
    ["", "neither"],
    ["   ", "neither"],
    [{ verdict: "deny" }, "neither"],
    ["[1,2]", "neither"],
    [{ decision: "maybe" }, "unknown decision 'maybe'"],
  ])("rejects %j", (answer, message) => {
    expect(() => interpret(plain, answer)).toThrow(message);
  });

  test("reasonPath and decisionPath dig into the answer", () => {
    const h = http({ reasonPath: "choices.0.message.content", decisionPath: "meta.verdict" });
    const answer = { choices: [{ message: { content: "From the model." } }], meta: { verdict: "Ask" } };
    expect(interpret(h, answer)).toEqual({ decision: "ask", reason: "From the model." });
    expect(interpret(http({ reasonPath: "a" }), { a: "x" })).toEqual({ decision: "ack", reason: "x" });
    expect(interpret(http({ decisionPath: "d" }), { d: "deny" })).toEqual({ decision: "deny", reason: "" });
  });

  test("a path that leads nowhere, or text where JSON is expected, is an error", () => {
    expect(() => interpret(http({ reasonPath: "choices.1.text" }), { choices: [{ text: "x" }] })).toThrow("nothing at 'choices.1.text'");
    expect(() => interpret(http({ reasonPath: "a.b" }), { a: "string" })).toThrow("nothing at");
    expect(() => interpret(http({ reasonPath: "a" }), "plain text")).toThrow("not JSON");
  });
});

describe("parse: json", () => {
  const content = (text: unknown) => ({ choices: [{ message: { content: text } }] });
  const json = (extra: Record<string, unknown> = {}) => http({ parse: "json", reasonPath: "choices.0.message.content", ...extra });
  const verdict = JSON.stringify({ decision: "deny", reason: "Drops the production table." });

  test("the string at reasonPath is decoded once and read like a direct answer", () => {
    expect(interpret(json(), content(verdict))).toEqual({ decision: "deny", reason: "Drops the production table." });
  });

  test("decisionPath alone names the same place", () => {
    const h = http({ parse: "json", decisionPath: "choices.0.message.content" });
    expect(interpret(h, content(verdict))).toEqual({ decision: "deny", reason: "Drops the production table." });
  });

  test("an object already at the path is read the same way", () => {
    expect(interpret(json(), content({ decision: "ask", reason: "Which host?" }))).toEqual({ decision: "ask", reason: "Which host?" });
  });

  test("only a reason is an ack with that reason, a decision alone has no reason", () => {
    expect(interpret(json(), content('{"reason":"Reboots db1."}'))).toEqual({ decision: "ack", reason: "Reboots db1." });
    expect(interpret(json(), content('{"decision":"deny"}'))).toEqual({ decision: "deny", reason: "" });
  });

  test.each([
    ["a fenced block", "```json\n" + verdict + "\n```"],
    ["prose", "This could drop a table."],
    ["prose around JSON", "Verdict: " + verdict],
    ["an empty string", ""],
    ["a JSON string that is not an object", '"deny"'],
    ["a JSON array", "[1,2]"],
    ["JSON without decision and reason", '{"verdict":"deny"}'],
  ])("%s is a handler failure", (_name, text) => {
    expect(() => interpret(json(), content(text))).toThrow(HandlerError);
  });

  test("an unknown decision is a handler failure", () => {
    expect(() => interpret(json(), content('{"decision":"maybe","reason":"x"}'))).toThrow("unknown decision 'maybe'");
  });

  test("without parse a JSON string at reasonPath stays the raw reason of an ack", () => {
    const h = http({ reasonPath: "choices.0.message.content" });
    expect(interpret(h, content(verdict))).toEqual({ decision: "ack", reason: verdict });
  });

  test("the failure text no longer sends the agent to reasonPath", () => {
    let message = "";
    try {
      interpret(http(), { verdict: "deny" });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain("neither 'decision' nor 'reason'");
    expect(message).not.toContain("reasonPath");
  });

  test("OpenAI style over HTTP: a deny stops, allow needs mayAllow", async () => {
    reply = () => Response.json(content(verdict));
    expect(await ask(json())).toEqual({ decision: "deny", reason: "Drops the production table." });
    const allow = JSON.stringify({ decision: "allow", reason: "Only a test VM." });
    reply = () => Response.json(content(allow));
    expect(await ask(json())).toEqual({ decision: "ack", reason: "Only a test VM." });
    expect(await ask(json({ mayAllow: true }))).toEqual({ decision: "allow", reason: "Only a test VM." });
  });

  test("over HTTP a fenced answer goes to onError", async () => {
    reply = () => Response.json(content("```json\n" + verdict + "\n```"));
    const v = await ask(json({ onError: "block" }));
    expect(v.decision).toBe("deny");
    expect(v.error).toBeTruthy();
    expect((await ask(json())).decision).toBe("ack");
  });

  test.each([
    ["an unknown value", { parse: "yaml", reasonPath: "a" }, "parse"],
    ["a non-string value", { parse: true, reasonPath: "a" }, "parse"],
    ["no path", { parse: "json" }, "reasonPath"],
    ["two different paths", { parse: "json", reasonPath: "a", decisionPath: "b" }, "same"],
  ])("config: %s is a ConfigError", (_name, extra, word) => {
    expect(() => compileHandler("damage", { type: "http", url: url(), ...extra })).toThrow(ConfigError);
    expect(() => compileHandler("damage", { type: "http", url: url(), ...extra })).toThrow(word);
  });

  test("config: parse json with one path, or the same path twice, is valid", () => {
    expect(compileHandler("d", { type: "http", url: url(), parse: "json", reasonPath: "a" }).parse).toBe("json");
    expect(compileHandler("d", { type: "http", url: url(), parse: "json", reasonPath: "a", decisionPath: "a" }).parse).toBe("json");
  });
});

describe("http handler", () => {
  test("posts the payload as JSON and reads a JSON answer", async () => {
    reply = () => Response.json({ decision: "deny", reason: "Restarts the database host." });
    const ctx = context();
    expect(await ask(http(), ctx)).toEqual({ decision: "deny", reason: "Restarts the database host." });
    expect(seen).toHaveLength(1);
    const req = seen[0]!;
    expect([req.method, req.path]).toEqual(["POST", "/assess"]);
    expect(req.headers.get("content-type")).toBe("application/json");
    expect(req.headers.get("user-agent")).toBe(`thinktwice/${VERSION}`);
    expect(JSON.parse(req.body)).toEqual(JSON.parse(JSON.stringify(buildPayload(hit, "reboot", {}, ctx))));
  });

  test("headers and the URL take ${VAR} from the environment", async () => {
    reply = () => Response.json({ reason: "ok" });
    const h = http({ url: `http://127.0.0.1:\${PORT}/x`, headers: { Authorization: "Bearer ${TOKEN}", "X-Fixed": "1" } });
    await ask(h, context({ PORT: String(server.port), TOKEN: "s3cret" }));
    expect(seen[0]!.path).toBe("/x");
    expect(seen[0]!.headers.get("authorization")).toBe("Bearer s3cret");
    expect(seen[0]!.headers.get("x-fixed")).toBe("1");
  });

  test("a variable that is not set is a handler failure", async () => {
    const v = await ask(http({ url: "http://127.0.0.1:${NO_SUCH_PORT}/x" }));
    expect(v).toEqual({ decision: "ack", reason: "", error: "environment variable NO_SUCH_PORT is not set" });
    expect(seen).toHaveLength(0);
  });

  test("a body template replaces the payload, reasonPath reads the answer (OpenAI style)", async () => {
    reply = () => Response.json({ choices: [{ index: 0, message: { role: "assistant", content: "Reboots db1; 40 services stop." } }] });
    const h = http({
      body: { model: "small", messages: [{ role: "user", content: "Command: {command}\nRules:\n{why}" }] },
      reasonPath: "choices.0.message.content",
    });
    expect(await ask(h)).toEqual({ decision: "ack", reason: "Reboots db1; 40 services stop." });
    expect(JSON.parse(seen[0]!.body)).toEqual({
      model: "small",
      messages: [{ role: "user", content: "Command: reboot\nRules:\nreboot: Interrupts services." }],
    });
  });

  test("a plain text answer is the reason of an ack", async () => {
    reply = () => new Response("Restarts the host.\n", { headers: { "Content-Type": "text/plain" } });
    expect(await ask(http())).toEqual({ decision: "ack", reason: "Restarts the host." });
  });

  test("allow counts only with mayAllow", async () => {
    reply = () => Response.json({ decision: "allow", reason: "Only a test VM." });
    expect(await ask(http())).toEqual({ decision: "ack", reason: "Only a test VM." });
    expect(await ask(http({ mayAllow: true }))).toEqual({ decision: "allow", reason: "Only a test VM." });
  });

  test.each([
    ["ack", "ack"],
    ["block", "deny"],
    ["allow", "allow"],
  ])("an HTTP error with onError %s gives %s", async (onError, decision) => {
    reply = () => new Response("down for maintenance", { status: 503 });
    expect(await ask(http({ onError }))).toEqual({ decision: decision as "ack", reason: "", error: "HTTP 503" });
  });

  test("an answer it cannot read is a handler failure", async () => {
    reply = () => Response.json({ verdict: "deny" });
    const v = await ask(http({ onError: "block" }));
    expect(v.decision).toBe("deny");
    expect(v.error).toContain("neither 'decision' nor 'reason'");
  });

  test("a redirect is refused, not followed", async () => {
    reply = () => new Response(null, { status: 302, headers: { Location: url("/elsewhere") } });
    const v = await ask(http());
    expect(v.decision).toBe("ack");
    expect(v.error).toBeTruthy();
    expect(seen.map((s) => s.path)).toEqual(["/assess"]);
  });

  test("a slow handler times out", async () => {
    reply = async () => {
      await Bun.sleep(2000);
      return Response.json({ decision: "allow" });
    };
    const started = Date.now();
    expect(await ask(http({ timeout: 0.2 }))).toEqual({ decision: "ack", reason: "", error: "timed out" });
    expect(Date.now() - started).toBeLessThan(1500);
  });
});

describe("verdict cache", () => {
  const cached = (extra: Record<string, unknown> = {}) => http({ cache: 60, ...extra });
  const cacheDir = (ctx: Context) => join(stateDir(ctx), "cache");

  test("the same command in the same session is asked once", async () => {
    reply = () => Response.json({ decision: "deny", reason: "Restarts the host." });
    const ctx = context();
    expect(await ask(cached(), ctx)).toEqual({ decision: "deny", reason: "Restarts the host." });
    expect(await ask(cached(), ctx)).toEqual({ decision: "deny", reason: "Restarts the host.", cached: true });
    expect(seen).toHaveLength(1);
  });

  test("another session, command or handler asks again", async () => {
    reply = () => Response.json({ decision: "deny", reason: "x" });
    const ctx = context();
    await ask(cached(), ctx);
    await ask(cached(), { ...ctx, sessionId: "s2" });
    await ask(cached(), ctx, "reboot now");
    await assess("other", cached(), hit, "reboot", "reboot", {}, ctx);
    expect(seen).toHaveLength(4);
  });

  test("a failure is not kept", async () => {
    const ctx = context();
    reply = () => new Response("", { status: 500 });
    expect((await ask(cached(), ctx)).error).toBe("HTTP 500");
    reply = () => Response.json({ decision: "deny", reason: "x" });
    expect(await ask(cached(), ctx)).toEqual({ decision: "deny", reason: "x" });
    expect(seen).toHaveLength(2);
  });

  test("the verdict kept is the one returned: allow without mayAllow stays an ack", async () => {
    reply = () => Response.json({ decision: "allow", reason: "x" });
    const ctx = context();
    await ask(cached(), ctx);
    expect(await ask(cached(), ctx)).toEqual({ decision: "ack", reason: "x", cached: true });
  });

  // k32: the cache hit must not outlive the handler settings that decided the verdict.
  test("a kept allow is not reused once the handler no longer has mayAllow (k32)", async () => {
    reply = () => Response.json({ decision: "allow", reason: "x" });
    const ctx = context();
    expect(await ask(cached({ mayAllow: true }), ctx)).toEqual({ decision: "allow", reason: "x" });
    const second = await ask(cached({ mayAllow: false }), ctx);
    expect(second.decision).toBe("ack");
  });

  test("a changed decision-relevant handler setting does not reuse the old entry (k32)", async () => {
    reply = () => Response.json({ decision: "deny", reason: "x" });
    const ctx = context();
    await ask(cached(), ctx);
    expect(seen).toHaveLength(1);
    const moved = await ask(cached({ url: url("/assess2") }), ctx);
    expect(moved.cached).toBeUndefined();
    expect(seen).toHaveLength(2);
    const parsed = await ask(cached({ parse: "json", reasonPath: "reason" }), ctx);
    expect(parsed.cached).toBeUndefined();
    expect(seen).toHaveLength(3);
  });

  test("an entry older than the handler's cache time is asked again", async () => {
    reply = () => Response.json({ decision: "deny", reason: "x" });
    const ctx = context();
    await ask(cached(), ctx);
    const [file] = readdirSync(cacheDir(ctx));
    const path = join(cacheDir(ctx), file!);
    const entry = JSON.parse(readFileSync(path, "utf8")) as { ts: number };
    writeFileSync(path, JSON.stringify({ ...entry, ts: entry.ts - 61 }));
    expect((await ask(cached(), ctx)).cached).toBeUndefined();
    expect(seen).toHaveLength(2);
  });

  test("a damaged entry is ignored", async () => {
    reply = () => Response.json({ decision: "deny", reason: "x" });
    const ctx = context();
    await ask(cached(), ctx);
    const [file] = readdirSync(cacheDir(ctx));
    writeFileSync(join(cacheDir(ctx), file!), JSON.stringify({ ts: Date.now() / 1000, decision: "shrug" }));
    expect((await ask(cached(), ctx)).cached).toBeUndefined();
  });

  test("files older than a day are removed when a verdict is stored", async () => {
    reply = () => Response.json({ decision: "deny", reason: "x" });
    const ctx = context();
    await ask(cached(), ctx);
    const [old] = readdirSync(cacheDir(ctx));
    const day = Date.now() / 1000 - 86_401;
    utimesSync(join(cacheDir(ctx), old!), day, day);
    await ask(cached(), ctx, "reboot now");
    expect(readdirSync(cacheDir(ctx))).not.toContain(old);
    expect(readdirSync(cacheDir(ctx))).toHaveLength(1);
  });

  test("cache 0 keeps nothing", async () => {
    reply = () => Response.json({ decision: "deny", reason: "x" });
    const ctx = context();
    await ask(http(), ctx);
    await ask(http(), ctx);
    expect(seen).toHaveLength(2);
    expect(existsSync(cacheDir(ctx))).toBe(false);
  });
});

describe("verdict cache across an acknowledged resend", () => {
  // The real path: evaluate() hands assess() the text after checkedText(), i.e. without the ack lines.
  // The handler answers "ack", so the resend with the ack line is what lets the command through.
  const cfg = () => config([{ ...RULES[1], action: "damage" }], { handlers: { damage: http({ cache: 60 }) } });
  const ACK = "# ack:reboot approved by the user, host checked";
  const cacheDir = (ctx: Context) => join(stateDir(ctx), "cache");
  const stop = (command: string, ctx: Context) => evaluate(command, cfg(), ctx, assess);
  beforeEach(() => {
    reply = () => Response.json({ decision: "ack", reason: "Restarts db1." });
  });

  test("a leading ack line does not change the key: no second request, same verdict", async () => {
    const ctx = context();
    const first = await stop("ssh db1 reboot", ctx);
    expect(first.action).toBe("deny");
    const resend = await stop(`${ACK}\nssh db1 reboot`, ctx);
    expect(seen).toHaveLength(1);
    expect(resend.verdicts).toEqual({ damage: { decision: "ack", cached: true } });
    expect(resend.action).toBe("allow");
    expect(readdirSync(cacheDir(ctx))).toHaveLength(1);
  });

  // The deny message asks for "this first line": a resend built from it is accepted and cached.
  test("a resend built from the deny message's first line is accepted and hits the cache", async () => {
    const ctx = context();
    const command = "ssh db1 reboot";
    const first = await stop(command, ctx);
    expect(first.action).toBe("deny");
    expect(first.reason).toContain("this first line");
    const line = first.reason.match(/^ +(# ack:reboot <[^\n]*>)$/m)![1]!;
    const resend = await stop(`${line.replace(/<[^\n]*>/, "approved by the user, host db1 checked")}\n${command}`, ctx);
    expect(seen).toHaveLength(1);
    expect(resend.verdicts).toEqual({ damage: { decision: "ack", cached: true } });
    expect(resend.action).toBe("allow");
    expect(resend.acked).toEqual(["reboot"]);
  });

  // k12: only a leading ack line counts. A trailing or middle one is text: it changes the key
  // (it stays in the checked text) and acknowledges nothing, so the command is still denied.
  test("a trailing ack line is text: its own key, nothing acknowledged", async () => {
    const ctx = context();
    await stop("ssh db1 reboot", ctx);
    const resend = await stop(`ssh db1 reboot\n${ACK}`, ctx);
    expect(seen).toHaveLength(2);
    expect(resend.action).toBe("deny");
    expect(resend.acked).toEqual([]);
    expect(readdirSync(cacheDir(ctx))).toHaveLength(2);
  });

  test("an ack line after the first command line is text: its own key, nothing acknowledged", async () => {
    const ctx = context();
    await stop("echo before\nssh db1 reboot", ctx);
    const resend = await stop(`echo before\n${ACK}\nssh db1 reboot`, ctx);
    expect(seen).toHaveLength(2);
    expect(resend.action).toBe("deny");
    expect(resend.acked).toEqual([]);
    expect(readdirSync(cacheDir(ctx))).toHaveLength(2);
  });

  test("an indented leading ack line and CRLF do not change the key", async () => {
    const ctx = context();
    await stop("ssh db1 reboot\r\nls", ctx);
    const resend = await stop(`  \t${ACK}\r\nssh db1 reboot\r\nls`, ctx);
    expect(seen).toHaveLength(1);
    expect(resend.verdicts.damage!.cached).toBe(true);
    expect(resend.action).toBe("allow");
  });

  test("two ack lines, or one with an id list, do not change the key", async () => {
    const ctx = context();
    await stop("ssh db1 reboot", ctx);
    await stop(`# ack:other,reboot first reason here\n${ACK}\nssh db1 reboot`, ctx);
    await stop(`${ACK}\n# ack:zfs-destroy second reason here\nssh db1 reboot`, ctx);
    expect(seen).toHaveLength(1);
    expect(readdirSync(cacheDir(ctx))).toHaveLength(1);
  });

  test("an ack comment on the command's own line is text: its own key, nothing acknowledged", async () => {
    const ctx = context();
    await stop("ssh db1 reboot", ctx);
    const resend = await stop(`ssh db1 reboot ${ACK}`, ctx);
    expect(seen).toHaveLength(2);
    expect(resend.action).toBe("deny");
    expect(resend.acked).toEqual([]);
    expect(readdirSync(cacheDir(ctx))).toHaveLength(2);
  });

  test("an empty line between the ack line and the command is part of the key", async () => {
    const ctx = context();
    await stop("ssh db1 reboot", ctx);
    await stop(`${ACK}\n\nssh db1 reboot`, ctx);
    expect(seen).toHaveLength(2);
  });

  test("a command that differs in real content still gets its own key", async () => {
    const ctx = context();
    await stop("ssh db1 reboot", ctx);
    await stop(`${ACK}\nssh db2 reboot`, ctx);
    expect(seen).toHaveLength(2);
    expect(readdirSync(cacheDir(ctx))).toHaveLength(2);
  });

  // "Meaningful" = anything checkedText() keeps: the text of the command itself. Only the ack lines
  // and the line break they occupy go away. Other comments, blank lines between commands and
  // newlines inside a quoted string or a heredoc body that reaches a shell stay part of the key.
  test("other comments are part of the key", async () => {
    const ctx = context();
    await stop("ssh db1 reboot", ctx);
    await stop("# note: maintenance window\nssh db1 reboot", ctx);
    await stop("# ack: no id, so no ack line\nssh db1 reboot", ctx);
    expect(seen).toHaveLength(3);
  });

  test("newlines inside a quoted string are part of the key", async () => {
    const ctx = context();
    await stop('ssh db1 "echo a\n\nb; reboot"', ctx);
    await stop(`${ACK}\nssh db1 "echo a\nb; reboot"`, ctx);
    expect(seen).toHaveLength(2);
    await stop(`${ACK}\nssh db1 "echo a\n\nb; reboot"`, ctx);
    expect(seen).toHaveLength(2);
  });

  test("a heredoc body that feeds a shell is part of the key", async () => {
    const ctx = context();
    await stop("ssh db1 <<EOF\nreboot\nEOF", ctx);
    await stop(`${ACK}\nssh db1 <<EOF\nreboot\n\nEOF`, ctx);
    expect(seen).toHaveLength(2);
    // the same heredoc as the first, now with a trailing ack: the ack is text, a third key
    await stop(`ssh db1 <<EOF\nreboot\nEOF\n${ACK}`, ctx);
    expect(seen).toHaveLength(3);
  });
});

describe("a handler in evaluate", () => {
  const cfg = (extra: Record<string, unknown> = {}) =>
    config([{ ...RULES[1], action: "damage" }, RULES[2]], { handlers: { damage: http(extra) } });

  test("its deny refuses with the assessment", async () => {
    reply = () => Response.json({ decision: "deny", reason: "db1 serves production." });
    const d = await evaluate("ssh db1 reboot", cfg(), context(), assess);
    expect(d.action).toBe("deny");
    expect(d.reason).toContain("⛔ [reboot] refused by damage: Interrupts services.");
    expect(d.reason).toContain("Assessment (damage): db1 serves production.");
    expect(d.verdicts).toEqual({ damage: { decision: "deny", cached: false } });
  });

  test("its ack asks for an acknowledgement, which then clears the command", async () => {
    reply = () => Response.json({ decision: "ack", reason: "A test VM." });
    const d = await evaluate("reboot", cfg(), context(), assess);
    expect(d.action).toBe("deny");
    expect(d.reason).toContain("Assessment (damage): A test VM.");
    expect(d.reason).toContain("# ack:reboot ");
    const acked = await evaluate("# ack:reboot the user asked to restart the test VM\nreboot", cfg(), context(), assess);
    expect(acked.action).toBe("allow");
    expect(JSON.parse(seen[1]!.body).acks).toEqual({ reboot: "the user asked to restart the test VM" });
  });

  test("its failure is shown and falls back to an acknowledgement", async () => {
    reply = () => new Response("", { status: 500 });
    const d = await evaluate("reboot", cfg(), context(), assess);
    expect(d.action).toBe("deny");
    expect(d.reason).toContain("Assessment (damage): unavailable (HTTP 500). An acknowledgement is required instead.");
    expect(d.verdicts).toEqual({ damage: { decision: "ack", cached: false, error: "HTTP 500" } });
  });

  test("with mayAllow its allow lets the command run", async () => {
    reply = () => Response.json({ decision: "allow", reason: "A test VM." });
    const d = await evaluate("reboot", cfg({ mayAllow: true }), context(), assess);
    expect(d.action).toBe("allow");
    expect(d.reason).toBe("");
  });

  test("a command a block rule refuses anyway is not sent", async () => {
    const d = await evaluate("rm -rf / ; reboot", cfg(), context(), assess);
    expect(d.action).toBe("deny");
    expect(d.reason).toContain("⛔ [rm-rf-root] blocked");
    expect(d.reason).toContain("⚠ [reboot]");
    expect(seen).toHaveLength(0);
  });
});

describe("the tool (k42)", () => {
  test("the payload names the tool, Bash when the context names none", () => {
    expect(buildPayload(hit, "reboot", {}, context())).toMatchObject({ tool: "Bash" });
    expect(buildPayload(hit, "reboot", {}, { ...context(), tool: "Bash" })).toMatchObject({ tool: "Bash" });
    expect(buildPayload(hit, "reboot", {}, { ...context(), tool: "PowerShell" })).toMatchObject({ tool: "PowerShell" });
  });

  test("the handler receives it", async () => {
    reply = () => Response.json({ decision: "ack", reason: "x" });
    await ask(http(), { ...context(), tool: "PowerShell" });
    expect(JSON.parse(seen[0]!.body)).toMatchObject({ tool: "PowerShell", command: "reboot" });
  });

  test("the verdict cache does not share a verdict between the two tools", async () => {
    reply = () => Response.json({ decision: "ack", reason: "x" });
    const ctx = context();
    const cached = () => http({ cache: 60 });
    await ask(cached(), ctx);
    expect((await ask(cached(), { ...ctx, tool: "Bash" })).cached).toBe(true);
    expect((await ask(cached(), { ...ctx, tool: "PowerShell" })).cached).toBeUndefined();
    expect((await ask(cached(), { ...ctx, tool: "PowerShell" })).cached).toBe(true);
    expect(seen).toHaveLength(2);
  });
});

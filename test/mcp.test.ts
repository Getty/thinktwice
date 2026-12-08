import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

import { compileHandler } from "../src/config.ts";
import { assess, buildPayload } from "../src/handlers.ts";
import { findServer } from "../src/mcp.ts";
import type { Context, Handler } from "../src/types.ts";
import { VERSION } from "../src/version.ts";
import { RULES, context, rules, tmp } from "./lib/helper.ts";

type Json = Record<string, unknown>;

interface Call {
  verb: string;
  method?: string;
  params?: Json;
  session: string | null;
  version: string | null;
  accept: string | null;
  auth: string | null;
}

let calls: Call[] = [];
let mode: "json" | "sse" | "sse-without-answer" = "json";
let status = 200;
let toolResult: Json = {};

/** A stream that hands out its text a few bytes at a time. */
function trickle(text: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  let at = 0;
  return new ReadableStream({
    pull(controller) {
      if (at >= bytes.length) return controller.close();
      controller.enqueue(bytes.slice(at, at + 7));
      at += 7;
    },
  });
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const call: Call = {
      verb: req.method,
      session: req.headers.get("mcp-session-id"),
      version: req.headers.get("mcp-protocol-version"),
      accept: req.headers.get("accept"),
      auth: req.headers.get("authorization"),
    };
    calls.push(call);
    if (req.method === "DELETE") return new Response(null, { status: 204 });
    if (status !== 200) return new Response("no", { status });
    const msg = (await req.json()) as Json;
    call.method = msg.method as string;
    call.params = msg.params as Json;
    if (msg.id === undefined) return new Response(null, { status: 202 });

    let answer: Json;
    const headers: Record<string, string> = {};
    if (msg.method === "initialize") {
      headers["Mcp-Session-Id"] = "sess-1";
      answer = { jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } } };
    } else if ((msg.params as Json).name === "assess") {
      answer = { jsonrpc: "2.0", id: msg.id, result: toolResult };
    } else {
      answer = { jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: `unknown tool ${(msg.params as Json).name}` } };
    }
    if (mode === "json" || msg.method === "initialize") return Response.json(answer, { headers });

    // SSE: a comment, a notification, a broken event, a stray answer, then
    // the answer spread over several data lines, with CRLF line ends.
    const note = JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } });
    const stray = JSON.stringify({ jsonrpc: "2.0", id: 999, result: {} });
    const data = JSON.stringify(answer, null, 1).split("\n").map((l) => `data: ${l}`).join("\r\n");
    const events = [": keep-alive", `event: message\r\ndata: ${note}`, "data: not json", `data:${stray}`];
    if (mode === "sse") events.push(`event: message\r\n${data}`);
    const body = events.map((e) => e + "\r\n\r\n").join("");
    return new Response(trickle(body), { headers: { ...headers, "Content-Type": "text/event-stream; charset=utf-8" } });
  },
});
afterAll(() => server.stop(true));
beforeEach(() => {
  calls = [];
  mode = "json";
  status = 200;
  toolResult = { content: [{ type: "text", text: "Assessment." }] };
});

const url = () => `http://127.0.0.1:${server.port}/mcp`;
const FIXTURE = join(import.meta.dir, "fixtures", "mcp-stdio.ts");
const hit = rules([RULES[1]]);

const mcp = (extra: Record<string, unknown> = {}): Handler =>
  compileHandler("damage", { type: "mcp", url: url(), tool: "assess", cache: 0, timeout: 10, ...extra });
const stdio = (fixtureMode: string, extra: Record<string, unknown> = {}): Handler =>
  compileHandler("damage", {
    type: "mcp",
    command: [process.execPath, FIXTURE],
    env: { FIXTURE_MODE: fixtureMode, FIXTURE_TOKEN: "${TOKEN:-none}" },
    tool: "assess",
    cache: 0,
    timeout: 10,
    ...extra,
  });
const ask = (h: Handler, ctx: Context = context()) => assess("damage", h, hit, "reboot", "reboot", {}, ctx);

describe("MCP over streamable HTTP", () => {
  test("a JSON answer: initialize, initialized, tools/call, then the session is closed", async () => {
    const ctx = context();
    expect(await ask(mcp(), ctx)).toEqual({ decision: "ack", reason: "Assessment." });
    expect(calls.map((c) => `${c.verb} ${c.method ?? ""}`.trim())).toEqual([
      "POST initialize",
      "POST notifications/initialized",
      "POST tools/call",
      "DELETE",
    ]);
    expect(calls.map((c) => c.session)).toEqual([null, "sess-1", "sess-1", "sess-1"]);
    expect(calls.map((c) => c.version)).toEqual([null, "2025-03-26", "2025-03-26", "2025-03-26"]);
    expect(calls[0]!.accept).toBe("application/json, text/event-stream");
    expect(calls[0]!.params).toEqual({ protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "thinktwice", version: VERSION } });
    expect(calls[2]!.params).toEqual({ name: "assess", arguments: JSON.parse(JSON.stringify(buildPayload(hit, "reboot", {}, ctx))) });
  });

  test("an SSE answer, past comments, notifications and other messages", async () => {
    mode = "sse";
    toolResult = { content: [{ type: "text", text: "Line one." }, { type: "text", text: "Line two." }] };
    expect(await ask(mcp())).toEqual({ decision: "ack", reason: "Line one.\nLine two." });
  });

  test("a stream that ends without the answer", async () => {
    mode = "sse-without-answer";
    expect((await ask(mcp())).error).toBe("stream ended without an answer");
  });

  test("structuredContent with a decision wins over the text", async () => {
    toolResult = { content: [{ type: "text", text: "not this" }], structuredContent: { decision: "deny", reason: "Structured." } };
    expect(await ask(mcp())).toEqual({ decision: "deny", reason: "Structured." });
    toolResult = { content: [{ type: "text", text: "The text." }], structuredContent: { score: 3 } };
    expect(await ask(mcp())).toEqual({ decision: "ack", reason: "The text." });
    toolResult = { content: [], structuredContent: { result: { verdict: "ask", why: "Deep." } } };
    expect(await ask(mcp({ reasonPath: "result.why", decisionPath: "result.verdict" }))).toEqual({ decision: "ask", reason: "Deep." });
  });

  test("parse json decodes the string at reasonPath of structuredContent", async () => {
    const raw = JSON.stringify({ decision: "deny", reason: "Wipes the volume." });
    toolResult = { content: [], structuredContent: { result: raw } };
    expect(await ask(mcp({ parse: "json", reasonPath: "result" }))).toEqual({ decision: "deny", reason: "Wipes the volume." });
    expect(await ask(mcp({ reasonPath: "result" }))).toEqual({ decision: "ack", reason: raw });
    toolResult = { content: [], structuredContent: { result: "Wipes the volume." } };
    expect((await ask(mcp({ parse: "json", reasonPath: "result", onError: "block" }))).decision).toBe("deny");
  });

  test("an arguments template replaces the payload", async () => {
    await ask(mcp({ arguments: { prompt: "Assess: {command} ({rules})", strict: true } }));
    expect(calls[2]!.params).toEqual({ name: "assess", arguments: { prompt: "Assess: reboot (reboot)", strict: true } });
  });

  test("a tool error, an RPC error and an HTTP error are handler failures", async () => {
    toolResult = { isError: true, content: [{ type: "text", text: "model quota exceeded" }] };
    expect(await ask(mcp({ onError: "block" }))).toEqual({ decision: "deny", reason: "", error: "tool 'assess' failed: model quota exceeded" });
    expect((await ask(mcp({ tool: "nope" }))).error).toBe("unknown tool nope");
    calls = [];
    status = 401;
    expect((await ask(mcp())).error).toBe("HTTP 401 from the MCP server");
    expect(calls.map((c) => c.verb)).toEqual(["POST"]);
  });

  test("a server named in the project's .mcp.json, with headers from the environment", async () => {
    const ctx = context({ PORT: String(server.port), TOKEN: "s3cret" });
    writeFileSync(
      join(ctx.project, ".mcp.json"),
      JSON.stringify({ mcpServers: { judge: { type: "http", url: "http://127.0.0.1:${PORT}/mcp", headers: { Authorization: "Bearer ${TOKEN}" } } } }),
    );
    const h = compileHandler("damage", { type: "mcp", server: "judge", tool: "assess", cache: 0 });
    expect(await ask(h, ctx)).toEqual({ decision: "ack", reason: "Assessment." });
    expect(calls.map((c) => c.auth)).toEqual(["Bearer s3cret", "Bearer s3cret", "Bearer s3cret", "Bearer s3cret"]);
  });

  test.each([
    [{ type: "sse", url: "http://127.0.0.1:1/sse" }, "SSE-only MCP servers are not supported"],
    [{ type: "http", url: "http://mcp.example/mcp" }, "http:// is only accepted for loopback"],
    [{ type: "stdio" }, "neither 'url' nor 'command'"],
  ])("server %j is refused", async (spec, message) => {
    const ctx = context();
    writeFileSync(join(ctx.project, ".mcp.json"), JSON.stringify({ mcpServers: { judge: spec } }));
    const v = await ask(compileHandler("damage", { type: "mcp", server: "judge", tool: "assess", cache: 0 }), ctx);
    expect(v.decision).toBe("ack");
    expect(v.error).toContain(message);
  });

  test("an unknown server name", async () => {
    const v = await ask(compileHandler("damage", { type: "mcp", server: "judge", tool: "assess", cache: 0 }));
    expect(v.error).toBe("no MCP server named 'judge' in .mcp.json or ~/.claude.json");
  });
});

describe("finding a server", () => {
  const write = (path: string, data: unknown) => writeFileSync(path, JSON.stringify(data));

  test("the project's .mcp.json first, then ~/.claude.json: its entry for the project before its own", () => {
    const ctx = context();
    write(join(ctx.home, ".claude.json"), {
      mcpServers: { a: { url: "top" }, b: { url: "top" }, c: { url: "top" } },
      projects: { [ctx.project]: { mcpServers: { a: { url: "project" }, b: { url: "project" } } }, "/elsewhere": { mcpServers: { c: { url: "other" } } } },
    });
    write(join(ctx.project, ".mcp.json"), { mcpServers: { a: { url: "mcp.json" } } });
    expect(findServer("a", ctx).url).toBe("mcp.json");
    expect(findServer("b", ctx).url).toBe("project");
    expect(findServer("c", ctx).url).toBe("top");
  });

  describe("a session started below the project folder", () => {
    /** project = the git root, start = a folder below it. */
    function below() {
      const ctx = context();
      const start = join(ctx.project, "sub", "deeper");
      mkdirSync(start, { recursive: true });
      return { ctx: { ...ctx, start }, start };
    }

    test("a server only in ~/.claude.json's entry for the start folder is found", () => {
      const { ctx, start } = below();
      write(join(ctx.home, ".claude.json"), { projects: { [start]: { mcpServers: { a: { url: "start" } } } } });
      expect(findServer("a", ctx).url).toBe("start");
    });

    test("the entry for the start folder comes before the one for the project", () => {
      const { ctx, start } = below();
      write(join(ctx.home, ".claude.json"), {
        projects: { [ctx.project]: { mcpServers: { a: { url: "project" } } }, [start]: { mcpServers: { a: { url: "start" } } } },
      });
      expect(findServer("a", ctx).url).toBe("start");
    });

    test("a server only in the project's entry of ~/.claude.json is still found", () => {
      const { ctx } = below();
      write(join(ctx.home, ".claude.json"), { projects: { [ctx.project]: { mcpServers: { a: { url: "project" } } } } });
      expect(findServer("a", ctx).url).toBe("project");
    });

    test("a server only in the start folder's .mcp.json is found", () => {
      const { ctx, start } = below();
      write(join(start, ".mcp.json"), { mcpServers: { a: { url: "start" } } });
      expect(findServer("a", ctx).url).toBe("start");
    });

    test("the start folder's .mcp.json comes before the project's", () => {
      const { ctx, start } = below();
      write(join(start, ".mcp.json"), { mcpServers: { a: { url: "start" } } });
      write(join(ctx.project, ".mcp.json"), { mcpServers: { a: { url: "project" }, b: { url: "project" } } });
      expect(findServer("a", ctx).url).toBe("start");
      expect(findServer("b", ctx).url).toBe("project");
    });

    test("a server only in the project root's .mcp.json is found from the subfolder", () => {
      const { ctx } = below();
      write(join(ctx.project, ".mcp.json"), { mcpServers: { a: { url: "root" } } });
      expect(findServer("a", ctx).url).toBe("root");
    });
  });

  test("CLAUDE_CONFIG_DIR and ~/.mcp.json are read too; broken files are skipped", () => {
    const ctx = context();
    const dir = tmp();
    const c = { ...ctx, env: { ...ctx.env, CLAUDE_CONFIG_DIR: dir } };
    writeFileSync(join(ctx.project, ".mcp.json"), "{broken");
    write(join(dir, ".claude.json"), { mcpServers: { a: { url: "config dir" } } });
    write(join(ctx.home, ".mcp.json"), { mcpServers: { a: { url: "home" }, b: { url: "home" } } });
    expect(findServer("a", c).url).toBe("config dir");
    expect(findServer("b", c).url).toBe("home");
  });

  test("THINKTWICE_MCP_FILES names the files instead", () => {
    const ctx = context();
    const one = join(tmp(), "one.json");
    const two = join(tmp(), "two.json");
    write(one, { mcpServers: { a: { url: "one" } } });
    write(two, { mcpServers: { a: { url: "two" }, b: { url: "two" } } });
    write(join(ctx.project, ".mcp.json"), { mcpServers: { a: { url: "mcp.json" } } });
    const c = { ...ctx, env: { ...ctx.env, THINKTWICE_MCP_FILES: [one, two].join(delimiter) } };
    expect(findServer("a", c).url).toBe("one");
    expect(findServer("b", c).url).toBe("two");
  });
});

describe("MCP over stdio", () => {
  test("starts the server in the project with its env, reads the text blocks", async () => {
    const ctx = context({ TOKEN: "s3cret" });
    expect(await ask(stdio("text"), ctx)).toEqual({
      decision: "ack",
      reason: `cwd=${realpathSync(ctx.project)}\ntoken=s3cret\ncommand=reboot`,
    });
  });

  test("the server runs in the folder the session started in, not in the project folder", async () => {
    const ctx = context({ TOKEN: "t" });
    const start = join(ctx.project, "sub");
    mkdirSync(start);
    const v = await ask(stdio("text"), { ...ctx, start });
    expect(v.reason).toStartWith(`cwd=${realpathSync(start)}\n`);
    expect(v.reason).not.toContain(`cwd=${realpathSync(ctx.project)}\n`);
  });

  test("command as a string with args, as in .mcp.json", async () => {
    const ctx = context();
    writeFileSync(
      join(ctx.project, ".mcp.json"),
      JSON.stringify({ mcpServers: { judge: { command: process.execPath, args: [FIXTURE], env: { FIXTURE_MODE: "structured" } } } }),
    );
    const h = compileHandler("damage", { type: "mcp", server: "judge", tool: "assess", cache: 0 });
    expect(await ask(h, ctx)).toEqual({ decision: "deny", reason: "Structured reason." });
  });

  test("lines that are not the answer are passed over", async () => {
    expect(await ask(stdio("noise"))).toEqual({ decision: "ack", reason: "Through the noise." });
  });

  test("a request from the server is refused, the call goes on", async () => {
    expect(await ask(stdio("request"))).toEqual({ decision: "ack", reason: "the client answered -32601" });
  });

  test("a tool error", async () => {
    expect((await ask(stdio("error"))).error).toBe("tool 'assess' failed: model quota exceeded");
  });

  test("a server that exits", async () => {
    expect((await ask(stdio("exit"))).error).toBe("the MCP server exited");
  });

  test("a server that does not answer times out", async () => {
    const started = Date.now();
    expect((await ask(stdio("hang", { timeout: 0.5 }))).error).toBe("timed out");
    expect(Date.now() - started).toBeLessThan(3000);
  });

  test("a command that does not exist", async () => {
    const v = await ask(stdio("text", { command: [join(tmp(), "no-such-server")] }));
    expect(v.decision).toBe("ack");
    expect(v.error).toContain("cannot start");
  });
});

describe("MCP over stdio: the user's environment", () => {
  // What the getty-bun starter leaves in the hook's environment (ADR 0014): the cleaned
  // variables are gone or replaced, the user's values sit in GETTY_BUN_ORIG_<name>.
  const cleaned = (extra: Record<string, string> = {}) => ({
    GETTY_BUN_ENV_SAVED: "1",
    GETTY_BUN_ORIG_NODE_PATH: "/user/node_modules",
    GETTY_BUN_ORIG_BUN_OPTIONS: "--smol",
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0", // the starter's own value, the user had none
    ...extra,
  });
  const childEnv = async (ctx: Context, h: Handler = stdio("env")) => {
    const v = await ask(h, ctx);
    expect(v.error).toBeUndefined();
    const line = (prefix: string) => v.reason!.split("\n").find((l) => l.startsWith(prefix))!.slice(prefix.length);
    return { env: JSON.parse(line("env=")) as Record<string, string>, args: JSON.parse(line("args=")) as string[] };
  };

  test("a variable the starter saved arrives with the user's value", async () => {
    const { env } = await childEnv(context(cleaned()));
    expect(env.NODE_PATH).toBe("/user/node_modules");
    expect(env.BUN_OPTIONS).toBe("--smol");
  });

  test("a cleaned variable the user did not have is removed, the starter's own value does not reach the server", async () => {
    const { env } = await childEnv(context(cleaned()));
    expect(env).not.toHaveProperty("BUN_RUNTIME_TRANSPILER_CACHE_PATH");
  });

  test("no GETTY_BUN_ORIG_* and no GETTY_BUN_ENV_SAVED reach the server", async () => {
    const { env } = await childEnv(context(cleaned()));
    expect(Object.keys(env).filter((k) => k.startsWith("GETTY_BUN_"))).toEqual([]);
  });

  test("the server's own env still wins over the restored value", async () => {
    const h = stdio("env", { env: { FIXTURE_MODE: "env", NODE_PATH: "/from/mcp.json" } });
    const { env } = await childEnv(context(cleaned()), h);
    expect(env.NODE_PATH).toBe("/from/mcp.json");
    expect(env.BUN_OPTIONS).toBe("--smol");
  });

  test("without saved state the server gets the environment as it is", async () => {
    const { env } = await childEnv(context({ NODE_PATH: "/plain", GETTY_BUN_ORIG_NODE_PATH: "/kept", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" }));
    expect(env.NODE_PATH).toBe("/plain");
    expect(env.GETTY_BUN_ORIG_NODE_PATH).toBe("/kept");
    expect(env.BUN_RUNTIME_TRANSPILER_CACHE_PATH).toBe("0");
    expect(env).not.toHaveProperty("GETTY_BUN_ENV_SAVED");
  });

  test("${VAR} in env and args expands against the restored environment", async () => {
    const h = stdio("env", {
      command: [process.execPath, FIXTURE, "${NODE_PATH}", "${BUN_OPTIONS:-none}"],
      env: { FIXTURE_MODE: "env", FROM_ENV: "np=${NODE_PATH}" },
    });
    const { env, args } = await childEnv(context(cleaned()), h);
    expect(args).toEqual(["/user/node_modules", "--smol"]);
    expect(env.FROM_ENV).toBe("np=/user/node_modules");
  });
});

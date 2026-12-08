// A minimal MCP client: connect, call one tool, leave. No dependencies.
//
// Speaks streamable HTTP (JSON or SSE answers) and stdio. Servers that need an
// interactive OAuth login are out of reach from a hook; static headers work.

import { readFileSync } from "node:fs";
import { delimiter, join } from "node:path";

import { restoreUserEnv } from "@getty/agent-bun-runtime";

import { checkUrl, claudeDir, expandEnv } from "./config.ts";
import type { Context, Env, Handler } from "./types.ts";
import { VERSION } from "./version.ts";

const PROTOCOL = "2025-06-18";

export class McpError extends Error {}

type Json = Record<string, unknown>;

function unwrap(msg: Json): Json {
  if ("error" in msg) {
    const err = (msg.error ?? {}) as Json;
    throw new McpError(String(err.message ?? JSON.stringify(err)));
  }
  return (msg.result ?? {}) as Json;
}

function failure(e: unknown): McpError {
  if (e instanceof McpError) return e;
  const err = e as Error;
  if (err?.name === "TimeoutError" || err?.name === "AbortError") return new McpError("timed out");
  return new McpError(err?.message || String(e));
}

abstract class Client {
  protected id = 0;
  protected version: string | undefined;
  private readonly deadline: number;

  constructor(timeoutSeconds: number) {
    this.deadline = Date.now() + timeoutSeconds * 1000;
  }

  protected remaining(): number {
    const left = this.deadline - Date.now();
    if (left <= 0) throw new McpError("timed out");
    return left;
  }

  protected message(method: string, params: unknown, notify: boolean): Json {
    const msg: Json = { jsonrpc: "2.0", method };
    if (params !== undefined) msg.params = params;
    if (!notify) msg.id = ++this.id;
    return msg;
  }

  abstract rpc(method: string, params?: unknown, notify?: boolean): Promise<Json>;
  abstract close(): Promise<void>;

  async callTool(tool: string, args: unknown): Promise<Json> {
    const init = await this.rpc("initialize", {
      protocolVersion: PROTOCOL,
      capabilities: {},
      clientInfo: { name: "thinktwice", version: VERSION },
    });
    this.version = typeof init.protocolVersion === "string" ? init.protocolVersion : PROTOCOL;
    await this.rpc("notifications/initialized", undefined, true);
    return this.rpc("tools/call", { name: tool, arguments: args });
  }
}

/** The JSON messages of a server-sent event stream. */
async function* sse(body: ReadableStream<Uint8Array>): AsyncGenerator<Json> {
  const decoder = new TextDecoder();
  let buffer = "";
  let data: string[] = [];
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    for (;;) {
      const nl = buffer.indexOf("\n");
      if (nl < 0) break;
      const line = buffer.slice(0, nl).replace(/\r$/, "");
      buffer = buffer.slice(nl + 1);
      if (line.startsWith("data:")) {
        data.push(line.slice(5).replace(/^ /, ""));
      } else if (line === "" && data.length > 0) {
        let msg: unknown;
        try {
          msg = JSON.parse(data.join("\n"));
        } catch {
          msg = undefined;
        }
        data = [];
        if (typeof msg === "object" && msg !== null) yield msg as Json;
      }
    }
  }
}

export class HttpClient extends Client {
  private session: string | undefined;
  private readonly url: string;

  constructor(url: string, private readonly headers: Record<string, string>, timeoutSeconds: number) {
    super(timeoutSeconds);
    this.url = checkUrl(url);
  }

  private request(method: string, body: string | undefined, timeoutMs: number): Promise<Response> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "User-Agent": `thinktwice/${VERSION}`,
      ...this.headers,
    };
    if (this.session) headers["Mcp-Session-Id"] = this.session;
    if (this.version) headers["MCP-Protocol-Version"] = this.version;
    return fetch(this.url, {
      method,
      headers,
      ...(body === undefined ? {} : { body }),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  async rpc(method: string, params?: unknown, notify = false): Promise<Json> {
    const msg = this.message(method, params, notify);
    try {
      const res = await this.request("POST", JSON.stringify(msg), this.remaining());
      this.session = res.headers.get("mcp-session-id") ?? this.session;
      if (!res.ok) {
        await res.body?.cancel();
        throw new McpError(`HTTP ${res.status} from the MCP server`);
      }
      if (notify) {
        await res.body?.cancel();
        return {};
      }
      const type = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
      if (type === "text/event-stream" && res.body) {
        for await (const answer of sse(res.body)) {
          if (answer.id === msg.id && !("method" in answer)) return unwrap(answer);
        }
        throw new McpError("stream ended without an answer");
      }
      return unwrap((await res.json()) as Json);
    } catch (e) {
      throw failure(e);
    }
  }

  async close(): Promise<void> {
    if (!this.session) return;
    try {
      const res = await this.request("DELETE", undefined, 2000);
      await res.body?.cancel();
    } catch {
      // the session ends on its own
    }
  }
}

type Proc = Bun.Subprocess<"pipe", "pipe", "ignore">;
interface ChunkReader {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
}

export class StdioClient extends Client {
  private readonly proc: Proc;
  private readonly reader: ChunkReader;
  private readonly decoder = new TextDecoder();
  private buffer = "";

  constructor(argv: string[], env: Record<string, string | undefined>, timeoutSeconds: number, cwd?: string) {
    super(timeoutSeconds);
    try {
      this.proc = Bun.spawn(argv, { stdin: "pipe", stdout: "pipe", stderr: "ignore", env, ...(cwd ? { cwd } : {}) });
    } catch (e) {
      throw new McpError(`cannot start ${argv[0]}: ${(e as Error).message}`);
    }
    this.reader = this.proc.stdout.getReader() as unknown as ChunkReader;
  }

  private async line(): Promise<string | undefined> {
    for (;;) {
      const nl = this.buffer.indexOf("\n");
      if (nl >= 0) {
        const line = this.buffer.slice(0, nl);
        this.buffer = this.buffer.slice(nl + 1);
        return line;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new McpError("timed out")), this.remaining());
      });
      try {
        const chunk = await Promise.race([this.reader.read(), timeout]);
        if (chunk.done) return undefined;
        this.buffer += this.decoder.decode(chunk.value, { stream: true });
      } finally {
        clearTimeout(timer);
      }
    }
  }

  private send(msg: Json): void {
    try {
      this.proc.stdin.write(JSON.stringify(msg) + "\n");
      this.proc.stdin.flush();
    } catch {
      throw new McpError("the MCP server closed its input");
    }
  }

  async rpc(method: string, params?: unknown, notify = false): Promise<Json> {
    const msg = this.message(method, params, notify);
    this.send(msg);
    if (notify) return {};
    for (;;) {
      const line = await this.line();
      if (line === undefined) throw new McpError("the MCP server exited");
      let answer: unknown;
      try {
        answer = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof answer !== "object" || answer === null) continue;
      const a = answer as Json;
      if ("method" in a) {
        // a request to us: we offer nothing
        if ("id" in a) this.send({ jsonrpc: "2.0", id: a.id, error: { code: -32601, message: "not supported" } });
        continue;
      }
      if (a.id === msg.id) return unwrap(a);
    }
  }

  async close(): Promise<void> {
    try {
      this.proc.stdin.end();
    } catch {
      // already closed
    }
    this.proc.kill();
    const gone = await Promise.race([this.proc.exited.then(() => true), Bun.sleep(2000).then(() => false)]);
    if (!gone) this.proc.kill(9);
  }
}

/** The files a server name is looked up in, nearest first: the start folder's, then the project's. */
export function serverFiles(ctx: Context): string[] {
  if (ctx.env.THINKTWICE_MCP_FILES) return ctx.env.THINKTWICE_MCP_FILES.split(delimiter).filter(Boolean);
  const files = [
    join(ctx.start, ".mcp.json"),
    join(ctx.project, ".mcp.json"),
    join(ctx.home, ".claude.json"),
    join(claudeDir(ctx), ".claude.json"),
    join(ctx.home, ".mcp.json"),
  ];
  return [...new Set(files)];
}

export function findServer(name: string, ctx: Context): Json {
  for (const path of serverFiles(ctx)) {
    let data: unknown;
    try {
      data = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      continue;
    }
    if (typeof data !== "object" || data === null) continue;
    const d = data as Json;
    const projects = (d.projects ?? {}) as Record<string, Json | undefined>;
    for (const servers of [projects[ctx.start]?.mcpServers, projects[ctx.project]?.mcpServers, d.mcpServers]) {
      const found = (servers as Record<string, unknown> | undefined)?.[name];
      if (typeof found === "object" && found !== null) return found as Json;
    }
  }
  throw new McpError(`no MCP server named '${name}' in .mcp.json or ~/.claude.json`);
}

function expandAll(values: unknown, env: Env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries((values ?? {}) as Record<string, unknown>)) out[k] = expandEnv(String(v), env);
  return out;
}

/** The client for a handler of type mcp. */
export function connect(handler: Handler, ctx: Context): Client {
  const spec = (handler.server ? findServer(handler.server, ctx) : handler) as Json;
  try {
    if (typeof spec.url === "string") {
      if (spec.type === "sse") throw new McpError("SSE-only MCP servers are not supported, use a streamable HTTP one");
      return new HttpClient(expandEnv(spec.url, ctx.env), expandAll(spec.headers, ctx.env), handler.timeout);
    }
    if (!spec.command) throw new McpError("the MCP server has neither 'url' nor 'command'");
    const argv = [...(Array.isArray(spec.command) ? spec.command : [spec.command]), ...((spec.args ?? []) as unknown[])];
    // The server is the user's program, not ours: it runs on the environment the user had
    // before the getty-bun starter cleaned it for Bun (NODE_PATH, BUN_OPTIONS, ...), without
    // the starter's GETTY_BUN_ORIG_* copies. Its ${VAR} references expand against that too.
    const userEnv = restoreUserEnv(ctx.env);
    return new StdioClient(
      argv.map((a) => expandEnv(String(a), userEnv)),
      { ...userEnv, ...expandAll(spec.env, userEnv) },
      handler.timeout,
      // Where Claude Code starts the session, and so its own stdio servers: the same
      // server definition runs in the same folder whoever starts it.
      ctx.start,
    );
  } catch (e) {
    throw failure(e);
  }
}

/** Call the handler's tool; returns its structured content and its text. */
export async function callTool(handler: Handler, args: unknown, ctx: Context): Promise<{ structured: unknown; text: string }> {
  const client = connect(handler, ctx);
  let result: Json;
  try {
    result = await client.callTool(handler.tool!, args);
  } finally {
    await client.close();
  }
  const content = Array.isArray(result.content) ? (result.content as Json[]) : [];
  const text = content
    .filter((c) => c?.type === "text" && typeof c.text === "string" && c.text !== "")
    .map((c) => c.text as string)
    .join("\n");
  if (result.isError) throw new McpError(`tool '${handler.tool}' failed: ${text.slice(0, 300) || "no detail"}`);
  return { structured: result.structuredContent, text };
}

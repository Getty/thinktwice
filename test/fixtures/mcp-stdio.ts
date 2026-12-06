// A stdio MCP server for the tests, run with `process.execPath`. One tool,
// `assess`; FIXTURE_MODE picks how it answers:
//
//   text        three text blocks: the working directory, FIXTURE_TOKEN, the command
//   structured  structuredContent with a decision
//   noise       non-JSON lines and a stray answer before the real one
//   request     asks the client something first, answers with what it got back
//   env         one text block each: `env=` the whole environment and `args=` the arguments, as JSON
//   error       isError with a text
//   exit        exits instead of answering
//   hang        never answers

export {};

type Json = Record<string, unknown>;

const mode = process.env.FIXTURE_MODE ?? "text";
const send = (msg: unknown): void => {
  process.stdout.write(JSON.stringify(msg) + "\n");
};
let pending: Json | undefined;

function answer(msg: Json, result: Json): void {
  send({ jsonrpc: "2.0", id: msg.id, result });
}

function handle(msg: Json): void {
  if (msg.method === "initialize") {
    answer(msg, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } });
    return;
  }
  if (msg.id === "srv-1" && !("method" in msg)) {
    const err = (msg.error ?? {}) as Json;
    answer(pending!, { content: [{ type: "text", text: `the client answered ${err.code}` }] });
    return;
  }
  if (msg.method !== "tools/call") return;
  const params = msg.params as { name: string; arguments: { command?: string } };
  if (params.name !== "assess") {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: `unknown tool ${params.name}` } });
    return;
  }
  switch (mode) {
    case "text":
      answer(msg, {
        content: [
          { type: "text", text: `cwd=${process.cwd()}` },
          { type: "image", data: "", mimeType: "image/png" },
          { type: "text", text: `token=${process.env.FIXTURE_TOKEN}` },
          { type: "text", text: `command=${params.arguments.command}` },
        ],
      });
      return;
    case "structured":
      answer(msg, {
        content: [{ type: "text", text: "not this" }],
        structuredContent: { decision: "deny", reason: "Structured reason." },
      });
      return;
    case "noise":
      process.stdout.write("starting up...\n[1,2]\nnull\n");
      send({ jsonrpc: "2.0", id: 999, result: { content: [{ type: "text", text: "a stray answer" }] } });
      send({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info", data: "working" } });
      answer(msg, { content: [{ type: "text", text: "Through the noise." }] });
      return;
    case "request":
      pending = msg;
      send({ jsonrpc: "2.0", id: "srv-1", method: "roots/list" });
      return;
    case "env":
      answer(msg, {
        content: [
          { type: "text", text: `env=${JSON.stringify(process.env)}` },
          { type: "text", text: `args=${JSON.stringify(process.argv.slice(2))}` },
        ],
      });
      return;
    case "error":
      answer(msg, { isError: true, content: [{ type: "text", text: "model quota exceeded" }] });
      return;
    case "exit":
      process.exit(3);
      return;
    default:
      return;
  }
}

const decoder = new TextDecoder();
let buffer = "";
for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk, { stream: true });
  for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
    const line = buffer.slice(0, nl);
    buffer = buffer.slice(nl + 1);
    if (line.trim() !== "") handle(JSON.parse(line) as Json);
  }
}

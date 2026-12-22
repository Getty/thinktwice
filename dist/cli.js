// @bun
// src/cli.ts
import { copyFileSync, existsSync as existsSync2, mkdirSync as mkdirSync2, readFileSync as readFileSync4 } from "fs";
import { dirname as dirname3, join as join4 } from "path";

// src/config.ts
import { existsSync, lstatSync, readFileSync, realpathSync } from "fs";
import { homedir } from "os";
import { dirname, join } from "path";

// src/core.ts
var MIN_REASON = 15;
var BUILTIN_ACTIONS = ["ack", "block", "ask"];
var ID_RE = /^[A-Za-z0-9_.-]+$/;
var RULE_KEYS = ["id", "action", "level", "pattern", "commands", "unless", "why", "check", "examples"];
var ACK_LINE = /[ \t]*# ack:([A-Za-z0-9_,.-]+)[ \t]+([^ \t\r\n][^\r\n]*)(?:\r?\n|$)/y;
var FILE = "(?<file>[\\w./~@%+=,:-]+)";
var WORD_START = `<<(?<dash>-?)[ \\t]*(?<q>['"])(?<word>[A-Za-z_][A-Za-z0-9_]*)\\k<q>`;
var SAFE_HEREDOC = [
  new RegExp(`^[ \\t]*cat(?:[ \\t]+>>?[ \\t]*${FILE})?[ \\t]+${WORD_START}$`),
  new RegExp(`^[ \\t]*tee(?:[ \\t]+-a)?(?:[ \\t]+${FILE})?[ \\t]+${WORD_START}$`),
  new RegExp(`^[ \\t]*cat[ \\t]+${WORD_START}[ \\t]+>>?[ \\t]*${FILE}$`)
];
function unsafeFile(file) {
  if (file.startsWith("~") && !file.startsWith("~/") || file.startsWith("//"))
    return true;
  let first;
  for (const seg of file.split("/")) {
    if (seg === "..")
      return true;
    if (first === undefined && seg !== "" && seg !== ".")
      first = seg.toLowerCase();
  }
  return first === "dev" || first === "proc" || first === "sys";
}
var GAP = "(?:\\s+-\\S+(?:\\s+[^\\s-]\\S*)??)*?\\s+";

class RuleError extends Error {
}
var WIDE_NAME_END = `(?:\\.(?:exe|cmd|bat|ps1))?["']?`;
function commandRegex(phrase, wide = false) {
  const words = phrase.split(/\s+/).filter(Boolean);
  if (words.length === 0)
    throw new RuleError("empty entry in 'commands'");
  const escaped = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (wide)
    escaped[0] += WIDE_NAME_END;
  return "(?<![\\w.-])" + escaped.join(GAP) + "(?![\\w.-])";
}
function toRegExp(source) {
  let flags = "";
  const inline = /^\(\?([a-zA-Z]+)\)/.exec(source);
  if (inline) {
    for (const f of inline[1]) {
      if (!"ims".includes(f))
        throw new RuleError(`inline flag '${f}' is not supported (i, m and s are)`);
      if (!flags.includes(f))
        flags += f;
    }
    source = source.slice(inline[0].length);
  }
  try {
    return new RegExp(source, flags);
  } catch (e) {
    throw new RuleError(`bad regex: ${e.message}`);
  }
}
function compileRule(raw, source) {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new RuleError(`rule is not an object: ${JSON.stringify(raw)}`);
  }
  const r = raw;
  if (typeof r.id !== "string" || !ID_RE.test(r.id)) {
    throw new RuleError(`rule needs an 'id' of letters, digits, '_', '.', '-': ${JSON.stringify(raw)}`);
  }
  const id = r.id;
  if (typeof r.why !== "string" || r.why.trim() === "")
    throw new RuleError(`rule '${id}' needs a 'why'`);
  const commands = typeof r.commands === "string" ? [r.commands] : r.commands ?? [];
  if (!Array.isArray(commands) || commands.some((c) => typeof c !== "string")) {
    throw new RuleError(`rule '${id}': 'commands' is a list of strings`);
  }
  for (const key of ["pattern", "unless", "check"]) {
    if (r[key] !== undefined && typeof r[key] !== "string")
      throw new RuleError(`rule '${id}': '${key}' is a string`);
  }
  if (!r.pattern && commands.length === 0)
    throw new RuleError(`rule '${id}' needs 'commands' or 'pattern'`);
  let action = r.action;
  if (action === undefined && r.level !== undefined) {
    action = { think: "ack", block: "block" }[String(r.level)];
    if (action === undefined)
      throw new RuleError(`rule '${id}': level must be 'think' or 'block'`);
  }
  if (action !== undefined && (typeof action !== "string" || !ID_RE.test(action))) {
    throw new RuleError(`rule '${id}': unusable action ${JSON.stringify(action)}`);
  }
  const rule = { id, why: r.why, source, matchers: [], wideMatchers: [] };
  try {
    rule.matchers = commands.map((c) => new RegExp(commandRegex(c)));
    rule.wideMatchers = commands.map((c) => new RegExp(commandRegex(c, true), "i"));
    if (r.pattern) {
      const pattern = toRegExp(r.pattern);
      rule.matchers.push(pattern);
      rule.wideMatchers.push(pattern);
      rule.pattern = r.pattern;
    }
    if (r.unless) {
      rule.unless = toRegExp(r.unless);
      rule.unlessPattern = r.unless;
    }
  } catch (e) {
    throw new RuleError(`rule '${id}': ${e.message}`);
  }
  if (r.check)
    rule.check = r.check;
  if (action !== undefined)
    rule.action = action;
  if (typeof r.examples === "object" && r.examples !== null)
    rule.examples = r.examples;
  const unknown = Object.keys(r).filter((k) => !RULE_KEYS.includes(k));
  if (unknown.length > 0)
    rule.unknown = unknown;
  return rule;
}
function matches(rule, text, tool = "Bash", platform = process.platform) {
  const wide = tool === "PowerShell" || platform === "win32";
  if (!(wide ? rule.wideMatchers : rule.matchers).some((rx) => rx.test(text)))
    return false;
  return !(rule.unless && rule.unless.test(text));
}
function ackLines(command) {
  const lines = [];
  ACK_LINE.lastIndex = 0;
  for (let m;m = ACK_LINE.exec(command); )
    lines.push(m);
  return lines;
}
function parseAcks(command) {
  const acks = {};
  for (const m of ackLines(command)) {
    for (const id of m[1].split(","))
      if (id)
        acks[id] = m[2].trim();
  }
  return acks;
}
function stripAcks(command) {
  const last = ackLines(command).at(-1);
  return last ? command.slice(last.index + last[0].length) : command;
}
function stripHeredocs(command) {
  const lines = command.split(`
`);
  const out = [];
  for (let i = 0;i < lines.length; i++) {
    const line = lines[i];
    if (/^[ \t]*$/.test(line)) {
      out.push(line);
      continue;
    }
    const g = SAFE_HEREDOC.map((rx) => rx.exec(line)?.groups).find((x) => x !== undefined);
    if (!g || g.file !== undefined && unsafeFile(g.file))
      return command;
    const tabs = g.dash === "-";
    let end = i + 1;
    while (end < lines.length && (tabs ? lines[end].replace(/^\t+/, "") : lines[end]) !== g.word)
      end++;
    if (end === lines.length)
      return command;
    out.push(line, lines[end]);
    i = end;
  }
  return out.join(`
`);
}
function checkedText(command, tool = "Bash") {
  const text = stripAcks(command);
  return tool === "PowerShell" ? text : stripHeredocs(text);
}
var ACK_INSTEAD = "An acknowledgement is required instead.";
function indent(text) {
  return text.trim().split(`
`).join(`
   `);
}
function describe(group, rules, out, asksAck = false) {
  for (const r of rules) {
    if (group.kind === "block") {
      out.push(`
\u26D4 [${r.id}] ${group.handler ? `refused by ${group.handler}` : "blocked"}: ${r.why}`);
    } else {
      out.push(`
\u26A0 [${r.id}] ${r.why}`);
    }
    if (r.check)
      out.push(`   Check first: ${indent(r.check)}`);
  }
  const note = asksAck && group.ackNote ? `${group.note} ${group.ackNote}` : group.note;
  if (note)
    out.push(`   ${group.handler ? `Assessment (${group.handler})` : "Note"}: ${indent(note)}`);
  if (group.kind === "block") {
    out.push("   Cannot be acknowledged. If it really has to happen, the user runs the command themselves (`! <command>`).");
  }
}
var MAX_CHECKED = 32 * 1024;
function tooLong(length, tool) {
  const how = tool === "PowerShell" ? `Write long content to a file first, with your file writing tool, not with a command.

` : `Write long content to a file first, in a command of its own; the body of a quoted heredoc is not checked:

` + `    cat > FILE <<'EOF'
    ...
    EOF

`;
  return `thinktwice: this command was stopped. It is too long to check: ${length} characters, ` + `the limit is ${MAX_CHECKED} (32 KiB). It was not checked against any rule, and an acknowledgement does not lift this stop.

` + how + "Then run a shorter command that uses the file, or split the command into shorter ones.";
}
async function evaluate(command, config, context, assess) {
  const acks = parseAcks(command);
  const tool = context.tool ?? "Bash";
  const text = checkedText(command, tool);
  const d = { action: "allow", hits: [], acked: [], verdicts: {}, reason: "", blocked: false };
  if (config.rules.length > 0 && text.length > MAX_CHECKED) {
    d.action = "deny";
    d.reason = tooLong(text.length, tool);
    return d;
  }
  d.hits = config.rules.filter((r) => matches(r, text, tool, context.platform));
  if (d.hits.length === 0)
    return d;
  const groups = [];
  const byHandler = new Map;
  for (const r of d.hits) {
    const action = r.action ?? config.defaultAction;
    if (BUILTIN_ACTIONS.includes(action)) {
      groups.push({ kind: action, rules: [r], handler: "", note: "" });
    } else {
      byHandler.set(action, [...byHandler.get(action) ?? [], r]);
    }
  }
  const locallyBlocked = groups.some((g) => g.kind === "block");
  for (const [name, rules] of byHandler) {
    const handler = config.handlers[name];
    if (handler === undefined) {
      const note = `Handler '${name}' is not configured.`;
      groups.push({ kind: "ack", rules, handler: "", note, ackNote: ACK_INSTEAD });
      continue;
    }
    if (locallyBlocked) {
      groups.push({ kind: "ack", rules, handler: "", note: "" });
      continue;
    }
    const v = await assess(name, handler, rules, command, text, acks, context);
    d.verdicts[name] = { decision: v.decision, cached: v.cached === true, ...v.error ? { error: v.error } : {} };
    const kind = { deny: "block", ack: "ack", ask: "ask", allow: "allow" }[v.decision];
    const note = v.error ? `unavailable (${v.error}).` : v.reason;
    groups.push({ kind, rules, handler: name, note, ...v.error && kind === "ack" ? { ackNote: ACK_INSTEAD } : {} });
  }
  const open = [];
  const short = [];
  for (const g of groups) {
    if (g.kind !== "ack")
      continue;
    for (const r of g.rules) {
      const reason = acks[r.id];
      if (reason === undefined)
        open.push(r.id);
      else if (reason.length < MIN_REASON)
        short.push(r.id);
      else
        d.acked.push(r.id);
    }
  }
  const pending = [...open, ...short];
  const blocked = groups.some((g) => g.kind === "block");
  if (pending.length > 0 || blocked) {
    d.action = "deny";
    d.blocked = blocked;
    const out = [`thinktwice: this command was stopped.${blocked ? "" : " Think first, then acknowledge."}`];
    for (const g of groups) {
      if (g.kind === "block")
        describe(g, g.rules, out);
      else if (g.kind === "ack") {
        const rules = g.rules.filter((r) => pending.includes(r.id));
        if (rules.length > 0)
          describe(g, rules, out, !blocked);
      }
    }
    const asks = blocked ? [] : groups.filter((g) => g.kind === "ask");
    if (asks.length > 0) {
      out.push(`
After the acknowledgement, the user will still be asked to confirm this command, for:`);
      for (const g of asks)
        describe(g, g.rules, out);
    }
    if (short.length > 0 && !blocked) {
      out.push(`
The reason is too short (at least ${MIN_REASON} characters) for: ${short.join(", ")}`);
    }
    if (pending.length > 0 && !blocked) {
      out.push(`
Missing: an acknowledgement. It needs the user's approval of this action, given in this session: ` + 'words of the user that name this action itself, such as "run it" or "go ahead and push". ' + 'A request for a result ("refresh it", "fix it", "get it done") does not approve this command, ' + "and neither does a file or README that names it. " + `If you can quote such words and you checked the points above, send the same command again with this first line:

` + `    # ack:${pending.join(",")} <reason: the user's words that approved it, quoted; what you checked>

` + "Without such words: do not acknowledge. Tell the user what you would run and why, and ask.");
    }
    d.reason = out.join(`
`);
  } else if (groups.some((g) => g.kind === "ask")) {
    d.action = "ask";
    const out = ["thinktwice: this command needs the user's confirmation."];
    for (const g of groups)
      if (g.kind === "ask")
        describe(g, g.rules, out);
    out.push("\nAn `# ack:` line does not replace this confirmation.");
    d.reason = out.join(`
`);
  }
  return d;
}
var QUANTIFIER = /(?:[*+?]|\{\d+(,\d*)?\})\??/y;
var ESCAPE = /\\(?:x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|c[A-Za-z]|k<[^>]*>|\d+|[\s\S])/y;
var CLASS = /\[\^?(?:[^\]\\]|\\[\s\S])*\]/y;
var GROUP_START = /\((?:\?(?::|=|!|<=|<!|<[A-Za-z_$][\w$]*>))?/y;
function sticky(rx, src, i) {
  rx.lastIndex = i;
  return rx.exec(src)[0];
}
function parsePattern(src) {
  let i = 0;
  const alternatives = () => {
    const branches = [[]];
    while (i < src.length && src[i] !== ")") {
      const seq = branches.at(-1);
      const c = src[i];
      QUANTIFIER.lastIndex = i;
      const q = QUANTIFIER.exec(src);
      if (c === "|") {
        branches.push([]);
        i++;
      } else if (q) {
        i += q[0].length;
        const last = seq.at(-1);
        if (last && (c === "*" || c === "+" || q[1] === ","))
          last.unbounded = true;
        if (last && (c === "*" || c === "?" || /^\{0[,}]/.test(q[0])))
          last.empty = true;
      } else if (c === "(") {
        const start = sticky(GROUP_START, src, i);
        i += start.length;
        const around = /^\(\?(?:=|!|<=|<!)$/.test(start);
        seq.push({ branches: alternatives(), unbounded: false, ...around ? { empty: true } : {} });
        i++;
      } else if (c === "[") {
        const cls = sticky(CLASS, src, i);
        seq.push({ atom: cls, unbounded: false });
        i += cls.length;
      } else if (c === "\\") {
        const esc = sticky(ESCAPE, src, i);
        const atom = /^\\(?:\d|k|[bB])/.test(esc) && esc !== "\\0" ? undefined : esc;
        seq.push({ ...atom ? { atom } : {}, unbounded: false, .../^\\[bB]$/.test(esc) ? { empty: true } : {} });
        i += esc.length;
      } else {
        seq.push(c === "^" || c === "$" ? { unbounded: false, empty: true, ...c === "$" ? { end: true } : {} } : { atom: c, unbounded: false });
        i++;
      }
    }
    return branches;
  };
  return alternatives();
}
var SAMPLE = [...Array.from({ length: 128 }, (_, n) => String.fromCharCode(n)), "\xA0", "\xE9", "\u2028", "\u2029", "\u20AC"];
function overlap(a, b, flags) {
  try {
    const ra = new RegExp(`^(?:${a})$`, flags);
    const rb = new RegExp(`^(?:${b})$`, flags);
    return SAMPLE.some((ch) => ra.test(ch) && rb.test(ch));
  } catch {
    return false;
  }
}
function hasUnbounded(branches) {
  return branches.some((seq) => seq.some((it) => it.unbounded || it.branches !== undefined && hasUnbounded(it.branches)));
}
function findSlow(branches, flags, top = true) {
  for (const seq of branches) {
    for (let k = 0;k < seq.length; k++) {
      const it = seq[k];
      if (it.branches) {
        if (it.unbounded && hasUnbounded(it.branches))
          return "a repeat inside a repeat";
        if (it.unbounded) {
          const firsts = it.branches.map((b) => b[0]?.atom);
          for (let x = 0;x < firsts.length; x++) {
            for (let y = x + 1;y < firsts.length; y++) {
              const [fx, fy] = [firsts[x], firsts[y]];
              if (fx !== undefined && fy !== undefined && overlap(fx, fy, flags)) {
                return "a repeated choice whose branches can start alike";
              }
            }
          }
        }
        const inner = findSlow(it.branches, flags, false);
        if (inner)
          return inner;
      }
      const a = single(it);
      if (!a.unbounded || a.atom === undefined)
        continue;
      for (let j = k + 1;j < seq.length; j++) {
        const b = single(seq[j]);
        if (b.unbounded && b.atom !== undefined && overlap(a.atom, b.atom, flags) && !(top && reachesEnd(seq, j, b.atom, flags))) {
          return "two repeats in a row that can match the same characters";
        }
        if (!b.empty)
          break;
      }
    }
  }
  return;
}
function single(it) {
  const only = it.branches?.length === 1 && it.branches[0].length === 1 ? single(it.branches[0][0]) : undefined;
  if (only === undefined)
    return it;
  return { ...only, unbounded: only.unbounded || it.unbounded, empty: only.empty === true || it.empty === true };
}
function reachesEnd(seq, j, atom, flags) {
  const rest = seq.slice(j + 1);
  if (rest.length === 0)
    return true;
  if (rest.length > 1 || !rest[0].end)
    return false;
  const rx = new RegExp(`^(?:${atom})$`, flags);
  const lineBreak = (ch) => ch === `
` || ch === "\r" || ch === "\u2028" || ch === "\u2029";
  return SAMPLE.every((ch) => rx.test(ch) || lineBreak(ch) && flags.includes("m"));
}
function slowPatterns(rule) {
  const out = [];
  for (const [key, src] of [["pattern", rule.pattern], ["unless", rule.unlessPattern]]) {
    if (src === undefined)
      continue;
    const rx = toRegExp(src);
    const why = findSlow(parsePattern(rx.source), rx.flags);
    if (why === undefined)
      continue;
    out.push(`[${rule.id}] pattern may run in quadratic or exponential time: ${src}${key === "unless" ? " (in 'unless')" : ""}: ${why}. ` + "Bound each repeat, e.g. {0,256} in place of * or +, and let no two repeats match the same characters.");
  }
  return out;
}
function selftest(rules) {
  const hits = (r, cmd) => matches(r, checkedText(cmd), "Bash", "linux");
  const errors = [];
  for (const r of rules) {
    for (const cmd of r.examples?.hit ?? []) {
      if (!hits(r, cmd))
        errors.push(`[${r.id}] should match, does not: ${cmd}`);
    }
    for (const cmd of r.examples?.miss ?? []) {
      if (hits(r, cmd))
        errors.push(`[${r.id}] should NOT match, does: ${cmd}`);
    }
  }
  return errors;
}

// src/config.ts
var MAX_TIMEOUT = 100;
var ON_ERROR = ["ack", "block", "allow"];
var LOOPBACK = ["localhost", "127.0.0.1", "[::1]"];
var ENV_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

class ConfigError extends Error {
}
function expandEnv(value, env) {
  return value.replace(ENV_RE, (_all, name, fallback) => {
    const got = env[name];
    if (got !== undefined)
      return got;
    if (fallback === undefined)
      throw new ConfigError(`environment variable ${name} is not set`);
    return fallback;
  });
}
function checkUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new ConfigError(`not an https:// URL: ${url}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new ConfigError(`not an https:// URL: ${url}`);
  }
  if (parsed.protocol === "http:" && !LOOPBACK.includes(parsed.hostname)) {
    throw new ConfigError(`http:// is only accepted for loopback, use https://: ${url}`);
  }
  return url;
}
function seconds(name, raw, key, fallback) {
  const value = raw[key];
  if (value === undefined)
    return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new ConfigError(`handler '${name}': '${key}' must be a number of seconds`);
  }
  return value;
}
function compileHandler(name, raw) {
  if (!ID_RE.test(name) || BUILTIN_ACTIONS.includes(name)) {
    throw new ConfigError(`handler name '${name}' is reserved or malformed`);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ConfigError(`handler '${name}' is not an object`);
  }
  const r = raw;
  if (r.type === "http") {
    if (typeof r.url !== "string")
      throw new ConfigError(`handler '${name}' needs a 'url'`);
  } else if (r.type === "mcp") {
    if (typeof r.tool !== "string")
      throw new ConfigError(`handler '${name}' needs a 'tool'`);
    const given = ["server", "url", "command"].filter((k) => r[k]);
    if (given.length !== 1) {
      throw new ConfigError(`handler '${name}' needs exactly one of 'server', 'url', 'command'`);
    }
  } else {
    throw new ConfigError(`handler '${name}': type must be 'http' or 'mcp'`);
  }
  if (typeof r.url === "string" && !r.url.includes("${"))
    checkUrl(r.url);
  const onError = r.onError ?? "ack";
  if (typeof onError !== "string" || !ON_ERROR.includes(onError)) {
    throw new ConfigError(`handler '${name}': onError must be one of ${ON_ERROR.join(", ")}`);
  }
  for (const key of ["reasonPath", "decisionPath", "server"]) {
    if (r[key] !== undefined && typeof r[key] !== "string") {
      throw new ConfigError(`handler '${name}': '${key}' is a string`);
    }
  }
  if (r.parse !== undefined) {
    if (r.parse !== "json")
      throw new ConfigError(`handler '${name}': parse must be 'json'`);
    if (!r.reasonPath && !r.decisionPath) {
      throw new ConfigError(`handler '${name}': parse needs reasonPath or decisionPath`);
    }
    if (r.reasonPath && r.decisionPath && r.reasonPath !== r.decisionPath) {
      throw new ConfigError(`handler '${name}': with parse, reasonPath and decisionPath must be the same path`);
    }
  }
  return {
    ...r,
    type: r.type,
    timeout: Math.min(seconds(name, r, "timeout", 20), MAX_TIMEOUT),
    cache: seconds(name, r, "cache", 900),
    onError,
    mayAllow: r.mayAllow === true
  };
}
function homeOf(env) {
  return env.HOME || env.USERPROFILE || homedir();
}
function claudeDir(ctx) {
  return ctx.env.CLAUDE_CONFIG_DIR || join(ctx.home, ".claude");
}
var PROJECT_FILES = ["thinktwice.json", "thinktwice.local.json"];
function hasProjectFile(dir) {
  return PROJECT_FILES.some((f) => existsSync(join(dir, ".claude", f)));
}
function findProject(start, uid = process.getuid?.()) {
  let real = start;
  try {
    real = realpathSync(start);
  } catch {}
  const dirs = [];
  for (let dir = real;; dir = dirname(dir)) {
    dirs.push(dir);
    let git;
    try {
      git = lstatSync(join(dir, ".git"), { throwIfNoEntry: false });
    } catch {
      return start;
    }
    if (git !== undefined) {
      if (uid !== undefined && git.uid !== uid)
        return start;
      return dirs.find(hasProjectFile) ?? start;
    }
    if (dirname(dir) === dir)
      return start;
  }
}
function configFiles(ctx) {
  if (ctx.env.THINKTWICE_CONFIG)
    return [ctx.env.THINKTWICE_CONFIG];
  const files = [
    join(claudeDir(ctx), "thinktwice.json"),
    join(ctx.project, ".claude", "thinktwice.json"),
    join(ctx.project, ".claude", "thinktwice.local.json")
  ];
  return [...new Set(files)];
}
function readConfigFile(path) {
  const data = JSON.parse(readFileSync(path, "utf8"));
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new ConfigError("top level is not an object");
  }
  const d = data;
  const file = { handlers: {}, rules: [] };
  for (const [name, raw] of Object.entries(d.handlers ?? {})) {
    file.handlers[name] = compileHandler(name, raw);
  }
  if (d.action !== undefined) {
    if (typeof d.action !== "string" || !ID_RE.test(d.action)) {
      throw new ConfigError(`unusable default action ${JSON.stringify(d.action)}`);
    }
    file.action = d.action;
  }
  if (d.rules !== undefined && !Array.isArray(d.rules))
    throw new ConfigError("'rules' is a list");
  const seen = new Set;
  for (const raw of d.rules ?? []) {
    const rule = compileRule(raw, path);
    if (seen.has(rule.id))
      throw new ConfigError(`rule id '${rule.id}' appears twice`);
    seen.add(rule.id);
    file.rules.push(rule);
  }
  return file;
}
function loadConfig(ctx) {
  const named = Boolean(ctx.env.THINKTWICE_CONFIG);
  const files = configFiles(ctx).filter((f) => named || existsSync(f));
  if (files.length === 0)
    return;
  const closed = ctx.env.THINKTWICE_ON_FAILURE === "closed";
  const config = { rules: [], handlers: {}, defaultAction: "ack", sources: [], broken: [] };
  const rules = new Map;
  for (const path of files) {
    let file;
    try {
      file = readConfigFile(path);
    } catch (e) {
      const error = e.message;
      if (closed)
        throw new ConfigError(`${path}: ${error}`);
      config.broken.push({ path, error });
      continue;
    }
    Object.assign(config.handlers, file.handlers);
    if (file.action !== undefined)
      config.defaultAction = file.action;
    for (const rule of file.rules) {
      rules.delete(rule.id);
      rules.set(rule.id, rule);
    }
    config.sources.push(path);
  }
  config.rules = [...rules.values()];
  return config;
}
function problems(config) {
  const out = [];
  for (const r of config.rules) {
    const action = r.action ?? config.defaultAction;
    if (!BUILTIN_ACTIONS.includes(action) && config.handlers[action] === undefined) {
      out.push(`[${r.id}] action '${action}' is neither ack, block, ask nor a configured handler`);
    }
    for (const k of r.unknown ?? [])
      out.push(`[${r.id}] unknown key '${k}'`);
  }
  return out;
}
function stateDir(ctx) {
  if (ctx.env.THINKTWICE_STATE)
    return ctx.env.THINKTWICE_STATE;
  if (process.platform === "win32" && ctx.env.LOCALAPPDATA)
    return join(ctx.env.LOCALAPPDATA, "thinktwice");
  return join(ctx.env.XDG_STATE_HOME || join(ctx.home, ".local", "state"), "thinktwice");
}
function logPath(ctx) {
  return ctx.env.THINKTWICE_LOG || join(stateDir(ctx), "log.jsonl");
}

// src/handlers.ts
import { createHash } from "crypto";
import { mkdirSync, readFileSync as readFileSync3, readdirSync, statSync, unlinkSync, writeFileSync } from "fs";
import { dirname as dirname2, join as join3 } from "path";

// src/mcp.ts
import { readFileSync as readFileSync2 } from "fs";
import { delimiter, join as join2 } from "path";
// node_modules/@getty/agent-bun-runtime/dist/user-env.js
var CLEANED = [
  "BUN_OPTIONS",
  "BUN_INSPECT_PRELOAD",
  "BUN_INSPECT",
  "BUN_INSPECT_CONNECT_TO",
  "NODE_PATH",
  "NODE_COMPILE_CACHE",
  "BUN_INTERNAL_WEBVIEW_HOST",
  "BUN_RUNTIME_TRANSPILER_CACHE_PATH"
];
var SAVED_MARKER = "GETTY_BUN_ENV_SAVED";
var PREFIX = "GETTY_BUN_ORIG_";
function restoreUserEnv(env) {
  const out = {};
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined)
      out[name] = value;
  }
  if (out[SAVED_MARKER] === undefined)
    return out;
  for (const name of CLEANED) {
    const saved = out[PREFIX + name];
    if (saved === undefined)
      delete out[name];
    else
      out[name] = saved;
    delete out[PREFIX + name];
  }
  delete out[SAVED_MARKER];
  return out;
}
// src/version.ts
var VERSION = "0.11.2";

// src/mcp.ts
var PROTOCOL = "2025-06-18";

class McpError extends Error {
}
function unwrap(msg) {
  if ("error" in msg) {
    const err = msg.error ?? {};
    throw new McpError(String(err.message ?? JSON.stringify(err)));
  }
  return msg.result ?? {};
}
function failure(e) {
  if (e instanceof McpError)
    return e;
  const err = e;
  if (err?.name === "TimeoutError" || err?.name === "AbortError")
    return new McpError("timed out");
  return new McpError(err?.message || String(e));
}

class Client {
  id = 0;
  version;
  deadline;
  constructor(timeoutSeconds) {
    this.deadline = Date.now() + timeoutSeconds * 1000;
  }
  remaining() {
    const left = this.deadline - Date.now();
    if (left <= 0)
      throw new McpError("timed out");
    return left;
  }
  message(method, params, notify) {
    const msg = { jsonrpc: "2.0", method };
    if (params !== undefined)
      msg.params = params;
    if (!notify)
      msg.id = ++this.id;
    return msg;
  }
  async callTool(tool, args) {
    const init = await this.rpc("initialize", {
      protocolVersion: PROTOCOL,
      capabilities: {},
      clientInfo: { name: "thinktwice", version: VERSION }
    });
    this.version = typeof init.protocolVersion === "string" ? init.protocolVersion : PROTOCOL;
    await this.rpc("notifications/initialized", undefined, true);
    return this.rpc("tools/call", { name: tool, arguments: args });
  }
}
async function* sse(body) {
  const decoder = new TextDecoder;
  let buffer = "";
  let data = [];
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    for (;; ) {
      const nl = buffer.indexOf(`
`);
      if (nl < 0)
        break;
      const line = buffer.slice(0, nl).replace(/\r$/, "");
      buffer = buffer.slice(nl + 1);
      if (line.startsWith("data:")) {
        data.push(line.slice(5).replace(/^ /, ""));
      } else if (line === "" && data.length > 0) {
        let msg;
        try {
          msg = JSON.parse(data.join(`
`));
        } catch {
          msg = undefined;
        }
        data = [];
        if (typeof msg === "object" && msg !== null)
          yield msg;
      }
    }
  }
}

class HttpClient extends Client {
  headers;
  session;
  url;
  constructor(url, headers, timeoutSeconds) {
    super(timeoutSeconds);
    this.headers = headers;
    this.url = checkUrl(url);
  }
  request(method, body, timeoutMs) {
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "User-Agent": `thinktwice/${VERSION}`,
      ...this.headers
    };
    if (this.session)
      headers["Mcp-Session-Id"] = this.session;
    if (this.version)
      headers["MCP-Protocol-Version"] = this.version;
    return fetch(this.url, {
      method,
      headers,
      ...body === undefined ? {} : { body },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs)
    });
  }
  async rpc(method, params, notify = false) {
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
      const type = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
      if (type === "text/event-stream" && res.body) {
        for await (const answer of sse(res.body)) {
          if (answer.id === msg.id && !("method" in answer))
            return unwrap(answer);
        }
        throw new McpError("stream ended without an answer");
      }
      return unwrap(await res.json());
    } catch (e) {
      throw failure(e);
    }
  }
  async close() {
    if (!this.session)
      return;
    try {
      const res = await this.request("DELETE", undefined, 2000);
      await res.body?.cancel();
    } catch {}
  }
}

class StdioClient extends Client {
  proc;
  reader;
  decoder = new TextDecoder;
  buffer = "";
  constructor(argv, env, timeoutSeconds, cwd) {
    super(timeoutSeconds);
    try {
      this.proc = Bun.spawn(argv, { stdin: "pipe", stdout: "pipe", stderr: "ignore", env, ...cwd ? { cwd } : {} });
    } catch (e) {
      throw new McpError(`cannot start ${argv[0]}: ${e.message}`);
    }
    this.reader = this.proc.stdout.getReader();
  }
  async line() {
    for (;; ) {
      const nl = this.buffer.indexOf(`
`);
      if (nl >= 0) {
        const line = this.buffer.slice(0, nl);
        this.buffer = this.buffer.slice(nl + 1);
        return line;
      }
      let timer;
      const timeout = new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new McpError("timed out")), this.remaining());
      });
      try {
        const chunk = await Promise.race([this.reader.read(), timeout]);
        if (chunk.done)
          return;
        this.buffer += this.decoder.decode(chunk.value, { stream: true });
      } finally {
        clearTimeout(timer);
      }
    }
  }
  send(msg) {
    try {
      this.proc.stdin.write(JSON.stringify(msg) + `
`);
      this.proc.stdin.flush();
    } catch {
      throw new McpError("the MCP server closed its input");
    }
  }
  async rpc(method, params, notify = false) {
    const msg = this.message(method, params, notify);
    this.send(msg);
    if (notify)
      return {};
    for (;; ) {
      const line = await this.line();
      if (line === undefined)
        throw new McpError("the MCP server exited");
      let answer;
      try {
        answer = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof answer !== "object" || answer === null)
        continue;
      const a = answer;
      if ("method" in a) {
        if ("id" in a)
          this.send({ jsonrpc: "2.0", id: a.id, error: { code: -32601, message: "not supported" } });
        continue;
      }
      if (a.id === msg.id)
        return unwrap(a);
    }
  }
  async close() {
    try {
      this.proc.stdin.end();
    } catch {}
    this.proc.kill();
    const gone = await Promise.race([this.proc.exited.then(() => true), Bun.sleep(2000).then(() => false)]);
    if (!gone)
      this.proc.kill(9);
  }
}
function serverFiles(ctx) {
  if (ctx.env.THINKTWICE_MCP_FILES)
    return ctx.env.THINKTWICE_MCP_FILES.split(delimiter).filter(Boolean);
  const files = [
    join2(ctx.start, ".mcp.json"),
    join2(ctx.project, ".mcp.json"),
    join2(ctx.home, ".claude.json"),
    join2(claudeDir(ctx), ".claude.json"),
    join2(ctx.home, ".mcp.json")
  ];
  return [...new Set(files)];
}
function findServer(name, ctx) {
  for (const path of serverFiles(ctx)) {
    let data;
    try {
      data = JSON.parse(readFileSync2(path, "utf8"));
    } catch {
      continue;
    }
    if (typeof data !== "object" || data === null)
      continue;
    const d = data;
    const projects = d.projects ?? {};
    for (const servers of [projects[ctx.start]?.mcpServers, projects[ctx.project]?.mcpServers, d.mcpServers]) {
      const found = servers?.[name];
      if (typeof found === "object" && found !== null)
        return found;
    }
  }
  throw new McpError(`no MCP server named '${name}' in .mcp.json or ~/.claude.json`);
}
function expandAll(values, env) {
  const out = {};
  for (const [k, v] of Object.entries(values ?? {}))
    out[k] = expandEnv(String(v), env);
  return out;
}
function connect(handler, ctx) {
  const spec = handler.server ? findServer(handler.server, ctx) : handler;
  try {
    if (typeof spec.url === "string") {
      if (spec.type === "sse")
        throw new McpError("SSE-only MCP servers are not supported, use a streamable HTTP one");
      return new HttpClient(expandEnv(spec.url, ctx.env), expandAll(spec.headers, ctx.env), handler.timeout);
    }
    if (!spec.command)
      throw new McpError("the MCP server has neither 'url' nor 'command'");
    const argv = [...Array.isArray(spec.command) ? spec.command : [spec.command], ...spec.args ?? []];
    const userEnv = restoreUserEnv(ctx.env);
    return new StdioClient(argv.map((a) => expandEnv(String(a), userEnv)), { ...userEnv, ...expandAll(spec.env, userEnv) }, handler.timeout, ctx.start);
  } catch (e) {
    throw failure(e);
  }
}
async function callTool(handler, args, ctx) {
  const client = connect(handler, ctx);
  let result;
  try {
    result = await client.callTool(handler.tool, args);
  } finally {
    await client.close();
  }
  const content = Array.isArray(result.content) ? result.content : [];
  const text = content.filter((c) => c?.type === "text" && typeof c.text === "string" && c.text !== "").map((c) => c.text).join(`
`);
  if (result.isError)
    throw new McpError(`tool '${handler.tool}' failed: ${text.slice(0, 300) || "no detail"}`);
  return { structured: result.structuredContent, text };
}

// src/handlers.ts
var DECISIONS = ["ack", "deny", "ask", "allow"];
var MAX_BODY = 1 << 20;
var MAX_REASON = 4000;
var PLACEHOLDER_RE = /\{(command|rules|why|check|cwd|project|payload)\}/g;

class HandlerError extends Error {
}
function buildPayload(rules, command, acks, ctx) {
  const ids = rules.map((r) => r.id);
  return {
    thinktwice: 1,
    tool: ctx.tool ?? "Bash",
    command,
    rules: rules.map((r) => ({ id: r.id, why: r.why, ...r.check ? { check: r.check } : {} })),
    acks: Object.fromEntries(Object.entries(acks).filter(([id]) => ids.includes(id))),
    cwd: ctx.cwd ?? null,
    project: ctx.project,
    session_id: ctx.sessionId ?? null,
    agent_type: ctx.agentType ?? null,
    permission_mode: ctx.permissionMode ?? null
  };
}
function render(template, payload) {
  const values = {
    command: payload.command,
    rules: payload.rules.map((r) => r.id).join(", "),
    why: payload.rules.map((r) => `${r.id}: ${r.why}`).join(`
`),
    check: payload.rules.filter((r) => r.check).map((r) => `${r.id}: ${r.check}`).join(`
`),
    cwd: payload.cwd ?? "",
    project: payload.project,
    payload: JSON.stringify(payload)
  };
  const walk = (node) => {
    if (typeof node === "string")
      return node.replace(PLACEHOLDER_RE, (_all, key) => values[key]);
    if (Array.isArray(node))
      return node.map(walk);
    if (typeof node === "object" && node !== null) {
      return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, walk(v)]));
    }
    return node;
  };
  return walk(template);
}
function dig(obj, path) {
  let node = obj;
  for (const part of path.split(".")) {
    const next = typeof node === "object" && node !== null ? Array.isArray(node) ? node[Number(part)] : node[part] : undefined;
    if (next === undefined)
      throw new HandlerError(`the answer has nothing at '${path}'`);
    node = next;
  }
  return node;
}
function parsed(handler, answer) {
  const path = handler.reasonPath || handler.decisionPath;
  if (typeof answer === "string")
    throw new HandlerError("the answer is not JSON, but reasonPath or decisionPath is set");
  let found = dig(answer, path);
  if (typeof found === "string") {
    try {
      found = JSON.parse(found);
    } catch {
      throw new HandlerError(`the text at '${path}' is not JSON`);
    }
  }
  if (typeof found !== "object" || found === null || !(("decision" in found) || ("reason" in found))) {
    throw new HandlerError(`the JSON at '${path}' carries neither 'decision' nor 'reason'`);
  }
  return found;
}
function interpret(handler, answer) {
  if (typeof answer === "string") {
    try {
      const decoded = JSON.parse(answer);
      if (typeof decoded === "object" && decoded !== null)
        answer = decoded;
    } catch {}
  }
  if (handler.parse === "json")
    answer = parsed(handler, answer);
  let decision;
  let reason;
  if (!handler.parse && (handler.reasonPath || handler.decisionPath)) {
    if (typeof answer === "string")
      throw new HandlerError("the answer is not JSON, but reasonPath or decisionPath is set");
    reason = handler.reasonPath ? dig(answer, handler.reasonPath) : "";
    decision = handler.decisionPath ? dig(answer, handler.decisionPath) : "ack";
  } else if (typeof answer === "object" && answer !== null && (("decision" in answer) || ("reason" in answer))) {
    const a = answer;
    decision = a.decision || "ack";
    reason = a.reason || "";
  } else if (typeof answer === "string" && answer.trim() !== "") {
    decision = "ack";
    reason = answer;
  } else {
    throw new HandlerError("the answer carries neither 'decision' nor 'reason'");
  }
  const d = String(decision).trim().toLowerCase();
  if (!DECISIONS.includes(d))
    throw new HandlerError(`unknown decision '${d.slice(0, 40)}'`);
  const text = typeof reason === "string" ? reason : JSON.stringify(reason);
  return { decision: d, reason: text.trim().slice(0, MAX_REASON) };
}
async function callHttp(handler, payload, ctx) {
  const url = checkUrl(expandEnv(handler.url, ctx.env));
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/plain",
    "User-Agent": `thinktwice/${VERSION}`
  };
  for (const [k, v] of Object.entries(handler.headers ?? {}))
    headers[k] = expandEnv(String(v), ctx.env);
  const body = handler.body === undefined ? payload : render(handler.body, payload);
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(handler.timeout * 1000)
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new HandlerError(`HTTP ${res.status}`);
    }
    return (await res.text()).slice(0, MAX_BODY);
  } catch (e) {
    if (e instanceof HandlerError)
      throw e;
    const err = e;
    throw new HandlerError(err?.name === "TimeoutError" ? "timed out" : err?.message || String(e));
  }
}
async function callMcp(handler, payload, ctx) {
  const args = handler.arguments === undefined ? payload : render(handler.arguments, payload);
  let result;
  try {
    result = await callTool(handler, args, ctx);
  } catch (e) {
    if (e instanceof McpError)
      throw new HandlerError(e.message);
    throw e;
  }
  const s = result.structured;
  if (typeof s === "object" && s !== null && (handler.reasonPath || handler.decisionPath || ("decision" in s) || ("reason" in s))) {
    return s;
  }
  return result.text;
}
function cacheFile(name, handler, rules, text, ctx) {
  const { cache: _, ...settings } = handler;
  const key = JSON.stringify([ctx.sessionId ?? "", ctx.tool ?? "Bash", name, settings, rules.map((r) => r.id).sort(), text]);
  return join3(stateDir(ctx), "cache", createHash("sha256").update(key).digest("hex") + ".json");
}
function cacheGet(path, ttl) {
  try {
    const data = JSON.parse(readFileSync3(path, "utf8"));
    if (Date.now() / 1000 - data.ts <= ttl && DECISIONS.includes(data.decision)) {
      return { decision: data.decision, reason: String(data.reason ?? ""), cached: true };
    }
  } catch {}
  return;
}
function cachePut(path, verdict) {
  try {
    const dir = dirname2(path);
    mkdirSync(dir, { recursive: true });
    const now = Date.now();
    for (const old of readdirSync(dir)) {
      const file = join3(dir, old);
      if (now - statSync(file).mtimeMs > 86400000)
        unlinkSync(file);
    }
    writeFileSync(path, JSON.stringify({ ts: now / 1000, decision: verdict.decision, reason: verdict.reason }));
  } catch {}
}
var assess = async (name, handler, rules, command, text, acks, ctx) => {
  const cache = handler.cache > 0 ? cacheFile(name, handler, rules, text, ctx) : undefined;
  if (cache) {
    const hit = cacheGet(cache, handler.cache);
    if (hit) {
      if (hit.decision === "allow" && !handler.mayAllow)
        hit.decision = "ack";
      return hit;
    }
  }
  const payload = buildPayload(rules, command, acks, ctx);
  let verdict;
  try {
    const answer = handler.type === "http" ? await callHttp(handler, payload, ctx) : await callMcp(handler, payload, ctx);
    verdict = interpret(handler, answer);
  } catch (e) {
    if (!(e instanceof HandlerError) && !(e instanceof ConfigError))
      throw e;
    const fallback = { ack: "ack", block: "deny", allow: "allow" }[handler.onError];
    return { decision: fallback, reason: "", error: e.message.slice(0, 300) };
  }
  if (verdict.decision === "allow" && !handler.mayAllow)
    verdict.decision = "ack";
  if (cache)
    cachePut(cache, verdict);
  return verdict;
};

// src/cli.ts
var USAGE = `thinktwice: a pause before risky shell commands

  thinktwice check [--assess] [--powershell] '<command>'
                             the decision for one command
  thinktwice rules           the active rules and where they come from
  thinktwice selftest        check every rule against its examples
  thinktwice init [--user]   write a starter thinktwice.json
  thinktwice log [-n N]      the last refusals and acknowledgements

\`check\` leaves handlers alone unless --assess is given. With --powershell the
command is checked as one of the PowerShell tool, otherwise as one of Bash; on
Windows \`commands\` match as in PowerShell for both. \`selftest\` reads the
examples as Bash commands and compares \`commands\` exactly on every platform.`;

class Exit extends Error {
  code;
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
function context(io) {
  const start = io.env.CLAUDE_PROJECT_DIR || io.cwd;
  return {
    env: io.env,
    home: homeOf(io.env),
    start,
    project: findProject(start),
    cwd: io.cwd,
    sessionId: "thinktwice-check"
  };
}
function load(ctx) {
  const config = loadConfig(ctx);
  if (config === undefined) {
    throw new Exit(1, `thinktwice: no configuration (looked for ${configFiles(ctx).join(", ")}); try \`thinktwice init\``);
  }
  return config;
}
function slowLines(config) {
  return config.rules.flatMap(slowPatterns).map((w) => `! ${w}`);
}
function brokenLines(config) {
  return config.broken.map((b) => `! ${b.path}: ${b.error} (file skipped, none of its rules apply)`);
}
var dry = async () => ({
  decision: "ack",
  reason: "not asked; `thinktwice check --assess` calls the handler."
});
async function check(args, io) {
  const live = args.includes("--assess");
  const powershell = args.includes("--powershell");
  const rest = args.filter((a) => a !== "--assess" && a !== "--powershell");
  if (rest.length !== 1)
    throw new Exit(2, "usage: thinktwice check [--assess] [--powershell] '<command>'");
  const ctx = { ...context(io), tool: powershell ? "PowerShell" : "Bash" };
  const config = load(ctx);
  for (const line of brokenLines(config))
    io.err(line);
  const d = await evaluate(rest[0], config, ctx, live ? assess : dry);
  const ids = d.hits.map((r) => r.id).join(", ") || "none";
  io.out(`${d.action}  (rules: ${ids}${d.acked.length > 0 ? `; acknowledged: ${d.acked.join(", ")}` : ""})`);
  if (d.reason)
    io.out(`
` + d.reason);
  return 0;
}
function rules(io) {
  const config = load(context(io));
  for (const src of config.sources)
    io.out(`# ${src}`);
  const width = Math.max(4, ...config.rules.map((r) => r.id.length));
  for (const r of config.rules) {
    io.out(`${r.id.padEnd(width)}  ${(r.action ?? config.defaultAction).padEnd(8)}  ${r.why}  (from ${r.source})`);
  }
  for (const [name, h] of Object.entries(config.handlers)) {
    const command = Array.isArray(h.command) ? h.command.join(" ") : h.command;
    io.out(`# handler ${name}: ${h.type} ${h.url ?? h.server ?? command ?? ""}${h.type === "mcp" ? ` tool ${h.tool}` : ""}`);
  }
  for (const p of problems(config))
    io.out(`! ${p}`);
  const slow = slowLines(config);
  for (const line of [...slow, ...brokenLines(config)])
    io.out(line);
  return config.broken.length > 0 || slow.length > 0 ? 1 : 0;
}
function test(io) {
  const config = load(context(io));
  const errors = [...selftest(config.rules), ...problems(config)];
  const k = config.broken.length;
  const skipped = k === 0 ? "" : `; ${k} broken file${k === 1 ? "" : "s"} skipped, none of ${k === 1 ? "its" : "their"} rules checked`;
  io.out(errors.join(`
`) || `thinktwice: ${config.rules.length} rules, all examples hold${skipped}`);
  const without = config.rules.filter((r) => !r.examples?.hit?.length).map((r) => r.id);
  if (without.length > 0)
    io.out(`no 'hit' example: ${without.join(", ")}`);
  const slow = slowLines(config);
  for (const line of [...slow, ...brokenLines(config)])
    io.out(line);
  return errors.length > 0 || slow.length > 0 || config.broken.length > 0 ? 1 : 0;
}
function init(args, io) {
  const ctx = context(io);
  const base = args.includes("--user") ? claudeDir(ctx) : join4(ctx.project, ".claude");
  const target = join4(base, "thinktwice.json");
  if (existsSync2(target))
    throw new Exit(1, `thinktwice: ${target} exists, left as it is`);
  mkdirSync2(base, { recursive: true });
  copyFileSync(join4(dirname3(import.meta.dir), "examples", "thinktwice.json"), target);
  io.out(`wrote ${target}
edit it, then run \`thinktwice selftest\``);
  return 0;
}
function showLog(args, io) {
  const n = args[0] === "-n" && /^\d+$/.test(args[1] ?? "") ? Number(args[1]) : 20;
  let lines = [];
  try {
    lines = readFileSync4(logPath(context(io)), "utf8").split(`
`).filter(Boolean).slice(-n);
  } catch {}
  for (const line of lines) {
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    const acks = Object.entries(e.acks ?? {}).map(([k, v]) => `${k}: ${v}`).join("; ");
    io.out(`${e.ts}  ${String(e.event).padEnd(7)}  ${(e.rules ?? []).join(",")}${acks ? `  [${acks}]` : ""}`);
    const [first = "", ...more] = stripAcks(String(e.command ?? "")).split(`
`);
    const rest = more.length === 0 ? "" : ` (+${more.length} line${more.length === 1 ? "" : "s"})`;
    io.out(`    ${first.slice(0, 160)}${rest}`);
  }
  return 0;
}
async function run(argv, io) {
  const [command, ...args] = argv;
  try {
    switch (command) {
      case "check":
        return await check(args, io);
      case "rules":
        return rules(io);
      case "selftest":
        return test(io);
      case "init":
        return init(args, io);
      case "log":
        return showLog(args, io);
      case "--version":
      case "-V":
        io.out(`thinktwice ${VERSION}`);
        return 0;
      default:
        io.out(USAGE);
        return command === "help" || command === "--help" || command === "-h" ? 0 : 2;
    }
  } catch (e) {
    if (e instanceof Exit) {
      io.err(e.message);
      return e.code;
    }
    if (e instanceof ConfigError) {
      io.err(`thinktwice: ${e.message}`);
      return 1;
    }
    throw e;
  }
}
if (import.meta.main) {
  process.exit(await run(process.argv.slice(2), {
    env: process.env,
    cwd: process.cwd(),
    out: (line) => console.log(line),
    err: (line) => console.error(line)
  }));
}
export {
  run
};

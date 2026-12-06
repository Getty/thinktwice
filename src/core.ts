// Matching and deciding. Everything here is programmatic: a command is risky
// because a configured rule matches its text, never because a model thinks so.
//
// A rule that matches takes one of these actions:
//
//   ack      refuse once, explain, let the agent resend with `# ack:<id> <reason>`
//   block    refuse, no acknowledgement possible
//   ask      hand the command to the user's permission prompt
//   <name>   ask the handler of that name (an HTTPS endpoint or an MCP tool)
//            what the damage could be; its answer becomes one of the above

import type { Assess, Config, Context, Rule } from "./types.ts";

export const MIN_REASON = 15;
export const BUILTIN_ACTIONS: readonly string[] = ["ack", "block", "ask"];
export const ID_RE = /^[A-Za-z0-9_.-]+$/;

const ACK_RE = /#\s*ack:([A-Za-z0-9_,.-]+)[ \t]+([^\n]*)/g;
const HEREDOC_RE = /<<(-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/g;
// A heredoc fed to one of these carries real commands and is checked.
const SHELL_SINK_RE =
  /\b(ssh|bash|sh|zsh|dash|ksh|fish|sudo|doas|su|chroot|nsenter|qm\s+guest\s+exec|pct\s+exec|kubectl\s+exec|docker\s+exec|podman\s+exec)\b/;

// Between the words of a `commands` entry: any number of options, each with
// at most one value. `kubectl delete` so also finds `kubectl -n prod delete`.
const GAP = "(?:\\s+-\\S+(?:\\s+[^\\s-]\\S*)??)*?\\s+";

export class RuleError extends Error {}

/** The regex for one `commands` entry such as "git push". */
export function commandRegex(phrase: string): string {
  const words = phrase.split(/\s+/).filter(Boolean);
  if (words.length === 0) throw new RuleError("empty entry in 'commands'");
  const escaped = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return "(?<![\\w.-])" + escaped.join(GAP) + "(?![\\w-])";
}

/** A pattern from a rule file. A leading `(?i)`, `(?m)`, `(?s)` (or a mix) sets flags. */
export function toRegExp(source: string): RegExp {
  let flags = "";
  const inline = /^\(\?([a-zA-Z]+)\)/.exec(source);
  if (inline) {
    for (const f of inline[1]!) {
      if (!"ims".includes(f)) throw new RuleError(`inline flag '${f}' is not supported (i, m and s are)`);
      if (!flags.includes(f)) flags += f;
    }
    source = source.slice(inline[0].length);
  }
  try {
    return new RegExp(source, flags);
  } catch (e) {
    throw new RuleError(`bad regex: ${(e as Error).message}`);
  }
}

/** Validate one rule from a configuration file and compile its matchers. */
export function compileRule(raw: unknown, source: string): Rule {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new RuleError(`rule is not an object: ${JSON.stringify(raw)}`);
  }
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || !ID_RE.test(r.id)) {
    throw new RuleError(`rule needs an 'id' of letters, digits, '_', '.', '-': ${JSON.stringify(raw)}`);
  }
  const id = r.id;
  if (typeof r.why !== "string" || r.why.trim() === "") throw new RuleError(`rule '${id}' needs a 'why'`);
  const commands = typeof r.commands === "string" ? [r.commands] : r.commands ?? [];
  if (!Array.isArray(commands) || commands.some((c) => typeof c !== "string")) {
    throw new RuleError(`rule '${id}': 'commands' is a list of strings`);
  }
  for (const key of ["pattern", "unless", "check"] as const) {
    if (r[key] !== undefined && typeof r[key] !== "string") throw new RuleError(`rule '${id}': '${key}' is a string`);
  }
  if (!r.pattern && commands.length === 0) throw new RuleError(`rule '${id}' needs 'commands' or 'pattern'`);
  let action = r.action;
  if (action === undefined && r.level !== undefined) {
    action = { think: "ack", block: "block" }[String(r.level)];
    if (action === undefined) throw new RuleError(`rule '${id}': level must be 'think' or 'block'`);
  }
  if (action !== undefined && (typeof action !== "string" || !ID_RE.test(action))) {
    throw new RuleError(`rule '${id}': unusable action ${JSON.stringify(action)}`);
  }
  const rule: Rule = { id, why: r.why, source, matchers: [] };
  try {
    rule.matchers = (commands as string[]).map((c) => new RegExp(commandRegex(c)));
    if (r.pattern) rule.matchers.push(toRegExp(r.pattern as string));
    if (r.unless) rule.unless = toRegExp(r.unless as string);
  } catch (e) {
    throw new RuleError(`rule '${id}': ${(e as Error).message}`);
  }
  if (r.check) rule.check = r.check as string;
  if (action !== undefined) rule.action = action as string;
  if (typeof r.examples === "object" && r.examples !== null) rule.examples = r.examples as Rule["examples"];
  return rule;
}

export function matches(rule: Rule, text: string): boolean {
  if (!rule.matchers.some((rx) => rx.test(text))) return false;
  return !(rule.unless && rule.unless.test(text));
}

export function parseAcks(command: string): Record<string, string> {
  const acks: Record<string, string> = {};
  for (const m of command.matchAll(ACK_RE)) {
    for (const id of m[1]!.split(",")) if (id) acks[id] = m[2]!.trim();
  }
  return acks;
}

/**
 * The command without its ack comments, so that an acknowledged resend is checked (and cached)
 * as the same text. An ack alone on its line goes with that line's break; an ack after a command
 * goes with the blanks before it, and the break that ends the line stays, so the next line's
 * command never merges into this one. Removes nothing parseAcks() does not read as an ack.
 */
export function stripAcks(command: string): string {
  let out = "";
  let at = 0;
  for (const m of command.matchAll(ACK_RE)) {
    let start = m.index;
    let end = start + m[0].length;
    if (command[end - 1] === "\r") end--; // a CRLF break stays whole
    while (start > at && (command[start - 1] === " " || command[start - 1] === "\t")) start--;
    let dropBreakBefore = false;
    if (start === 0 || command[start - 1] === "\n") {
      if (command.startsWith("\r\n", end)) end += 2;
      else if (command[end] === "\n") end += 1;
      else dropBreakBefore = true; // the last line: the break before it goes instead
    }
    out += command.slice(at, start);
    if (dropBreakBefore) out = out.replace(/\r?\n$/, "");
    at = end;
  }
  return out + command.slice(at);
}

/**
 * Drop heredoc bodies that are only data (cat, tee, python, perl ...).
 * Bodies whose head line feeds a shell (ssh, bash, sudo, ... exec) stay.
 */
export function stripHeredocs(command: string): string {
  const lines = command.split("\n");
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i++]!;
    out.push(line);
    for (const m of line.matchAll(HEREDOC_RE)) {
      const keep = SHELL_SINK_RE.test(line.split("<<", 1)[0]!);
      while (i < lines.length) {
        const body = lines[i++]!;
        if ((m[1] ? body.replace(/^\t+/, "") : body) === m[3]) {
          out.push(body);
          break;
        }
        if (keep) out.push(body);
      }
    }
  }
  return out.join("\n");
}

/** The part of a command the rules look at. */
export function checkedText(command: string): string {
  return stripHeredocs(stripAcks(command));
}

interface Group {
  kind: "ack" | "block" | "ask" | "allow";
  rules: Rule[];
  handler: string;
  note: string;
}

export interface Decision {
  action: "allow" | "deny" | "ask";
  hits: Rule[];
  acked: string[];
  verdicts: Record<string, { decision: string; cached: boolean; error?: string }>;
  reason: string;
}

function indent(text: string): string {
  return text.trim().split("\n").join("\n   ");
}

function describe(group: Group, rules: Rule[], out: string[]): void {
  for (const r of rules) {
    if (group.kind === "block") {
      out.push(`\n⛔ [${r.id}] ${group.handler ? `refused by ${group.handler}` : "blocked"}: ${r.why}`);
    } else {
      out.push(`\n⚠ [${r.id}] ${r.why}`);
    }
    if (r.check) out.push(`   Check first: ${indent(r.check)}`);
  }
  if (group.note) out.push(`   ${group.handler ? `Assessment (${group.handler})` : "Note"}: ${indent(group.note)}`);
  if (group.kind === "block") {
    out.push("   Cannot be acknowledged. If it really has to happen, the user runs the command themselves (`! <command>`).");
  }
}

/** Decide about one command. `assess` asks a handler; rules alone decide whether it is asked. */
export async function evaluate(command: string, config: Config, context: Context, assess: Assess): Promise<Decision> {
  const acks = parseAcks(command);
  const text = checkedText(command);
  const d: Decision = { action: "allow", hits: [], acked: [], verdicts: {}, reason: "" };
  d.hits = config.rules.filter((r) => matches(r, text));
  if (d.hits.length === 0) return d;

  const groups: Group[] = [];
  const byHandler = new Map<string, Rule[]>();
  for (const r of d.hits) {
    const action = r.action ?? config.defaultAction;
    if (BUILTIN_ACTIONS.includes(action)) {
      groups.push({ kind: action as Group["kind"], rules: [r], handler: "", note: "" });
    } else {
      byHandler.set(action, [...(byHandler.get(action) ?? []), r]);
    }
  }
  const locallyBlocked = groups.some((g) => g.kind === "block");

  for (const [name, rules] of byHandler) {
    const handler = config.handlers[name];
    if (handler === undefined) {
      const note = `Handler '${name}' is not configured; an acknowledgement is required instead.`;
      groups.push({ kind: "ack", rules, handler: "", note });
      continue;
    }
    if (locallyBlocked) {
      // the command is refused anyway: spare the call
      groups.push({ kind: "ack", rules, handler: "", note: "" });
      continue;
    }
    const v = await assess(name, handler, rules, command, text, acks, context);
    d.verdicts[name] = { decision: v.decision, cached: v.cached === true, ...(v.error ? { error: v.error } : {}) };
    const kind = ({ deny: "block", ack: "ack", ask: "ask", allow: "allow" } as const)[v.decision];
    let note = v.reason;
    if (v.error) {
      note = `unavailable (${v.error}).` + (kind === "ack" ? " An acknowledgement is required instead." : "");
    }
    groups.push({ kind, rules, handler: name, note });
  }

  const open: string[] = [];
  const short: string[] = [];
  for (const g of groups) {
    if (g.kind !== "ack") continue;
    for (const r of g.rules) {
      const reason = acks[r.id];
      if (reason === undefined) open.push(r.id);
      else if (reason.length < MIN_REASON) short.push(r.id);
      else d.acked.push(r.id);
    }
  }
  const pending = [...open, ...short];

  if (pending.length > 0 || groups.some((g) => g.kind === "block")) {
    d.action = "deny";
    const out = ["thinktwice: this command was stopped. Think first, then acknowledge."];
    for (const g of groups) {
      if (g.kind === "block") describe(g, g.rules, out);
      else if (g.kind === "ack") {
        const rules = g.rules.filter((r) => pending.includes(r.id));
        if (rules.length > 0) describe(g, rules, out);
      }
    }
    if (short.length > 0) {
      out.push(`\nThe reason is too short (at least ${MIN_REASON} characters) for: ${short.join(", ")}`);
    }
    if (pending.length > 0) {
      out.push(
        "\nMissing: an acknowledgement. If the user approved this action, or it clearly belongs to the task, " +
          "and you checked the points above, send the same command again with this first line:\n\n" +
          `    # ack:${pending.join(",")} <reason: who approved what, what you checked>\n\n` +
          "If the action is NOT approved: do not acknowledge, ask the user.",
      );
    }
    d.reason = out.join("\n");
  } else if (groups.some((g) => g.kind === "ask")) {
    d.action = "ask";
    const out = ["thinktwice: this command needs the user's confirmation."];
    for (const g of groups) if (g.kind === "ask") describe(g, g.rules, out);
    d.reason = out.join("\n");
  }
  return d;
}

/** Check every rule against its own examples; returns the failures. */
export function selftest(rules: Rule[]): string[] {
  const errors: string[] = [];
  for (const r of rules) {
    for (const cmd of r.examples?.hit ?? []) {
      if (!matches(r, checkedText(cmd))) errors.push(`[${r.id}] should match, does not: ${cmd}`);
    }
    for (const cmd of r.examples?.miss ?? []) {
      if (matches(r, checkedText(cmd))) errors.push(`[${r.id}] should NOT match, does: ${cmd}`);
    }
  }
  return errors;
}

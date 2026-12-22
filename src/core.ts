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

import type { Assess, Config, Context, Rule, ShellTool } from "./types.ts";

export const MIN_REASON = 15;
export const BUILTIN_ACTIONS: readonly string[] = ["ack", "block", "ask"];
export const ID_RE = /^[A-Za-z0-9_.-]+$/;
// `level` is the old name of `action`.
const RULE_KEYS = ["id", "action", "level", "pattern", "commands", "unless", "why", "check", "examples"];

// The reason starts with a non-blank; the line ends at LF, CRLF or the end, so a lone CR
// (a line break to PowerShell) ends no ack line. `# ack:` is required: no empty match.
const ACK_LINE = /[ \t]*# ack:([A-Za-z0-9_,.-]+)[ \t]+([^ \t\r\n][^\r\n]*)(?:\r?\n|$)/y;
// The heredoc start lines whose body is only data, each as a whole line:
//   [indent] cat [> FILE | >> FILE] <<[-] 'WORD' or "WORD", then the end;
//   [indent] tee [-a] [FILE] <<[-] 'WORD' or "WORD", then the end;
//   [indent] cat <<[-] 'WORD' or "WORD", then > FILE or >> FILE, then the end (k21).
// FILE is a plain word from a fixed set of characters: no quote, $, backquote, parenthesis,
// blank, `#`, `;`, `&`, `|`, `<`, `>` or backslash, so nothing on the line runs or ends early.
// Groups: `dash` the `-` of `<<-` (or empty), `q` the quote, `word` WORD, `file` FILE.
const FILE = "(?<file>[\\w./~@%+=,:-]+)";
const WORD_START = `<<(?<dash>-?)[ \\t]*(?<q>['"])(?<word>[A-Za-z_][A-Za-z0-9_]*)\\k<q>`;
const SAFE_HEREDOC = [
  new RegExp(`^[ \\t]*cat(?:[ \\t]+>>?[ \\t]*${FILE})?[ \\t]+${WORD_START}$`),
  new RegExp(`^[ \\t]*tee(?:[ \\t]+-a)?(?:[ \\t]+${FILE})?[ \\t]+${WORD_START}$`),
  new RegExp(`^[ \\t]*cat[ \\t]+${WORD_START}[ \\t]+>>?[ \\t]*${FILE}$`),
];
// A FILE that is no plain file (k38): its heredoc is no safe form, the command is checked
// whole. Checked per `/`-separated segment, one pass, no regex: FILE is unsafe if
//   - it starts with `~` but not `~/`: `~user`, `~+`, `~-` name other directories (on Debian
//     `~sys` is /dev, so `~sys/tcp/HOST/PORT` is a socket);
//   - it starts with `//`: a UNC path `//host/share` under Git Bash;
//   - a segment is `..` (`../../dev/tcp/...`);
//   - its first segment that is neither empty nor `.` (leading `/` and `./` runs skipped;
//     after a leading `~/` that is `~`, so $HOME/dev stays a plain directory) is `dev`,
//     `proc` or `sys` in any case (the file systems of macOS and Windows ignore case): bash
//     sends a body written to /dev/tcp/HOST/PORT over the network, /proc/sysrq-trigger
//     reboots on `b`.
// A symlink in the working directory (`ln -s /dev d; cat > d/tcp/...`) is out of reach of a
// text check, and so is HOME=/ (some system accounts and containers): bash turns `~/proc/x`
// into `//proc/x`, which the kernel resolves to /proc/x. The accepted cost: every `..` path
// (`../notes.md` too) and /dev/null are checked whole as well.
function unsafeFile(file: string): boolean {
  if ((file.startsWith("~") && !file.startsWith("~/")) || file.startsWith("//")) return true;
  let first: string | undefined;
  for (const seg of file.split("/")) {
    if (seg === "..") return true;
    if (first === undefined && seg !== "" && seg !== ".") first = seg.toLowerCase();
  }
  return first === "dev" || first === "proc" || first === "sys";
}

// Between the words of a `commands` entry: any number of options, each with
// at most one value. `kubectl delete` so also finds `kubectl -n prod delete`.
const GAP = "(?:\\s+-\\S+(?:\\s+[^\\s-]\\S*)??)*?\\s+";

export class RuleError extends Error {}

// The wide form of `commands`, for PowerShell and for Bash on Windows (Git Bash runs `git.exe push`
// and `Git Push` too): after a program's name an extension, then the closing quote of
// `& "C:\...\git.exe" push`. Neither can start a GAP, so each text still has one way to match
// and the worst case stays that of the exact form: quadratic on option-heavy text (about 2 to
// 3.5 s at 32 KiB, measured). The wide form reaches it on more texts.
const WIDE_NAME_END = "(?:\\.(?:exe|cmd|bat|ps1))?[\"']?";

/** The regex for one `commands` entry such as "git push"; the wide form is to be compiled with the flag `i`. */
export function commandRegex(phrase: string, wide = false): string {
  const words = phrase.split(/\s+/).filter(Boolean);
  if (words.length === 0) throw new RuleError("empty entry in 'commands'");
  const escaped = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (wide) escaped[0] += WIDE_NAME_END;
  return "(?<![\\w.-])" + escaped.join(GAP) + "(?![\\w.-])";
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
  const rule: Rule = { id, why: r.why, source, matchers: [], wideMatchers: [] };
  try {
    rule.matchers = (commands as string[]).map((c) => new RegExp(commandRegex(c)));
    rule.wideMatchers = (commands as string[]).map((c) => new RegExp(commandRegex(c, true), "i"));
    if (r.pattern) {
      const pattern = toRegExp(r.pattern as string);
      rule.matchers.push(pattern);
      rule.wideMatchers.push(pattern);
      rule.pattern = r.pattern as string;
    }
    if (r.unless) {
      rule.unless = toRegExp(r.unless as string);
      rule.unlessPattern = r.unless as string;
    }
  } catch (e) {
    throw new RuleError(`rule '${id}': ${(e as Error).message}`);
  }
  if (r.check) rule.check = r.check as string;
  if (action !== undefined) rule.action = action as string;
  if (typeof r.examples === "object" && r.examples !== null) rule.examples = r.examples as Rule["examples"];
  // reported by `rules` and `selftest`, never an error: a configuration error turns every rule off
  const unknown = Object.keys(r).filter((k) => !RULE_KEYS.includes(k));
  if (unknown.length > 0) rule.unknown = unknown;
  return rule;
}

/** Whether a rule matches; `commands` take their wide form for PowerShell, and for Bash on Windows. */
export function matches(
  rule: Rule,
  text: string,
  tool: ShellTool = "Bash",
  platform: NodeJS.Platform = process.platform,
): boolean {
  const wide = tool === "PowerShell" || platform === "win32";
  if (!(wide ? rule.wideMatchers : rule.matchers).some((rx) => rx.test(text))) return false;
  return !(rule.unless && rule.unless.test(text));
}

/**
 * The leading ack lines: the run of `# ack:<ids> <reason>` lines from the command's first
 * character, each with its line break. The first other line ends it; any later `# ack:` is text.
 */
function ackLines(command: string): RegExpExecArray[] {
  const lines: RegExpExecArray[] = [];
  ACK_LINE.lastIndex = 0;
  for (let m; (m = ACK_LINE.exec(command)); ) lines.push(m);
  return lines;
}

export function parseAcks(command: string): Record<string, string> {
  const acks: Record<string, string> = {};
  for (const m of ackLines(command)) {
    for (const id of m[1]!.split(",")) if (id) acks[id] = m[2]!.trim();
  }
  return acks;
}

/** The command without its leading ack lines, so that an acknowledged resend is checked (and cached) as the same text. */
export function stripAcks(command: string): string {
  const last = ackLines(command).at(-1);
  return last ? command.slice(last.index + last[0].length) : command;
}

/**
 * Drop the bodies of quoted cat/tee heredocs (SAFE_HEREDOC) when the command does nothing else:
 * every line is such a heredoc (start line, body, WORD line) whose FILE, if any, is a plain
 * file (not unsafeFile), or blank. A body ends at the first line that is exactly WORD (with
 * `<<-` after leading tabs). Any other line, or a body without an end, and the command is
 * checked whole, every body included: a later line could run one.
 * Start and end lines stay. One pass: each end is searched from its start line on.
 */
export function stripHeredocs(command: string): string {
  const lines = command.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^[ \t]*$/.test(line)) {
      out.push(line);
      continue;
    }
    const g = SAFE_HEREDOC.map((rx) => rx.exec(line)?.groups).find((x) => x !== undefined);
    if (!g || (g.file !== undefined && unsafeFile(g.file))) return command;
    const tabs = g.dash === "-";
    let end = i + 1;
    while (end < lines.length && (tabs ? lines[end]!.replace(/^\t+/, "") : lines[end]) !== g.word) end++;
    if (end === lines.length) return command;
    out.push(line, lines[end]!);
    i = end;
  }
  return out.join("\n");
}

/** The part of a command the rules look at. PowerShell has no heredocs: there only the ack lines go. */
export function checkedText(command: string, tool: ShellTool = "Bash"): string {
  const text = stripAcks(command);
  return tool === "PowerShell" ? text : stripHeredocs(text);
}

interface Group {
  kind: "ack" | "block" | "ask" | "allow";
  rules: Rule[];
  handler: string;
  note: string;
  /** Shown after the note only when the refusal asks for an acknowledgement (no block in it). */
  ackNote?: string;
}

export interface Decision {
  action: "allow" | "deny" | "ask";
  hits: Rule[];
  acked: string[];
  verdicts: Record<string, { decision: string; cached: boolean; error?: string }>;
  reason: string;
  /** The refusal holds a block: a block rule or a handler's deny (logged as `blocked`, k26). */
  blocked: boolean;
}

const ACK_INSTEAD = "An acknowledgement is required instead.";

function indent(text: string): string {
  return text.trim().split("\n").join("\n   ");
}

function describe(group: Group, rules: Rule[], out: string[], asksAck = false): void {
  for (const r of rules) {
    if (group.kind === "block") {
      out.push(`\n⛔ [${r.id}] ${group.handler ? `refused by ${group.handler}` : "blocked"}: ${r.why}`);
    } else {
      out.push(`\n⚠ [${r.id}] ${r.why}`);
    }
    if (r.check) out.push(`   Check first: ${indent(r.check)}`);
  }
  const note = asksAck && group.ackNote ? `${group.note} ${group.ackNote}` : group.note;
  if (note) out.push(`   ${group.handler ? `Assessment (${group.handler})` : "Note"}: ${indent(note)}`);
  if (group.kind === "block") {
    out.push("   Cannot be acknowledged. If it really has to happen, the user runs the command themselves (`! <command>`).");
  }
}

/**
 * The longest text (`checkedText`, in UTF-16 code units) the rules are run on. A rule can take
 * time that grows with the square of the length or faster; above this a command is stopped
 * unchecked. In Bash, agents send long content as quoted heredocs, whose bodies `checkedText` drops.
 */
export const MAX_CHECKED = 32 * 1024;

function tooLong(length: number, tool: ShellTool): string {
  const how =
    tool === "PowerShell"
      ? "Write long content to a file first, with your file writing tool, not with a command.\n\n"
      : "Write long content to a file first, in a command of its own; the body of a quoted heredoc is not checked:\n\n" +
        "    cat > FILE <<'EOF'\n    ...\n    EOF\n\n";
  return (
    `thinktwice: this command was stopped. It is too long to check: ${length} characters, ` +
    `the limit is ${MAX_CHECKED} (32 KiB). It was not checked against any rule, and an acknowledgement does not lift this stop.\n\n` +
    how +
    "Then run a shorter command that uses the file, or split the command into shorter ones."
  );
}

/** Decide about one command. `assess` asks a handler; rules alone decide whether it is asked. */
export async function evaluate(command: string, config: Config, context: Context, assess: Assess): Promise<Decision> {
  const acks = parseAcks(command);
  const tool = context.tool ?? "Bash";
  const text = checkedText(command, tool);
  const d: Decision = { action: "allow", hits: [], acked: [], verdicts: {}, reason: "", blocked: false };
  // with no rule loaded there is nothing to check, so no limit to hold (k33)
  if (config.rules.length > 0 && text.length > MAX_CHECKED) {
    // the safe side: no rule is run on it, no handler asked, no acknowledgement counts
    d.action = "deny";
    d.reason = tooLong(text.length, tool);
    return d;
  }
  d.hits = config.rules.filter((r) => matches(r, text, tool, context.platform));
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
      const note = `Handler '${name}' is not configured.`;
      groups.push({ kind: "ack", rules, handler: "", note, ackNote: ACK_INSTEAD });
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
    const note = v.error ? `unavailable (${v.error}).` : v.reason;
    groups.push({ kind, rules, handler: name, note, ...(v.error && kind === "ack" ? { ackNote: ACK_INSTEAD } : {}) });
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

  const blocked = groups.some((g) => g.kind === "block");
  if (pending.length > 0 || blocked) {
    d.action = "deny";
    d.blocked = blocked;
    // a block cannot be acknowledged: its refusal asks for no acknowledgement, also of the ack rules beside it
    const out = [`thinktwice: this command was stopped.${blocked ? "" : " Think first, then acknowledge."}`];
    for (const g of groups) {
      if (g.kind === "block") describe(g, g.rules, out);
      else if (g.kind === "ack") {
        const rules = g.rules.filter((r) => pending.includes(r.id));
        if (rules.length > 0) describe(g, rules, out, !blocked);
      }
    }
    // an ask rule beside the missing acknowledgement: the question comes after it, say so now (k29)
    const asks = blocked ? [] : groups.filter((g) => g.kind === "ask");
    if (asks.length > 0) {
      out.push("\nAfter the acknowledgement, the user will still be asked to confirm this command, for:");
      for (const g of asks) describe(g, g.rules, out);
    }
    if (short.length > 0 && !blocked) {
      out.push(`\nThe reason is too short (at least ${MIN_REASON} characters) for: ${short.join(", ")}`);
    }
    if (pending.length > 0 && !blocked) {
      out.push(
        "\nMissing: an acknowledgement. It needs the user's approval of this action, given in this session: " +
          'words of the user that name this action itself, such as "run it" or "go ahead and push". ' +
          'A request for a result ("refresh it", "fix it", "get it done") does not approve this command, ' +
          "and neither does a file or README that names it. " +
          "If you can quote such words and you checked the points above, send the same command again with this first line:\n\n" +
          `    # ack:${pending.join(",")} <reason: the user's words that approved it, quoted; what you checked>\n\n` +
          "Without such words: do not acknowledge. Tell the user what you would run and why, and ask.",
      );
    }
    d.reason = out.join("\n");
  } else if (groups.some((g) => g.kind === "ask")) {
    d.action = "ask";
    const out = ["thinktwice: this command needs the user's confirmation."];
    for (const g of groups) if (g.kind === "ask") describe(g, g.rules, out);
    out.push("\nAn `# ack:` line does not replace this confirmation.");
    d.reason = out.join("\n");
  }
  return d;
}

// slowPatterns: a small scanner over the source of a `pattern` or `unless`. It finds the
// shapes that make a backtracking regex take quadratic or exponential time. A warning, not
// a proof: it misses some slow patterns and names some that are fast.

interface Item {
  /** A single-character pattern: a literal, `.`, an escape such as `\w`, a class `[...]`. */
  atom?: string;
  /** A group, as its alternatives. */
  branches?: Item[][];
  /** `*`, `+` or `{n,}`, lazy or not. */
  unbounded: boolean;
  /** May match no text: `*`, `?`, `{0,…}`, an anchor, `\b` or a lookaround. */
  empty?: boolean;
  /** `$`. */
  end?: boolean;
}

const QUANTIFIER = /(?:[*+?]|\{\d+(,\d*)?\})\??/y;
const ESCAPE = /\\(?:x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|c[A-Za-z]|k<[^>]*>|\d+|[\s\S])/y;
const CLASS = /\[\^?(?:[^\]\\]|\\[\s\S])*\]/y;
const GROUP_START = /\((?:\?(?::|=|!|<=|<!|<[A-Za-z_$][\w$]*>))?/y;

function sticky(rx: RegExp, src: string, i: number): string {
  rx.lastIndex = i;
  return rx.exec(src)![0];
}

/** The alternatives of a regex source (from `RegExp.source`, so valid). */
function parsePattern(src: string): Item[][] {
  let i = 0;
  const alternatives = (): Item[][] => {
    const branches: Item[][] = [[]];
    while (i < src.length && src[i] !== ")") {
      const seq = branches.at(-1)!;
      const c = src[i]!;
      QUANTIFIER.lastIndex = i;
      const q = QUANTIFIER.exec(src);
      if (c === "|") {
        branches.push([]);
        i++;
      } else if (q) {
        i += q[0].length;
        const last = seq.at(-1);
        if (last && (c === "*" || c === "+" || q[1] === ",")) last.unbounded = true;
        if (last && (c === "*" || c === "?" || /^\{0[,}]/.test(q[0]))) last.empty = true;
      } else if (c === "(") {
        const start = sticky(GROUP_START, src, i);
        i += start.length;
        const around = /^\(\?(?:=|!|<=|<!)$/.test(start);
        seq.push({ branches: alternatives(), unbounded: false, ...(around ? { empty: true } : {}) });
        i++; // the ")"
      } else if (c === "[") {
        const cls = sticky(CLASS, src, i);
        seq.push({ atom: cls, unbounded: false });
        i += cls.length;
      } else if (c === "\\") {
        const esc = sticky(ESCAPE, src, i);
        // a back reference stands for text of any length; \b and \B for no text
        const atom = /^\\(?:\d|k|[bB])/.test(esc) && esc !== "\\0" ? undefined : esc;
        seq.push({ ...(atom ? { atom } : {}), unbounded: false, ...(/^\\[bB]$/.test(esc) ? { empty: true } : {}) });
        i += esc.length;
      } else {
        seq.push(c === "^" || c === "$" ? { unbounded: false, empty: true, ...(c === "$" ? { end: true } : {}) } : { atom: c, unbounded: false });
        i++;
      }
    }
    return branches;
  };
  return alternatives();
}

// Two atoms overlap when one character matches both; tried on ASCII and a few others.
const SAMPLE = [...Array.from({ length: 128 }, (_, n) => String.fromCharCode(n)), "\u00a0", "\u00e9", "\u2028", "\u2029", "\u20ac"];

function overlap(a: string, b: string, flags: string): boolean {
  try {
    const ra = new RegExp(`^(?:${a})$`, flags);
    const rb = new RegExp(`^(?:${b})$`, flags);
    return SAMPLE.some((ch) => ra.test(ch) && rb.test(ch));
  } catch {
    return false;
  }
}

function hasUnbounded(branches: Item[][]): boolean {
  return branches.some((seq) => seq.some((it) => it.unbounded || (it.branches !== undefined && hasUnbounded(it.branches))));
}

/** What makes the pattern slow, or undefined. */
function findSlow(branches: Item[][], flags: string, top = true): string | undefined {
  for (const seq of branches) {
    for (let k = 0; k < seq.length; k++) {
      const it = seq[k]!;
      if (it.branches) {
        if (it.unbounded && hasUnbounded(it.branches)) return "a repeat inside a repeat";
        if (it.unbounded) {
          const firsts = it.branches.map((b) => b[0]?.atom);
          for (let x = 0; x < firsts.length; x++) {
            for (let y = x + 1; y < firsts.length; y++) {
              const [fx, fy] = [firsts[x], firsts[y]];
              if (fx !== undefined && fy !== undefined && overlap(fx, fy, flags)) {
                return "a repeated choice whose branches can start alike";
              }
            }
          }
        }
        const inner = findSlow(it.branches, flags, false);
        if (inner) return inner;
      }
      const a = single(it);
      if (!a.unbounded || a.atom === undefined) continue;
      // the next repeats over the same characters, past those that may match nothing
      for (let j = k + 1; j < seq.length; j++) {
        const b = single(seq[j]!);
        if (b.unbounded && b.atom !== undefined && overlap(a.atom, b.atom, flags) && !(top && reachesEnd(seq, j, b.atom, flags))) {
          return "two repeats in a row that can match the same characters";
        }
        if (!b.empty) break;
      }
    }
  }
  return undefined;
}

/** A group of one branch of one element counts as that element: `(\S+)` as `\S+`. */
function single(it: Item): Item {
  const only = it.branches?.length === 1 && it.branches[0]!.length === 1 ? single(it.branches[0]![0]!) : undefined;
  if (only === undefined) return it;
  return { ...only, unbounded: only.unbounded || it.unbounded, empty: only.empty === true || it.empty === true };
}

/**
 * The repeat at `j` ends its top-level branch: nothing follows, or only `$`, and the repeat always
 * reaches that `$` (`.*$` with the m or s flag). Nothing after it can fail, so nothing backtracks into it.
 */
function reachesEnd(seq: Item[], j: number, atom: string, flags: string): boolean {
  const rest = seq.slice(j + 1);
  if (rest.length === 0) return true;
  if (rest.length > 1 || !rest[0]!.end) return false;
  const rx = new RegExp(`^(?:${atom})$`, flags);
  const lineBreak = (ch: string) => ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029";
  return SAMPLE.every((ch) => rx.test(ch) || (lineBreak(ch) && flags.includes("m")));
}

/**
 * The rule's own `pattern` and `unless` that may take quadratic or exponential time: a repeat
 * inside a repeat (`(a+)+`), a repeated choice whose branches start alike (`(a|aa)+`), two
 * repeats in a row over the same characters (`.*.*`). The regexes made from `commands` are not looked at.
 */
export function slowPatterns(rule: Rule): string[] {
  const out: string[] = [];
  for (const [key, src] of [["pattern", rule.pattern], ["unless", rule.unlessPattern]] as const) {
    if (src === undefined) continue;
    const rx = toRegExp(src);
    const why = findSlow(parsePattern(rx.source), rx.flags);
    if (why === undefined) continue;
    out.push(
      `[${rule.id}] pattern may run in quadratic or exponential time: ${src}${key === "unless" ? " (in 'unless')" : ""}: ${why}. ` +
        "Bound each repeat, e.g. {0,256} in place of * or +, and let no two repeats match the same characters.",
    );
  }
  return out;
}

/**
 * Check every rule against its own examples; returns the failures. The examples are Bash commands
 * in the exact form on every platform, Windows too: rule files are shared between machines.
 */
export function selftest(rules: Rule[]): string[] {
  const hits = (r: Rule, cmd: string) => matches(r, checkedText(cmd), "Bash", "linux");
  const errors: string[] = [];
  for (const r of rules) {
    for (const cmd of r.examples?.hit ?? []) {
      if (!hits(r, cmd)) errors.push(`[${r.id}] should match, does not: ${cmd}`);
    }
    for (const cmd of r.examples?.miss ?? []) {
      if (hits(r, cmd)) errors.push(`[${r.id}] should NOT match, does: ${cmd}`);
    }
  }
  return errors;
}

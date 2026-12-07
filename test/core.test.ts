import { describe, expect, test } from "bun:test";

import { compileHandler } from "../src/config.ts";
import { checkedText, commandRegex, compileRule, evaluate, parseAcks, selftest, stripHeredocs, toRegExp } from "../src/core.ts";
import type { Assess } from "../src/types.ts";
import { RULES, config, context, rules } from "./lib/helper.ts";

const never: Assess = async () => {
  throw new Error("no handler expected");
};
const run = (command: string, cfg = config()) => evaluate(command, cfg, context(), never);

describe("evaluate", () => {
  test("a harmless command is allowed", async () => {
    const d = await run("ls -la");
    expect(d.action).toBe("allow");
    expect(d.hits).toEqual([]);
  });

  test("a matching rule without acknowledgement is denied with the hint", async () => {
    const d = await run("ssh root@host 'zfs destroy rpool/x'");
    expect(d.action).toBe("deny");
    expect(d.reason).toContain("[zfs-destroy] Deletes data for good.");
    expect(d.reason).toContain("# ack:zfs-destroy <reason");
  });

  test("the check is shown", async () => {
    expect((await run("reboot")).reason).toContain("Check first: Which host?");
  });

  test("an acknowledgement with a reason allows", async () => {
    const d = await run("# ack:zfs-destroy the user approved deleting the test dataset\nzfs destroy rpool/test");
    expect(d.action).toBe("allow");
    expect(d.acked).toEqual(["zfs-destroy"]);
  });

  test("a reason that is too short is denied", async () => {
    const d = await run("# ack:zfs-destroy ok\nzfs destroy rpool/test");
    expect(d.action).toBe("deny");
    expect(d.reason).toContain("too short");
  });

  test("an acknowledgement for another rule does not count", async () => {
    const d = await run("# ack:reboot the user wants the restart now\nzfs destroy rpool/test");
    expect(d.action).toBe("deny");
    expect(d.reason).toContain("# ack:zfs-destroy ");
  });

  test("two hits need both acknowledgements, only the open one is asked for", async () => {
    const d = await run("# ack:reboot the user wants the restart now\nzfs destroy rpool/t && reboot");
    expect(d.action).toBe("deny");
    expect(d.reason).toContain("# ack:zfs-destroy ");
    expect(d.reason).not.toContain("[reboot]");
  });

  test("one acknowledgement can name several rules", async () => {
    const d = await run("# ack:zfs-destroy,reboot the user approved both explicitly\nzfs destroy rpool/t && reboot");
    expect(d.action).toBe("allow");
    expect(d.acked.sort()).toEqual(["reboot", "zfs-destroy"]);
  });

  test("a block rule cannot be acknowledged", async () => {
    const d = await run("# ack:rm-rf-root,rm-r I am really quite sure about this\nrm -rf / ");
    expect(d.action).toBe("deny");
    expect(d.reason).toContain("⛔ [rm-rf-root] blocked");
    expect(d.reason).toContain("Cannot be acknowledged");
  });

  test("unless lifts a match", async () => {
    expect((await run("rm -rf /tmp/claude-1000/x")).action).toBe("allow");
    expect((await run("rm -rf /srv/mail")).action).toBe("deny");
  });

  test("action ask hands the command to the user", async () => {
    const d = await run("reboot", config([{ ...RULES[1], action: "ask" }]));
    expect(d.action).toBe("ask");
    expect(d.reason).toContain("needs the user's confirmation");
    expect(d.reason).toContain("[reboot]");
  });

  test("the configuration's default action applies to rules without one", async () => {
    const d = await run("reboot", config([RULES[1]], { defaultAction: "block" }));
    expect(d.reason).toContain("⛔ [reboot] blocked");
  });

  test("a rule naming a handler that is not configured falls back to an acknowledgement", async () => {
    const cfg = config([{ ...RULES[1], action: "damage" }]);
    const d = await run("reboot", cfg);
    expect(d.action).toBe("deny");
    expect(d.reason).toContain("Handler 'damage' is not configured");
    expect((await run("# ack:reboot the user approved the restart\nreboot", cfg)).action).toBe("allow");
  });
});

describe("heredocs", () => {
  test("a data heredoc is ignored", async () => {
    expect((await run("cat > notes.md <<'EOF'\nNever `zfs destroy` without approval.\nEOF\necho done")).action).toBe("allow");
    expect((await run("python3 - <<EOF\nprint('reboot')\nEOF")).action).toBe("allow");
  });

  test("a heredoc fed to a shell is checked", async () => {
    expect((await run("ssh root@host bash <<'EOF'\nzfs destroy rpool/x\nEOF")).action).toBe("deny");
    expect((await run("ssh root@host <<EOF\nreboot\nEOF")).action).toBe("deny");
  });

  test("a command after a heredoc is checked", async () => {
    expect((await run("cat > x <<'EOF'\nharmless\nEOF\nzfs destroy rpool/x")).action).toBe("deny");
  });

  test("<<- ends at an indented terminator", async () => {
    expect((await run("cat <<-EOF\n\treboot\n\tEOF\nls")).action).toBe("allow");
  });
});

// k12, Getty's decision: an ack counts only as a leading line of the command, `# ack:<id> <reason>`,
// as its own line before any other text. The leading block is the run of lines from the first
// character of the command that match `^[ \t]*# ack:<id> <reason>` (CRLF allowed); the first line
// that is not an ack line ends it, an empty line and a lone `# note` included (safe reading: bash
// would read both as comments too, but a missed ack only stops the command). An `# ack:` after
// the block is plain text: it stays in the checked text and acknowledges nothing. The checked text
// is the command without the leading ack lines (each with its line break), nothing else changed.
describe("ack lines in the checked text", () => {
  const R = "the user approved this, host checked";

  test.each([
    ["one leading ack line goes with its line break", `# ack:reboot ${R}\nreboot`, "reboot"],
    ["several leading ack lines, indented or not, all go", `# ack:a ${R}\n  # ack:b ${R}\n\t# ack:c ${R}\nreboot`, "reboot"],
    ["leading ack lines with CRLF go with their line breaks", `# ack:a ${R}\r\n  # ack:b ${R}\r\nls\r\nreboot`, "ls\r\nreboot"],
    ["an ack alone is a leading ack line: nothing is left", `# ack:reboot ${R}`, ""],
    ["a command is checked from its first character: its own blanks stay", `# ack:reboot ${R}\n  reboot  `, "  reboot  "],
    ["an ack after the first command line is text and stays", `ls\n# ack:reboot ${R}\nreboot`, `ls\n# ack:reboot ${R}\nreboot`],
    ["an ack on the last line is text and stays", `reboot\n# ack:reboot ${R}`, `reboot\n# ack:reboot ${R}`],
    ["an ack after a command is text and stays", `reboot # ack:reboot ${R}`, `reboot # ack:reboot ${R}`],
    ["an ack after a command with a CRLF break is text and stays", `ls\t# ack:reboot ${R}\r\nreboot`, `ls\t# ack:reboot ${R}\r\nreboot`],
    ["the block ends at the first other line: later acks stay", `# ack:a ${R}\nls\n# ack:b ${R}\nreboot\n# ack:c ${R}`, `ls\n# ack:b ${R}\nreboot\n# ack:c ${R}`],
    ["an empty line before the first ack ends the block: nothing goes", `\n# ack:reboot ${R}\nreboot`, `\n# ack:reboot ${R}\nreboot`],
    ["an empty line between ack lines ends the block: the later ack stays", `# ack:a ${R}\n\n# ack:b ${R}\nreboot`, `\n# ack:b ${R}\nreboot`],
    ["a comment before the ack ends the block: nothing goes", `# note\n# ack:reboot ${R}\nreboot`, `# note\n# ack:reboot ${R}\nreboot`],
    ["an ack line without an id is no ack line and ends the block", `# ack:a ${R}\n# ack: no id\n# ack:b ${R}\nreboot`, `# ack: no id\n# ack:b ${R}\nreboot`],
    ["an ack line without a reason is no ack line", `# ack:reboot\nreboot`, `# ack:reboot\nreboot`],
  ])("%s", (_name, command, text) => {
    expect(checkedText(command)).toBe(text);
  });

  // k12, second review: a reason of blanks is no reason, so the line is no ack line and ends the
  // block: the valid ack line behind it counts for nothing and everything stays checked text.
  test.each([
    ["a blank reason", `# ack:reboot \n# ack:zfs-destroy ${R}\nzfs destroy rpool/x`],
    ["a blank reason of tab, CRLF", `# ack:reboot\t\r\n# ack:zfs-destroy ${R}\r\nzfs destroy rpool/x`],
  ])("%s ends the block", async (_name, command) => {
    expect(parseAcks(command)).toEqual({});
    expect(checkedText(command)).toBe(command);
    const d = await run(command);
    expect(d.action).toBe("deny");
    expect(d.acked).toEqual([]);
  });

  // A lone \r ends the line for thinktwice whatever bash does: PowerShell (Codex on Windows) reads
  // it as a line break. The reason is `[^ \t\r\n][^\r\n]*`, so `# ack:x R\rnuke` is no ack line.
  test("a lone CR inside an ack line does not hide the text after it", async () => {
    const command = `# ack:zfs-destroy ${R}\rnuke`;
    expect(parseAcks(command)).toEqual({});
    expect(checkedText(command)).toContain("nuke");
    const cfg = config([...RULES, { id: "nuke", action: "block", pattern: "\\bnuke\\b", why: "Test block rule." }]);
    const d = await run(command, cfg);
    expect(d.hits.map((r) => r.id)).toContain("nuke");
    expect(d.action).toBe("deny");
    expect(d.acked).toEqual([]);
  });

  test("the acks given: leading lines only, ids split, reason trimmed", () => {
    expect(parseAcks(`# ack:a,b ${R}\r\n  # ack:c ${R}  \nreboot`)).toEqual({ a: R, b: R, c: R });
    expect(parseAcks(`# ack:a ${R}\nls # ack:b ${R}\n# ack:c ${R}`)).toEqual({ a: R });
    expect(parseAcks(`ls # ack:b ${R}`)).toEqual({});
  });

  // Whatever follows the ack lines is checked from its first character: an anchored rule sees it.
  test("an anchored rule matches the first command after the ack lines", async () => {
    const cfg = config([{ id: "first", pattern: "^git push", why: "Leaves the machine." }]);
    const d = await run(`# ack:first ${R}\ngit push origin main`, cfg);
    expect(d.action).toBe("allow");
    expect(d.acked).toEqual(["first"]);
    expect((await run("git push origin main", cfg)).action).toBe("deny");
  });

  // The trap of the old rule stays: a trailing ack is text, the next line's command is still checked.
  test("a trailing ack acknowledges nothing and does not hide the next line (commands rule)", async () => {
    const cfg = config([{ id: "push", commands: ["git push"], why: "Leaves the machine." }]);
    const d = await run(`echo done # ack:push ${R}\ngit push origin main`, cfg);
    expect(d.hits.map((r) => r.id)).toEqual(["push"]);
    expect(d.action).toBe("deny");
    expect(d.acked).toEqual([]);
  });

  test("a trailing ack acknowledges nothing and does not hide the next line (pattern rule)", async () => {
    const d = await run(`echo ok # ack:reboot ${R}\r\nreboot`);
    expect(d.hits.map((r) => r.id)).toEqual(["reboot"]);
    expect(d.action).toBe("deny");
    expect(d.acked).toEqual([]);
  });
});

describe("the leading ack lines acknowledge (k12)", () => {
  const R = "the user approved this, host checked";
  const D = "zfs destroy rpool/x";

  test.each([
    ["one leading ack line", `# ack:zfs-destroy ${R}\n${D}`],
    ["an indented ack line", `   \t# ack:zfs-destroy ${R}\n${D}`],
    ["CRLF line breaks", `# ack:zfs-destroy ${R}\r\n${D}\r\n`],
    ["an ack line before a heredoc for ssh", `# ack:zfs-destroy ${R}\nssh h <<'EOF'\n${D}\nEOF`],
    ["an ack line before a heredoc for bash", `# ack:zfs-destroy ${R}\nbash <<EOF\n${D}\nEOF`],
  ])("%s", async (_name, command) => {
    expect(parseAcks(command)).toEqual({ "zfs-destroy": R });
    expect(checkedText(command)).toContain(D);
    const d = await run(command);
    expect(d.hits.map((r) => r.id)).toEqual(["zfs-destroy"]);
    expect(d.action).toBe("allow");
    expect(d.acked).toEqual(["zfs-destroy"]);
  });

  test("two ack lines acknowledge two rules", async () => {
    const command = `# ack:zfs-destroy ${R}\n  # ack:reboot the user wants the restart now\n${D} && reboot`;
    const d = await run(command);
    expect(d.action).toBe("allow");
    expect(d.acked.sort()).toEqual(["reboot", "zfs-destroy"]);
  });

  test("an ack after the block does not count: only the leading one is acknowledged", async () => {
    const command = `# ack:reboot ${R}\n${D} && reboot\n# ack:zfs-destroy ${R}`;
    const d = await run(command);
    expect(d.action).toBe("deny");
    expect(d.acked).toEqual(["reboot"]);
    expect(d.reason).toContain("# ack:zfs-destroy ");
    expect(d.reason).not.toContain("[reboot]");
  });

  test("an ack line after a comment is text: the block ended", async () => {
    const d = await run(`# note\n# ack:zfs-destroy ${R}\n${D}`);
    expect(d.action).toBe("deny");
    expect(d.acked).toEqual([]);
  });

  test("an ack line after an empty line is text: the block ended", async () => {
    const d = await run(`\n# ack:zfs-destroy ${R}\n${D}`);
    expect(d.action).toBe("deny");
    expect(d.acked).toEqual([]);
  });

  test("an empty line between ack lines ends the block: the second ack is text", async () => {
    const d = await run(`# ack:reboot ${R}\n\n# ack:zfs-destroy ${R}\n${D} && reboot`);
    expect(d.action).toBe("deny");
    expect(d.acked).toEqual(["reboot"]);
    expect(d.reason).toContain("# ack:zfs-destroy ");
  });

  // About 500 KB. The scanner of the first fix took 37 s and more on nested `$(` followed by `$'..'`
  // (50 s for this exact input, measured); a leading-line read is linear.
  test("an input of about 500 KB is checked in well under a second", async () => {
    const nasty = "$(".repeat(60_000) + "$'a' ".repeat(76_000);
    const command = `# ack:reboot ${R}\n${nasty}\n${D} && reboot`;
    expect(command.length).toBeGreaterThan(480_000);
    const t0 = performance.now();
    const d = await run(command);
    const ms = performance.now() - t0;
    expect(d.hits.map((r) => r.id)).toEqual(["zfs-destroy", "reboot"]);
    expect(d.action).toBe("deny");
    expect(d.acked).toEqual(["reboot"]);
    expect(ms).toBeLessThan(1000);
  });
});

// Everything below carries no leading ack line, so any `# ack:` in it is text: nothing is
// acknowledged, the rules check the whole command and deny it. Checked with `bash -c` (echo in
// place of zfs): most cases run the destroy; five stop with a bash error first (`${x # ...}`,
// `x[` over lines, `$[ 1 # ... ]`, `a>#`, `cat <#`) and run nothing, and are kept for the
// same reason: the text is checked whatever bash then does.
describe("an ack that is not a leading line is no ack (k12)", () => {
  const R = "the user approved this, host checked";
  const D = "zfs destroy rpool/x";

  test.each([
    // In data: quotes, escapes, words (the first k12 cases, kept).
    ["double quotes", `echo "#ack:x ${R}"; ${D}`],
    ["double quotes naming the rule", `echo "# ack:zfs-destroy ${R}"; ${D}`],
    ["single quotes", `echo '# ack:x ${R}'; ${D}`],
    ["ANSI-C quotes", `echo $'# ack:x ${R}'; ${D}`],
    ["a backslash-escaped hash", `echo \\# ack:x ${R}; ${D}`],
    ["glued to a word", `a#ack:x ${R}; ${D}`],
    ["glued to a word, naming the rule", `a#ack:zfs-destroy ${R}; ${D}`],
    ["glued to a command substitution", `echo $(echo x)#ack:x ${R}; ${D}`],
    ["a quote that spans lines", `echo "a\n# ack:x ${R}\nb"; ${D}`],
    ["a single quote that spans lines", `echo 'a\n# ack:x ${R}\nb'; ${D}`],
    ["a heredoc body", `cat <<EOF\n# ack:zfs-destroy ${R}\nEOF\n${D}`],
    // Constructs where bash does not read a comment (the second k12 block, kept).
    ["inside ${x#...}", `x=v; echo \${x#ack:x ${R}}; ${D}`],
    ["inside ${x # ...}", `x=v; echo \${x # ack:x ${R}}; ${D}`],
    ["a code heredoc body (ssh h bash <<'EOF'), commands after EOF still checked", `ssh h bash <<'EOF'\n# ack:zfs-destroy ${R}\necho inner\nEOF\n${D}`],
    ["a lone hash, ack: on the next line", `echo a #\nack:x ${R}; ${D}`],
    ["a lone hash, ack: on the next line, naming the rule", `echo a #\nack:zfs-destroy ${R}; ${D}`],
    ["inside an array subscript x[...] over lines", `x[\n# ack:x ${R}\n]=1; ${D}`],
    ["inside (( ... ))", `(( 1 # ack:x ${R} )); ${D}`],
    ["inside $[ ... ]", `echo $[ 1 # ack:x ${R} ]; ${D}`],
    ["inside [[ a =~ (...) ]]", `[[ a =~ (# ack:x ${R}) ]]; ${D}`],
    ["after a line continuation and a comment with a quote", `echo a \\\n# it's\necho '\n# ack:x ${R}\n'; ${D}`],
    ["glued to a closing parenthesis", `(echo a)# ack:zfs-destroy ${R}\n${D}`],
    // Real comments to bash, but not leading lines: they counted under the scanner and no longer do.
    ["trailing on the command line", `${D} # ack:zfs-destroy ${R}`],
    ["trailing after a tab", `${D}\t# ack:zfs-destroy ${R}`],
    ["after a semicolon", `echo a;# ack:zfs-destroy ${R}\n${D}`],
    ["after &&", `echo a && # ack:zfs-destroy ${R}\n${D}`],
    ["after a pipe", `echo a |# ack:zfs-destroy ${R}\n${D}`],
    ["after an ampersand", `echo a &# ack:zfs-destroy ${R}\n${D}`],
    ["after an open parenthesis", `(# ack:zfs-destroy ${R}\n${D})`],
    ["after a closed quote", `echo "a" # ack:zfs-destroy ${R}\n${D}`],
    ["after a heredoc", `cat <<EOF\nx\nEOF\n# ack:zfs-destroy ${R}\n${D}`],
    ["after a first command line", `echo a\n# ack:zfs-destroy ${R}\n${D}`],
    ["a hash directly after >", `echo a># ack:zfs-destroy ${R}\n${D}`],
    ["a hash directly after <", `cat <# ack:zfs-destroy ${R}\n${D}`],
    ["after an empty line", `\n# ack:zfs-destroy ${R}\n${D}`],
    ["after a comment", `# note\n# ack:zfs-destroy ${R}\n${D}`],
    ["a quoted ack, then a real one after the command", `echo "# ack:a ${R}" # ack:zfs-destroy ${R}\n${D}`],
  ])("%s: the destroy rule still fires and no ack is read", async (_name, command) => {
    expect(parseAcks(command)).toEqual({});
    expect(checkedText(command)).toBe(stripHeredocs(command)); // nothing is removed but data heredoc bodies
    expect(checkedText(command)).toContain(D);
    const d = await run(command);
    expect(d.hits.map((r) => r.id)).toEqual(["zfs-destroy"]);
    expect(d.action).toBe("deny");
    expect(d.acked).toEqual([]);
  });

  // The eight bypasses of the review: in each, bash runs the destroy while the scanner read the
  // `# ack:` as a comment and hid the rest. \⏎ in the notes is a backslash and a line break.
  const NL = "\n";
  const BS = "\\";
  test.each([
    ["a continuation inside ${: echo $\\⏎{x:- # ack ...}", `echo $${BS}${NL}{x:- # ack:x why}; ${D}`, "zfs-destroy"],
    ["the same ending in rm -rf /", `echo $${BS}${NL}{x:- # ack:x why}; rm -rf /`, "rm-rf-root"],
    ["an array subscript a[[]", `a[[] # ack:x why ]; ${D}`, "zfs-destroy"],
    ["[[ x =~ ( ]] # ack ... ) ]]", `[[ x =~ ( ]] # ack:x why ) ]]; ${D}`, "zfs-destroy"],
    ["[\\⏎[ x =~ (# ack ... ) ]]", `[${BS}${NL}[ x =~ (# ack:x why ) ]]; ${D}`, "zfs-destroy"],
    ["case split by a continuation inside $( ) in quotes", `echo "$(ca${BS}${NL}se x in x) " # ack:x why" ;; esac; ${D})"`, "zfs-destroy"],
    ["$\\⏎( split by a continuation, quote opened inside", `echo "$${BS}${NL}(echo " # ack:x why"; ${D})"`, "zfs-destroy"],
    ["<\\⏎<'EOF' is a heredoc to bash", `cat <${BS}${NL}<'EOF'${NL}echo '${NL}EOF${NL}' # ack:x why'; ${D}`, "zfs-destroy"],
    ["${x:-{} closes at the first }", `echo \${x:-{}; # it's${NL}'} # ack:x why'; ${D}`, "zfs-destroy"],
    ["$\\⏎'\\' reads as $'...'", `echo $${BS}${NL}'${BS}' # ack:x why'; ${D}`, "zfs-destroy"],
    ["a backslash-newline in an unquoted heredoc body", `bash <<EOF${NL}echo 'a${BS}${NL}EOF${NL}# ack:x why'; ${D}${NL}EOF`, "zfs-destroy"],
  ])("bypass: %s", async (_name, command, id) => {
    expect(parseAcks(command)).toEqual({});
    expect(checkedText(command)).toContain(id === "rm-rf-root" ? "rm -rf /" : D);
    const d = await run(command);
    expect(d.hits.map((r) => r.id)).toContain(id);
    expect(d.action).toBe("deny");
    expect(d.acked).toEqual([]);
  });

  // The same bypass commands with a leading ack for the destroy rule: the leading line counts,
  // the commands behind it stay checked (the destroy is acknowledged, the rm -rf / is a block rule).
  test("a leading ack does not hide what follows: rm -rf / stays blocked", async () => {
    const command = `# ack:zfs-destroy ${R}\necho $${BS}${NL}{x:- # ack:x why}; rm -rf /`;
    const d = await run(command);
    expect(d.action).toBe("deny");
    expect(d.reason).toContain("[rm-rf-root] blocked");
  });

  test("a quoted ack after a leading one stays in the checked text", () => {
    const command = `# ack:reboot ${R}\necho "# ack:b ${R}" # ack:c ${R}`;
    expect(parseAcks(command)).toEqual({ reboot: R });
    expect(checkedText(command)).toBe(`echo "# ack:b ${R}" # ack:c ${R}`);
  });
});

describe("commands", () => {
  const push = new RegExp(commandRegex("git push"));
  const del = new RegExp(commandRegex("kubectl delete"));

  test.each(["git push", "git push origin main", "ssh host 'git push'", "/usr/bin/git  push", "git -C ../lib push", "git --no-pager push -f"])(
    "matches %s",
    (cmd) => expect(push.test(cmd)).toBe(true),
  );

  test.each(["git pushd", "git status", "legit push", "git commit -m x", "my-git push", "git push-all"])(
    "leaves %s alone",
    (cmd) => expect(push.test(cmd)).toBe(false),
  );

  test("options with a value between the words are skipped", () => {
    expect(del.test("kubectl -n prod delete pod web-0")).toBe(true);
    expect(del.test("kubectl --context=prod delete ns x")).toBe(true);
    expect(del.test("kubectl get pods -n delete-me")).toBe(false);
  });

  test("a rule takes commands and a pattern together", async () => {
    const cfg = config([{ id: "publish", commands: ["git push", "npm publish"], pattern: "\\bdocker\\s+push\\b", why: "Leaves the machine." }]);
    for (const cmd of ["git push", "npm publish", "docker push x"]) expect((await run(cmd, cfg)).action).toBe("deny");
    expect((await run("git status", cfg)).action).toBe("allow");
  });
});

describe("rule files", () => {
  test("a leading (?i) or (?m) sets flags", () => {
    expect(toRegExp("(?i)drop\\s+table").test("DROP TABLE x")).toBe(true);
    expect(toRegExp("(?m)^reboot$").test("ls\nreboot\nls")).toBe(true);
    expect(() => toRegExp("(?x)a")).toThrow("not supported");
  });

  test.each([
    [{ pattern: "x", why: "y" }, "'id'"],
    [{ id: "a b", pattern: "x", why: "y" }, "'id'"],
    [{ id: "a", pattern: "x" }, "'why'"],
    [{ id: "a", why: "y" }, "'commands' or 'pattern'"],
    [{ id: "a", why: "y", pattern: "(" }, "bad regex"],
    [{ id: "a", why: "y", pattern: "x", level: "maybe" }, "level"],
    [{ id: "a", why: "y", pattern: "x", action: "not ok" }, "action"],
  ])("rejects %j", (raw, message) => {
    expect(() => compileRule(raw, "test")).toThrow(message);
  });

  test("selftest checks the examples of each rule", () => {
    expect(selftest(rules([{ ...RULES[0], examples: { hit: ["zpool destroy tank"], miss: ["zpool status"] } }]))).toEqual([]);
    expect(selftest(rules([{ ...RULES[0], examples: { hit: ["zpool status"], miss: ["zfs destroy x"] } }]))).toHaveLength(2);
  });
});

describe("handlers", () => {
  test("the rules of one handler go to it in one call, with the text the rules saw", async () => {
    const calls: { name: string; rules: string[]; command: string; text: string; acks: Record<string, string> }[] = [];
    const record: Assess = async (name, _h, hit, command, text, acks) => {
      calls.push({ name, rules: hit.map((r) => r.id), command, text, acks });
      return { decision: "deny", reason: "No." };
    };
    const handlers = { damage: compileHandler("damage", { type: "http", url: "https://judge.example/a" }) };
    const cfg = config([{ ...RULES[0], action: "damage" }, { ...RULES[1], action: "damage" }], { handlers });
    const command = "# ack:reboot the user wants the restart now\nzfs destroy rpool/t && reboot";
    const d = await evaluate(command, cfg, context(), record);
    expect(calls).toEqual([
      { name: "damage", rules: ["zfs-destroy", "reboot"], command, text: "zfs destroy rpool/t && reboot", acks: { reboot: "the user wants the restart now" } },
    ]);
    expect(d.reason).toContain("⛔ [zfs-destroy] refused by damage");
    expect(d.reason).toContain("⛔ [reboot] refused by damage");
    expect(d.reason.match(/Assessment \(damage\): No\./g)).toHaveLength(1);
  });
});

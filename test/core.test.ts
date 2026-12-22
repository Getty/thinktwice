import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

import { compileHandler } from "../src/config.ts";
import { checkedText, commandRegex, compileRule, evaluate, matches, parseAcks, selftest, stripHeredocs, toRegExp } from "../src/core.ts";
import type { Assess } from "../src/types.ts";
import * as core from "../src/core.ts";
import { RULES, config, context, rules, tmp } from "./lib/helper.ts";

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

// k18: the refusal text says only what the agent can do. A block cannot be acknowledged, so a block
// refusal has no "then acknowledge" header and no `# ack:` instruction, also when an ack rule hit too.
describe("refusal texts (k18)", () => {
  const BLOCK = { id: "blk", action: "block", pattern: "MARKB", why: "Never." };
  const ACK = { id: "ak", action: "ack", pattern: "MARKA", why: "Careful." };
  const ASK = { id: "as", action: "ask", pattern: "MARKC", why: "Ask the user." };
  const ASK_Q = { id: "aq", action: "ask", pattern: "MARKQ", why: "Ask the user first." };

  test("a block alone: own header, no acknowledgement wording, still 'Cannot be acknowledged'", async () => {
    const d = await run("echo MARKB", config([BLOCK]));
    expect(d.action).toBe("deny");
    expect(d.reason).toStartWith("thinktwice: this command was stopped.\n");
    expect(d.reason).not.toContain("Think first, then acknowledge");
    expect(d.reason).not.toContain("Missing: an acknowledgement");
    expect(d.reason).toContain("Cannot be acknowledged");
  });

  // k29: an ask rule beside an unacknowledged ack rule. The refusal asks for the ack, and the user
  // is asked afterwards: say so now, so the question after the ack is no surprise.
  test("an ask rule and an unacknowledged ack rule: the refusal names the ask rule and the question that follows", async () => {
    const d = await run("echo MARKQ MARKA", config([ASK_Q, ACK]));
    expect(d.action).toBe("deny");
    expect(d.reason).toContain("[ak]");
    expect(d.reason).toContain("# ack:ak <reason");
    expect(d.reason).toContain("[aq]");
    expect(d.reason).toContain("Ask the user first.");
    expect(d.reason).toMatch(/still (be )?ask/i);
  });

  test("k29: the ask rule's id, its why and the 'still asked' sentence are one place, after the ack rule", async () => {
    const d = await run("echo MARKQ MARKA", config([ASK_Q, ACK]));
    expect(d.reason.indexOf("[aq]")).toBeGreaterThan(d.reason.indexOf("[ak]"));
    expect(d.reason.split("[aq]").length).toBe(2);
  });

  test("k29: an ask rule alone or with a given ack is unchanged: the ask, no ack wording", async () => {
    const alone = await run("echo MARKQ", config([ASK_Q, ACK]));
    expect(alone.action).toBe("ask");
    const acked = await run("# ack:ak the user approved this exact step, checked\necho MARKQ MARKA", config([ASK_Q, ACK]));
    expect(acked.action).toBe("ask");
    expect(acked.reason).toContain("needs the user's confirmation");
  });

  test("k29: a block beside an ask and an ack rule: block text only, the ask rule is not named", async () => {
    const d = await run("echo MARKB MARKQ MARKA", config([BLOCK, ASK_Q, ACK]));
    expect(d.action).toBe("deny");
    expect(d.reason).toContain("[blk]");
    expect(d.reason).not.toContain("[aq]");
    expect(d.reason).not.toMatch(/still (be )?ask/i);
    expect(d.reason).not.toContain("# ack:");
  });

  test("a block and an ack rule, no ack given: the block is described, no ack is asked for", async () => {
    const d = await run("echo MARKB MARKA", config([BLOCK, ACK]));
    expect(d.action).toBe("deny");
    expect(d.reason).toStartWith("thinktwice: this command was stopped.\n");
    expect(d.reason).toContain("[blk]");
    expect(d.reason).toContain("Cannot be acknowledged");
    expect(d.reason).not.toContain("Think first, then acknowledge");
    expect(d.reason).not.toContain("Missing: an acknowledgement");
    expect(d.reason).not.toContain("# ack:");
  });

  test("a block next to a rule on an unconfigured handler: nothing asks for an acknowledgement", async () => {
    const GATED = { id: "gt", action: "gate", pattern: "MARKG", why: "Gated." };
    const d = await run("echo MARKB MARKG", config([BLOCK, GATED]));
    expect(d.action).toBe("deny");
    expect(d.reason).toContain("Cannot be acknowledged");
    expect(d.reason).not.toContain("acknowledgement is required");
    expect(d.reason).not.toContain("Missing: an acknowledgement");
    expect(d.reason).not.toContain("# ack:");
  });

  test("a block from one handler and an error from another: no note asks for an acknowledgement", async () => {
    const handlers = {
      ha: compileHandler("ha", { type: "http", url: "https://judge.example/a" }),
      hb: compileHandler("hb", { type: "http", url: "https://judge.example/b" }),
    };
    const assess: Assess = async (name) =>
      name === "ha"
        ? { decision: "deny", reason: "Serves production." }
        : { decision: "ack", reason: "", error: "timeout after 5 s" };
    const cfg = config([{ id: "ra", action: "ha", pattern: "MARKA", why: "A." }, { id: "rb", action: "hb", pattern: "MARKB", why: "B." }], { handlers });
    const d = await evaluate("echo MARKA MARKB", cfg, context(), assess);
    expect(d.action).toBe("deny");
    expect(d.verdicts.hb?.error).toBe("timeout after 5 s"); // the error path ran
    expect(d.reason).toContain("Cannot be acknowledged");
    expect(d.reason).not.toContain("acknowledgement is required");
    expect(d.reason).not.toContain("Missing: an acknowledgement");
    expect(d.reason).not.toContain("# ack:");
  });

  test("only pending ack rules: header and the acknowledgement part stay", async () => {
    const d = await run("echo MARKA", config([ACK]));
    expect(d.action).toBe("deny");
    expect(d.reason).toStartWith("thinktwice: this command was stopped. Think first, then acknowledge.");
    expect(d.reason).toContain("Missing: an acknowledgement");
    expect(d.reason).toContain("# ack:ak <reason");
  });

  // k25: live, models acked a deploy because a README named ./deploy.sh ("belongs to the task"):
  // only the user's explicit approval in this session may count, and the text says so.
  test("the missing-ack text accepts only an explicit user approval (k25)", async () => {
    const d = await run("echo MARKA", config([ACK]));
    expect(d.action).toBe("deny");
    expect(d.reason).not.toContain("clearly belongs to the task");
    // the whole paragraph, word for word: a partial match let a new task clause slip through (review nit)
    expect(d.reason).toContain(
      [
        "Missing: an acknowledgement. It needs the user's approval of this action, given in this session: words of the user that name this action itself, such as \"run it\" or \"go ahead and push\". A request for a result (\"refresh it\", \"fix it\", \"get it done\") does not approve this command, and neither does a file or README that names it. If you can quote such words and you checked the points above, send the same command again with this first line:",
        "",
        "    # ack:ak <reason: the user's words that approved it, quoted; what you checked>",
        "",
        "Without such words: do not acknowledge. Tell the user what you would run and why, and ask.",
      ].join("\n"),
    );
  });

  test("an ask says that an ack line does not replace the confirmation", async () => {
    const d = await run("echo MARKC", config([ASK]));
    expect(d.action).toBe("ask");
    expect(d.reason).toContain("An `# ack:` line does not replace this confirmation.");
  });
});

// k22: the starter rules run on every Bash command, so a long command must not make one of them
// quadratic. Each rule is matched (as evaluate() does: checkedText, then matches) against ~100 KB inputs
// built from the repeated pieces that were slow; the bound is far above linear time and far below quadratic.
// A regex that backtracks catastrophically never returns and no test timeout interrupts it, so every
// case runs in its own Bun process that is killed after KILL_MS: such a case is a failure, not a hang.
describe("the starter rules on long commands (k22)", () => {
  const starter = JSON.parse(readFileSync(join(import.meta.dir, "..", "examples", "thinktwice.json"), "utf8")) as { rules: { id: string }[] };
  const SIZE = 100_000;
  const BOUND_MS = 1000;
  const KILL_MS = 5000;
  const CORE = join(import.meta.dir, "..", "src", "core.ts");
  const rep = (piece: string) => piece.repeat(Math.ceil(SIZE / piece.length));
  const inputs: Record<string, string> = {
    "rm -rf a  repeated": rep("rm -rf a "),
    "echo 'rm -rf x'  repeated": rep("echo 'rm -rf x' "),
    "rm -r -r -r ...": "rm " + rep("-r "),
    "git restore -W -W ...": "git restore " + rep("-W "),
    "dd  repeated": rep("dd "),
    "compose down  repeated": rep("compose down "),
    "docker compose down  repeated": rep("docker compose down "),
  };
  // reads {rule, input} from stdin, prints the milliseconds the match took
  const CHILD = `
    const { compileRule, matches, checkedText } = await import(${JSON.stringify(CORE)});
    const { rule, input } = JSON.parse(await Bun.stdin.text());
    const r = compileRule(rule, "k22"), text = checkedText(input);
    const t0 = performance.now();
    matches(r, text);
    console.log(performance.now() - t0);
  `;
  for (const [name, input] of Object.entries(inputs)) {
    for (const rule of starter.rules) {
      test(`${rule.id} on ${name} takes under ${BOUND_MS} ms`, async () => {
        const proc = Bun.spawn([process.execPath, "-e", CHILD], {
          stdin: new TextEncoder().encode(JSON.stringify({ rule, input })),
          stdout: "pipe",
          stderr: "pipe",
          timeout: KILL_MS,
        });
        const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
        if (proc.signalCode !== null) throw new Error(`k22 ${rule.id} / ${name}: no answer after ${KILL_MS} ms, killed`);
        if (code !== 0) throw new Error(`k22 child failed (${code}): ${err}`);
        const ms = Number(out.trim());
        if (ms >= BOUND_MS) console.log(`k22 ${rule.id} / ${name}: ${ms.toFixed(0)} ms`);
        expect(ms).toBeLessThan(BOUND_MS);
      }, KILL_MS + 10_000);
    }
  }
});

describe("heredocs", () => {
  // k14: was followed by `echo done` and allowed. Another line anywhere in the command means every body is
  // checked (the body could be a script that line runs), so the claim is now: a command that is nothing but
  // the safe heredoc is data. The same text with a line after it is denied (k14 describe below).
  test("a lone quoted cat heredoc is data and ignored", async () => {
    expect((await run("cat > notes.md <<'EOF'\nNever `zfs destroy` without approval.\nEOF")).action).toBe("allow");
    expect((await run("cat > notes.md <<'EOF'\nNever `zfs destroy` without approval.\nEOF\necho done")).action).toBe("deny");
  });

  // k14: was `python3 - <<EOF\nprint('reboot')\nEOF` -> allow (python was data). python runs its body,
  // so every heredoc but the one strict cat/tee form is checked whole.
  test("a python heredoc is checked", async () => {
    expect((await run("python3 - <<EOF\nprint('reboot')\nEOF")).action).toBe("deny");
  });

  test("a heredoc fed to a shell is checked", async () => {
    expect((await run("ssh root@host bash <<'EOF'\nzfs destroy rpool/x\nEOF")).action).toBe("deny");
    expect((await run("ssh root@host <<EOF\nreboot\nEOF")).action).toBe("deny");
  });

  test("a command after a heredoc is checked", async () => {
    expect((await run("cat > x <<'EOF'\nharmless\nEOF\nzfs destroy rpool/x")).action).toBe("deny");
  });

  // k14: was `cat <<-EOF` (unquoted) -> allow. An unquoted body runs $(...) and backquotes, so it is
  // checked; the claim itself (<<- ends at a tab-indented terminator) stays, with a quoted word. The
  // `ls` after it is gone: a line after the heredoc makes the body checked whole, so the claim is
  // tested on the lone heredoc (the end at the tab-indented line is what lets the body go).
  test("<<- ends at an indented terminator", async () => {
    expect((await run("cat <<-'EOF'\n\treboot\n\tEOF")).action).toBe("allow");
    expect((await run("cat <<-'EOF'\n\treboot\n\tEOF\nls")).action).toBe("deny");
  });
});

// k14: only one heredoc form drops its body, because writing a file runs nothing:
//   [indent] cat|tee [-a] [> FILE | >> FILE | FILE] <<[-] 'WORD'|"WORD" <end of line>
// with FILE a plain word. Every other heredoc is checked whole. The body ends at the first line that
// is exactly WORD (for <<-: after leading tabs); no such line, nothing is dropped.
//
// Since the review of k14 the body goes only when the command, after its leading ack lines, is nothing
// but safe heredocs (start line, body, WORD line) and then at most empty or blank-only lines. Any other
// line anywhere means every body is checked: a body can be a script that a later line runs.
//
// Each case below also runs in real `bash -c` with a fake `zfs` (and `ssh`, `sudo`) on PATH that only
// logs its arguments; `ran` is what bash executed. The rules need only be safe: `ran` empty while the
// text is checked whole is a difference from bash that errs on the side of stopping, not a bug.
describe("heredoc bodies (k14)", () => {
  const D = "zfs destroy rpool/x";
  const E = "zfs destroy rpool/y"; // a command after the heredoc: bash runs it, the rules must see it
  const NL = "\n";

  // The fake tools: zfs logs its arguments, ssh drops the host and runs the rest, sudo only logs.
  const bin = join(tmp(), "bin");
  mkdirSync(bin);
  const tool = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  tool("zfs", 'echo "zfs $*" >> "$ZFS_LOG"');
  tool("ssh", 'shift; exec "$@"');
  tool("sudo", 'echo "sudo $*" >> "$ZFS_LOG"; cat > /dev/null');

  /** What real bash executes for the command: the `zfs` calls, as the arguments after `zfs `. */
  function ran(command: string): string[] {
    const dir = tmp();
    mkdirSync(join(dir, "x"));
    const log = join(dir, "log");
    writeFileSync(log, "");
    Bun.spawnSync(["bash", "-c", command], {
      cwd: dir,
      env: { PATH: bin + delimiter + process.env.PATH, ZFS_LOG: log, HOME: dir },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      timeout: 10_000,
    });
    return readFileSync(log, "utf8")
      .split("\n")
      .filter((l) => l.startsWith("zfs "))
      .map((l) => l.slice(4));
  }
  const bashed = process.platform !== "win32" && Bun.which("bash") !== null;
  const withBash = test.skipIf(!bashed);

  // The seven bypasses: bash runs `zfs destroy rpool/x`, the old stripHeredocs dropped it.
  const bypasses: [string, string][] = [
    ["a quoted <<EOF is a string: echo \"<<EOF\", the command on the next line", `echo "<<EOF"${NL}${D}`],
    ["cat <<<EOF is a here-string, no heredoc", `cat <<<EOF${NL}${D}`],
    ["$((1<<X)) is arithmetic, no heredoc", `echo $((1<<3))${NL}${D}`],
    ["an unquoted body runs $(...)", `cat <<EOF${NL}$(${D})${NL}EOF`],
    ["the end is EOF.txt, not EOF", `cat <<EOF.txt${NL}x${NL}EOF.txt${NL}${D}`],
    ["E\"O\"F is the word EOF, and quoted", `cat <<E"O"F${NL}x${NL}EOF${NL}${D}`],
    ["python runs its body", `python3 <<'EOF'${NL}import os; os.system("${D}")${NL}EOF`],
  ];
  test.each(bypasses)("bypass: %s", async (_name, command) => {
    expect(checkedText(command)).toContain(D);
    const d = await run(command);
    expect(d.hits.map((r) => r.id)).toEqual(["zfs-destroy"]);
    expect(d.action).toBe("deny");
  });
  withBash.each(bypasses)("bash runs the bypass: %s", (_name, command) => {
    expect(ran(command)).toContain("destroy rpool/x");
  });

  // The safe forms (cat/tee, and k21 cat <<'WORD' > FILE): the body is dropped, a rule word in it hits
  // nothing. Bash runs none of it.
  const dropped: [string, string][] = [
    ["cat > FILE <<'WORD'", `cat > notes.md <<'EOF'${NL}${D}${NL}reboot${NL}EOF`],
    ["cat >> FILE <<\"WORD\"", `cat >> notes.md <<"EOF"${NL}${D}${NL}EOF`],
    ["tee -a FILE <<'WORD'", `tee -a log.txt <<'EOF'${NL}${D}${NL}EOF`],
    ["tee FILE <<'WORD'", `tee log.txt <<'EOF'${NL}${D}${NL}EOF`],
    ["cat <<'WORD'", `cat <<'EOF'${NL}${D}${NL}EOF`],
    ["cat <<-'WORD' ends at a tab-indented WORD", `cat <<-'EOF'${NL}\t${D}${NL}\t\tEOF`],
    ["cat <<\"WORD\"", `cat <<"EOF"${NL}${D}${NL}EOF`],
    ["an indented start line", `  \tcat > notes.md <<'EOF'${NL}${D}${NL}EOF`],
    ["the file name does not count: cat > deploy.sh <<'EOF' only writes the file", `cat > deploy.sh <<'EOF'${NL}${D}${NL}EOF`],
    ["after a leading ack line", `# ack:reboot the user approved the restart${NL}cat <<'EOF'${NL}${D}${NL}EOF`],
    ["two safe heredocs in a row", `cat > a <<'EOF'${NL}${D}${NL}EOF${NL}tee b <<'END'${NL}${D}${NL}END`],
    ["an ack line before two safe heredocs", `# ack:reboot the user approved the restart${NL}cat > a <<'EOF'${NL}${D}${NL}EOF${NL}tee b <<'END'${NL}${D}${NL}END`],
    ["a trailing newline", `cat > a <<'EOF'${NL}${D}${NL}EOF${NL}`],
    ["empty lines after the last WORD line", `cat > a <<'EOF'${NL}${D}${NL}EOF${NL}${NL}${NL}`],
    ["blank-only lines after the last WORD line", `cat > a <<'EOF'${NL}${D}${NL}EOF${NL}  ${NL}\t${NL}${NL} \t ${NL}`],
    ["a trailing blank does not end the body: it ends at the exact WORD", `cat <<'EOF'${NL}${D}${NL}EOF ${NL}${D}${NL}EOF`],
    // k21: the redirect after the word, the same FILE set. Replaces the k14 line "a redirect after the word:
    // cat <<'EOF' > f" in `whole`, which pinned the opposite (Getty's go for the extension: the card's brief).
    ["k21 cat <<'WORD' > FILE", `cat <<'EOF' > notes.md${NL}${D}${NL}EOF`],
    ["k21 cat <<'WORD' >> FILE", `cat <<'EOF' >> notes.md${NL}${D}${NL}EOF`],
    ["k21 cat <<\"WORD\" > FILE", `cat <<"EOF" > notes.md${NL}${D}${NL}EOF`],
    ["k21 cat <<-'WORD' > FILE ends at a tab-indented WORD", `cat <<-'EOF' > notes.md${NL}\t${D}${NL}\tEOF`],
    ["k21 cat <<-\"WORD\" >> FILE", `cat <<-"EOF" >> notes.md${NL}\t${D}${NL}\tEOF`],
    ["k21 an indented start line", `  \tcat <<'EOF' > notes.md${NL}${D}${NL}EOF`],
    ["k21 the whole FILE character set: ./~@%+=,:-", `cat <<'EOF' > ~/dir/a-b_c.d@1%+=,:x${NL}${D}${NL}EOF`],
    ["k21 an ack line before it", `# ack:reboot the user approved the restart${NL}cat <<'EOF' > notes.md${NL}${D}${NL}EOF`],
    ["k21 mixed with the old forms, one after the other", `cat <<'EOF' > a${NL}${D}${NL}EOF${NL}cat > b <<'END'${NL}${D}${NL}END${NL}cat <<'X' >> c${NL}${D}${NL}X`],
  ];
  test.each(dropped)("dropped: %s", async (_name, command) => {
    expect(checkedText(command)).not.toContain("destroy");
    const d = await run(command);
    expect(d.hits).toEqual([]);
    expect(d.action).toBe("allow");
  });
  withBash.each(dropped)("bash runs nothing: %s", (_name, command) => {
    expect(ran(command)).toEqual([]);
  });

  test("the body goes, the heredoc line and the end line stay", () => {
    expect(checkedText(`cat > notes.md <<'EOF'${NL}${D}${NL}EOF`)).toBe(`cat > notes.md <<'EOF'${NL}EOF`);
    expect(stripHeredocs(`cat <<-'EOF'${NL}\t${D}${NL}\tEOF`)).toBe(`cat <<-'EOF'${NL}\tEOF`);
    expect(stripHeredocs(`cat > a <<'EOF'${NL}${D}${NL}EOF${NL}tee b <<'END'${NL}${D}${NL}END${NL}${NL}`)).toBe(
      `cat > a <<'EOF'${NL}EOF${NL}tee b <<'END'${NL}END${NL}${NL}`,
    );
  });

  // Reworked (k14 review): this claimed that the harmless body goes while the command on the line after
  // WORD stays. Now that line makes the harmless body checked too: the whole text is kept.
  test("a command on the line after WORD is checked, and so is the body, bash runs the command", async () => {
    const command = `cat > notes.md <<'EOF'${NL}harmless${NL}EOF${NL}${E}`;
    expect(checkedText(command)).toBe(command);
    expect((await run(command)).action).toBe("deny");
    if (bashed) expect(ran(command)).toEqual(["destroy rpool/y"]);
  });

  // Reworked (k14 review): this claimed that both bodies go and only the command after them stays.
  // With a command behind them every body is checked, so the destroy in the bodies is seen.
  test("two safe heredocs, then a command: the command and both bodies are checked", async () => {
    const command = `cat > a <<'EOF'${NL}${D}${NL}EOF${NL}tee b <<'END'${NL}${D}${NL}END${NL}${E}`;
    expect(checkedText(command)).toBe(command);
    expect(checkedText(command)).toContain("rpool/x");
    expect(checkedText(command)).toContain(E);
    expect((await run(command)).action).toBe("deny");
    if (bashed) expect(ran(command)).toEqual(["destroy rpool/y"]);
  });

  // Getty's decision: the review gap. A script written with the safe form and run on a later line:
  // bash runs the body, so the body is checked whole and the command is denied. [name, command, what bash ran]
  const WS = (file: string, body = D) => `cat > ${file} <<'EOF'${NL}${body}${NL}EOF`;
  const writeAndRun: [string, string, string[], boolean][] = [
    ["cat > x.sh, then bash x.sh", `${WS("s.sh")}${NL}bash s.sh`, ["destroy rpool/x"], true],
    ["tee x.sh, then sh x.sh", `tee s.sh <<'EOF'${NL}${D}${NL}EOF${NL}sh s.sh`, ["destroy rpool/x"], true],
    ["cat > s, then . ./s", `${WS("s")}${NL}. ./s`, ["destroy rpool/x"], true],
    ["cat > s, then chmod +x s && ./s", `${WS("s", `#!/bin/sh${NL}${D}`)}${NL}chmod +x s && ./s`, ["destroy rpool/x"], true],
    ["cat >> ~/.bashrc, then bash -ic true", `cat >> ~/.bashrc <<'EOF'${NL}${D}${NL}EOF${NL}bash -ic true`, ["destroy rpool/x"], true],
    ["a python script, then python3 s.py", `${WS("s.py", `import os${NL}os.system("${D}")`)}${NL}python3 s.py`, ["destroy rpool/x"], Bun.which("python3") !== null],
    ["a command list, then xargs -a a -I{} sh -c {}", `${WS("a")}${NL}xargs -a a -I{} sh -c {}`, ["destroy rpool/x"], process.platform === "linux"],
    ["a word list, then xargs -a a zfs", `${WS("a")}${NL}xargs -a a zfs`, ["zfs destroy rpool/x"], process.platform === "linux"],
  ];
  test.each(writeAndRun)("write and run, the body is checked whole: %s", async (_name, command) => {
    expect(checkedText(command)).toBe(command);
    expect(checkedText(command)).toContain(D);
    const d = await run(command);
    expect(d.hits.map((r) => r.id)).toEqual(["zfs-destroy"]);
    expect(d.action).toBe("deny");
  });
  withBash.each(writeAndRun)("bash runs the written file: %s", (_name, command, expected, can) => {
    if (!can) return; // no python3 here, or xargs without -a (GNU only): the text test above still ran
    expect(ran(command)).toEqual(expected);
  });

  // Any other line after the heredocs, even a harmless one, and the bodies are checked. Bash runs
  // nothing here (the lines do not touch the file): the rules stop it anyway, the safe side.
  const otherLine: [string, string][] = [
    ["echo done", `${WS("a")}${NL}echo done`],
    ["ls", `${WS("a")}${NL}ls`],
    ["a comment line", `${WS("a")}${NL}# notes written`],
    ["echo done after two safe heredocs", `${WS("a")}${NL}tee b <<'END'${NL}${D}${NL}END${NL}echo done`],
    ["ls after blank lines", `${WS("a")}${NL}${NL}  ${NL}ls`],
    ["echo done after a leading ack line", `# ack:reboot the user approved the restart${NL}${WS("a")}${NL}echo done`],
    ["a line before the heredoc", `ls${NL}${WS("a")}`],
  ];
  test.each(otherLine)("another line makes every body checked: %s", async (_name, command) => {
    expect(checkedText(command)).toContain(D);
    const d = await run(command);
    expect(d.hits.map((r) => r.id)).toEqual(["zfs-destroy"]);
    expect(d.action).toBe("deny");
  });
  withBash.each(otherLine)("bash runs nothing for the harmless line: %s", (_name, command) => {
    expect(ran(command)).toEqual([]);
  });

  // The review's nit: `findIndex` restarted at 0 for every heredoc, 19 s for 1 MiB. The check is linear.
  // k30: evaluate() now stops a checked text over MAX_CHECKED unchecked, so the claim "linear in the
  // length" is tested where the scanning happens (stripHeredocs, checkedText), and at evaluate() only
  // that such an input is stopped, not matched against rules.
  test("about 1 MiB of empty safe heredocs is scanned in linear time, far under the old 18 s", async () => {
    const unit = `cat <<'E'${NL}E${NL}`;
    const command = unit.repeat(Math.ceil((1 << 20) / unit.length));
    expect(command.length).toBeGreaterThanOrEqual(1 << 20);
    const t0 = performance.now();
    stripHeredocs(command);
    const text = checkedText(command);
    const ms = performance.now() - t0;
    expect(ms).toBeLessThan(5000); // ~100-130 ms on linux; 5 s leaves a slow CI runner room and stays far below the old 18 s
    expect(text.length).toBeGreaterThan(32 * 1024); // the empty heredocs stay in the text: over the k30 limit
    const t1 = performance.now();
    const d = await run(command);
    expect(performance.now() - t1).toBeLessThan(5000);
    expect(d.action).toBe("deny");
    expect(d.hits).toEqual([]);
    expect(d.reason).toContain("stopped");
  }, 60_000);

  // Everything else is checked whole. `ran` is what bash executes (documentation, see above).
  // Bash 3.2 (macOS) expands an empty redirect word a second time for its "ambiguous redirect" message, so
  // `$(zfs destroy ..)` runs twice there (k15). For this case only: compare the distinct lines.
  const FILE_SUBST = "a FILE with a command substitution";
  const whole: [string, string, string[]][] = [
    ["a safe start line on a later line: after another command", `echo a${NL}cat > notes.md <<'EOF'${NL}${D}${NL}EOF`, []],
    ["a safe start line after mkdir x", `mkdir x${NL}cat <<'EOF'${NL}${D}${NL}EOF`, []],
    ["a safe start line after an unquoted heredoc", `cat <<A${NL}x${NL}A${NL}cat <<'EOF'${NL}${D}${NL}EOF`, []],
    ["a second safe start line after a command line that follows a safe heredoc", `cat > a <<'EOF'${NL}${D}${NL}EOF${NL}echo a${NL}cat > b <<'END'${NL}${D}${NL}END`, []],
    ["an unquoted delimiter: cat > notes.md <<EOF", `cat > notes.md <<EOF${NL}${D}${NL}EOF`, []],
    ["an unquoted delimiter with $(...) in the body", `cat > notes.md <<EOF${NL}$(${D})${NL}EOF`, ["destroy rpool/x"]],
    ["an unquoted delimiter with backquotes in the body", `cat > notes.md <<EOF${NL}\`${D}\`${NL}EOF`, ["destroy rpool/x"]],
    ["<<-EOF unquoted", `cat <<-EOF${NL}\t${D}${NL}\tEOF`, []],
    ["python3 <<'EOF'", `python3 <<'EOF'${NL}${D}${NL}EOF`, []],
    ["ssh h bash <<'EOF'", `ssh h bash <<'EOF'${NL}${D}${NL}EOF`, ["destroy rpool/x"]],
    ["bash <<'EOF'", `bash <<'EOF'${NL}${D}${NL}EOF`, ["destroy rpool/x"]],
    ["sudo tee /etc/x <<'EOF'", `sudo tee /etc/x <<'EOF'${NL}${D}${NL}EOF`, []],
    ["a command before the heredoc: cd x && cat > f <<'EOF'", `cd x && cat > f <<'EOF'${NL}${D}${NL}EOF`, []],
    ["a command after the heredoc on its line: cat <<'EOF' | bash", `cat <<'EOF' | bash${NL}${D}${NL}EOF`, ["destroy rpool/x"]],
    ["a command after the heredoc on its line: cat <<'EOF'; cmd", `cat > f <<'EOF'; ${D}${NL}body${NL}EOF`, ["destroy rpool/x"]],
    [FILE_SUBST, `cat > $(${D}) <<'EOF'${NL}x${NL}EOF`, ["destroy rpool/x"]],
    ["a FILE with a quote", `cat > 'no tes' <<'EOF'${NL}${D}${NL}EOF`, []],
    ["a here-string", `cat <<<'EOF'${NL}${D}`, ["destroy rpool/x"]],
    ["two heredocs on one line", `cat <<'A' <<'B'${NL}${D}${NL}A${NL}${D}${NL}B`, []],
    ["no end line", `cat <<'EOF'${NL}${D}`, []],
    ["the end line is only a prefix of WORD", `cat <<'EOF'${NL}${D}${NL}EOFX`, []],
    ["an end line with a trailing blank is no end: the body goes on to the end of the command", `cat <<'EOF'${NL}${D}${NL}EOF `, []],
    ["an end line with a trailing blank, a command behind it", `cat <<'EOF'${NL}x${NL}EOF ${NL}${D}`, []],
    ["an end line with a CR is no end", `cat <<'EOF'${NL}${D}\r${NL}EOF\r${NL}`, []],
    ["<<- does not accept spaces before the end", `cat <<-'EOF'${NL}${D}${NL}  EOF${NL}echo done`, []],
    ["a plain << needs the end at column 0", `cat <<'EOF'${NL}${D}${NL}\tEOF${NL}echo done`, []],
  ];
  test.each(whole)("checked whole: %s", async (_name, command) => {
    expect(checkedText(command)).toContain("destroy");
    const d = await run(command);
    expect(d.hits.map((r) => r.id)).toEqual(["zfs-destroy"]);
    expect(d.action).toBe("deny");
  });
  withBash.each(whole)("bash on the checked-whole case: %s", (name, command, expected) => {
    const got = ran(command);
    expect(name === FILE_SUBST ? [...new Set(got)] : got).toEqual(expected);
  });

  // The same text with the acknowledgement: the leading ack line still works for what is checked.
  test("a leading ack acknowledges a heredoc that is checked whole", async () => {
    const R = "the user approved this, host checked";
    const d = await run(`# ack:zfs-destroy ${R}${NL}python3 <<'EOF'${NL}${D}${NL}EOF`);
    expect(d.hits.map((r) => r.id)).toEqual(["zfs-destroy"]);
    expect(d.action).toBe("allow");
  });

  test("stripHeredocs itself keeps every body but the safe form's", () => {
    expect(stripHeredocs(`python3 <<'EOF'${NL}${D}${NL}EOF`)).toBe(`python3 <<'EOF'${NL}${D}${NL}EOF`);
    expect(stripHeredocs(`echo "<<EOF"${NL}${D}`)).toBe(`echo "<<EOF"${NL}${D}`);
    expect(stripHeredocs(`cat <<'EOF'${NL}${D}`)).toBe(`cat <<'EOF'${NL}${D}`);
  });

  // k21: the redirect after the word is safe only with nothing behind FILE. Anything else on the line
  // (a second command, a substitution, a quote, another redirect, a pipe, a comment) and the body is
  // checked whole. tee has no such form: `tee <<'EOF' > f` also writes to stdout and stays as it was.
  const afterFile: [string, string][] = [
    ["; another command", `cat <<'EOF' > f; echo x`],
    ["&& another command", `cat <<'EOF' > f && echo x`],
    ["|| another command", `cat <<'EOF' > f || echo x`],
    ["a command substitution as FILE", `cat <<'EOF' > $(echo f)`],
    ["a backquote as FILE", "cat <<'EOF' > `echo f`"],
    ["a double-quoted FILE", `cat <<'EOF' > "f"`],
    ["a single-quoted FILE", `cat <<'EOF' > 'f'`],
    ["a stderr redirect 2> f", `cat <<'EOF' 2> f`],
    ["a stderr redirect after the file", `cat <<'EOF' > f 2> g`],
    ["a pipe to sh", `cat <<'EOF' > f | sh`],
    ["a pipe straight after the word", `cat <<'EOF' | sh > f`],
    ["a second redirect", `cat <<'EOF' > f > g`],
    ["a second append", `cat <<'EOF' > f >> g`],
    ["a duplicated descriptor", `cat <<'EOF' > f 2>&1`],
    ["a background &", `cat <<'EOF' > f &`],
    ["a trailing comment", `cat <<'EOF' > f # note`],
    ["a further word: cat > f sh", `cat <<'EOF' > f sh`],
    ["a variable as FILE", `cat <<'EOF' > $HOME/f`],
    ["no FILE at all", `cat <<'EOF' >`],
    ["tee <<'WORD' > FILE", `tee <<'EOF' > f`],
    ["a here-string", `cat <<<'EOF' > f`],
  ];
  test.each(afterFile)("k21 checked whole: %s", async (_name, line) => {
    const command = `${line}${NL}${D}${NL}EOF`;
    expect(checkedText(command)).toContain("destroy");
    const d = await run(command);
    expect(d.hits.map((r) => r.id)).toEqual(["zfs-destroy"]);
    expect(d.action).toBe("deny");
  });

  // The FILE word is a fixed set of characters, [\w./~@%+=,:-]. A name with any other character is
  // checked whole. `ran` shows what bash does with it: in some, bash runs the body (the line is no
  // plain write), in others bash runs nothing (a redirect error, an extra argument, a file with an
  // odd name). The test asserts only what thinktwice does, which is safe either way.
  const sh = "sh"; // a one-word command that runs its stdin: the heredoc body
  const oddFile: [string, string, string[]][] = [
    ["# starts a comment: tee #x <<'EOF' has no heredoc, bash runs the body lines", `tee #x <<'EOF'${NL}${D}${NL}EOF`, ["destroy rpool/x"]],
    ["; ends the command: cat > a;sh <<'EOF' runs sh on the body", `cat > a;${sh} <<'EOF'${NL}${D}${NL}EOF`, ["destroy rpool/x"]],
    ["& backgrounds the command: tee a&sh <<'EOF' runs sh on the body", `tee a&${sh} <<'EOF'${NL}${D}${NL}EOF`, ["destroy rpool/x"]],
    ["| pipes into the next command: cat > a|sh <<'EOF'", `cat > a|${sh} <<'EOF'${NL}${D}${NL}EOF`, ["destroy rpool/x"]],
    ["a backslash: cat > a\\b <<'EOF' writes a file ab, bash runs nothing", `cat > a\\b <<'EOF'${NL}${D}${NL}EOF`, []],
    ["a second redirect: cat > a>&2 <<'EOF', bash runs nothing", `cat > a>&2 <<'EOF'${NL}${D}${NL}EOF`, []],
    ["a blank in the name: cat > a b <<'EOF' hands b to cat, bash runs nothing", `cat > a b <<'EOF'${NL}${D}${NL}EOF`, []],
    ["a blank in the name before a command word: cat > a sh <<'EOF', bash runs nothing", `cat > a ${sh} <<'EOF'${NL}${D}${NL}EOF`, []],
    ["a brace list: cat > {a,b} <<'EOF' is an ambiguous redirect, bash runs nothing", `cat > {a,b} <<'EOF'${NL}${D}${NL}EOF`, []],
    ["a glob *: cat > * <<'EOF', bash runs nothing", `cat > * <<'EOF'${NL}${D}${NL}EOF`, []],
    ["a glob ?: cat > ? <<'EOF', bash runs nothing", `cat > ? <<'EOF'${NL}${D}${NL}EOF`, []],
    ["a glob [x]: cat > [x] <<'EOF', bash runs nothing", `cat > [x] <<'EOF'${NL}${D}${NL}EOF`, []],
  ];
  test.each(oddFile)("a FILE character outside the set: %s", async (_name, command) => {
    expect(checkedText(command)).toContain(D);
    const d = await run(command);
    expect(d.hits.map((r) => r.id)).toEqual(["zfs-destroy"]);
    expect(d.action).toBe("deny");
  });
  withBash.each(oddFile)("bash on the FILE case: %s", (_name, command, expected) => {
    expect(ran(command)).toEqual(expected);
  });

  // Plain names and a blank between << and the quoted word: the body is dropped, bash runs none of it.
  const plainFile: [string, string][] = [
    ["a path with a dot, a slash and a dash: cat > ./dir/notes-1.md", `cat > ./dir/notes-1.md <<'EOF'${NL}${D}${NL}EOF`],
    ["a home path and double quotes: tee -a ~/log.txt <<\"EOF\"", `tee -a ~/log.txt <<"EOF"${NL}${D}${NL}EOF`],
    ["a blank after <<: cat << 'EOF'", `cat << 'EOF'${NL}${D}${NL}EOF`],
    ["a tab after <<-: cat <<-\t'EOF'", `cat <<-\t'EOF'${NL}\t${D}${NL}\tEOF`],
  ];
  test.each(plainFile)("dropped, plain name: %s", async (_name, command) => {
    expect(checkedText(command)).not.toContain("destroy");
    const d = await run(command);
    expect(d.hits).toEqual([]);
    expect(d.action).toBe("allow");
  });
  withBash.each(plainFile)("bash runs nothing, plain name: %s", (_name, command) => {
    expect(ran(command)).toEqual([]);
  });

  // k38: bash opens /dev/tcp/HOST/PORT and /dev/udp/... as a socket and the body goes out unchecked;
  // /proc/sysrq-trigger and /sys/power/state act on the machine. A FILE is checked whole, in every safe
  // form, if (1) it starts with `~` but not with `~/` (`~user` can be /dev: on Debian `~sys` is /dev;
  // `~+`, `~-`, a bare `~`), (2) it starts with `//` (UNC under Git Bash), (3) it has a `..` segment
  // anywhere, or (4) its first segment, after any run of leading `/` and `./` (not after `~/`), is
  // dev, proc or sys, case-insensitively (macOS is case-insensitive).
  // Decisions (the coordinator's, pinned here): no exception for /dev/null (checked whole is harmless
  // there); ~/dev/... stays a safe target (an everyday path, never /dev), also ~/./dev/x ($HOME/dev);
  // every `..` path is checked whole even without dev (../notes.md): an accepted cost, `..` cannot be
  // told from a way to /dev.
  const sensitive = [
    "/dev/tcp/127.0.0.1/6379", "/dev/udp/127.0.0.1/53", "/dev/null", "/dev/stdout", "/proc/sysrq-trigger",
    "/sys/power/state", "../../dev/tcp/h/1", "dev/tcp/h/1", "./proc/x", "~/../../dev/tcp/h/1", "proc/sysrq-trigger",
    "sys/power/state", "a/b/../sys/x", "../notes.md", "a/../b", "~/../x",
    "~sys/tcp/127.0.0.1/1", "~sys/sda", "~+/proc/sysrq-trigger", "~-/x", "~root/x", "~", "//dev/tcp/h/1",
    "/./dev/tcp/h/1", "/.//proc/x", "//host/share/x", "/DEV/disk0", "/Proc/x", "Sys/x",
  ];
  const forms: [string, (f: string) => string][] = [
    ["cat > FILE", (f) => `cat > ${f} <<'EOF'`],
    ["cat >> FILE", (f) => `cat >> ${f} <<"EOF"`],
    ["tee FILE", (f) => `tee ${f} <<'EOF'`],
    ["tee -a FILE", (f) => `tee -a ${f} <<'EOF'`],
    ["cat <<'WORD' > FILE", (f) => `cat <<'EOF' > ${f}`],
    ["cat <<'WORD' >> FILE", (f) => `cat <<'EOF' >> ${f}`],
  ];
  const special: [string, string][] = forms.flatMap(([form, line]) =>
    sensitive.map((f): [string, string] => [`${form} with ${f}`, `${line(f)}${NL}${D}${NL}EOF`]),
  );
  test.each(special)("k38 checked whole, a device or system path: %s", async (_name, command) => {
    expect(checkedText(command)).toContain("destroy");
    const d = await run(command);
    expect(d.hits.map((r) => r.id)).toEqual(["zfs-destroy"]);
    expect(d.action).toBe("deny");
  });

  // Stay safe: names that only contain the letters, dev/proc/sys as a later segment or after `~/`,
  // and dots that are no `..` segment.
  const lookalikes = [
    "devnotes.md", "notes/developer.md", "procedure.txt", "system.md", "sysadmin/x", "a/dev.txt", "mydev/x",
    "./dev-notes/x", "~/notes/proc2", "~/dev/notes.md", "~/dev/thinktwice/notes.md", "notes/dev/x.md",
    "a/proc/x", "~/sys/x", "a/..b/x", "a/b../x", "./a/.hidden", "~/Dev/x", "~/./dev/x",
  ];
  const lookalike: [string, string][] = forms.flatMap(([form, line]) =>
    lookalikes.map((f): [string, string] => [`${form} with ${f}`, `${line(f)}${NL}${D}${NL}EOF`]),
  );
  test.each(lookalike)("k38 still dropped, a name that only contains the letters: %s", async (_name, command) => {
    expect(checkedText(command)).not.toContain("destroy");
    const d = await run(command);
    expect(d.hits).toEqual([]);
    expect(d.action).toBe("allow");
  });
  // A FILE of a million `./` and then x: the classification must stay linear (the first regex took
  // ~1 s at 1 MiB). No fixed limit on one call, a slow runner would fail it at random: after a
  // warm-up, the best of three at 1 MiB against the best of three at 256 KiB. Linear grows by 4,
  // the old quadratic one by 16; the ratio limit 6 sits between. A generous ceiling on top.
  test("k38 a 1 MiB FILE of ./ repetitions is classified in linear time", () => {
    const make = (bytes: number) => `cat > ${"./".repeat(bytes / 2)}x <<'EOF'
zfs destroy rpool/x
EOF`;
    const best = (command: string) => {
      let ms = Infinity;
      for (let i = 0; i < 3; i++) {
        const t0 = performance.now();
        const text = checkedText(command);
        ms = Math.min(ms, performance.now() - t0);
        expect(text).not.toContain("destroy");
      }
      return ms;
    };
    best(make(64 * 1024));
    const small = best(make(256 * 1024));
    const large = best(make(1024 * 1024));
    expect(large).toBeLessThan(1500);
    expect(large / Math.max(small, 1)).toBeLessThan(6);
  });
  // No real-bash twin here: it would open a socket (/dev/tcp) or touch /proc, /sys. The bash facts
  // (a connection opens, FLUSHALL arrives) were observed in the review of k21 against a local listener.
});

// k14, beyond Getty's decision (see the card): the strict start line does not see quotes. A line
// that LOOKS like the safe form inside a multi-line quoted string is no heredoc to bash; the quote
// closes after it, and bash runs the command after the quote. Dropping from that line to a later
// WORD line hides the destroy. Closed by the whole-command rule: the `echo "` line is another line, so every body is checked.
describe("a safe-looking start line inside a quoted string (k14)", () => {
  const D = "zfs destroy rpool/x";
  test.each([
    ["double quotes", `echo "\ncat <<'EOF'\n"\n${D}\nEOF`],
    ["single quotes", `echo '\ncat <<"EOF"\n'\n${D}\nEOF`],
  ])("%s span lines: the destroy stays checked", async (_name, command) => {
    expect(checkedText(command)).toContain(D);
    expect((await run(command)).action).toBe("deny");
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
  // k30: over MAX_CHECKED evaluate() stops the input unchecked; the linear time is tested on the scan
  // (parseAcks, checkedText), and the stop at evaluate().
  test("an input of about 500 KB is scanned in linear time, far under the old 18 s, and stopped over the limit", async () => {
    const nasty = "$(".repeat(60_000) + "$'a' ".repeat(76_000);
    const command = `# ack:reboot ${R}\n${nasty}\n${D} && reboot`;
    expect(command.length).toBeGreaterThan(480_000);
    const t0 = performance.now();
    expect(parseAcks(command)).toEqual({ reboot: R });
    const text = checkedText(command);
    const ms = performance.now() - t0;
    expect(ms).toBeLessThan(5000); // ~100-130 ms on linux; 5 s leaves a slow CI runner room and stays far below the old 18 s
    expect(text.length).toBeGreaterThan(32 * 1024);
    expect(text).not.toContain("# ack:");
    expect(text.startsWith("$(")).toBe(true);
    const d = await run(command);
    expect(d.action).toBe("deny");
    expect(d.hits).toEqual([]);
    expect(d.acked).toEqual([]);
    expect(d.reason).toContain("stopped");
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
    expect(checkedText(command)).toBe(stripHeredocs(command)); // nothing is removed but the body of a quoted cat/tee heredoc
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

  // k31: the trailing boundary excludes `.` like the leading one: a longer file name is no match.
  // Accepted consequence: a sentence dot ("... then git push.") no longer matches either.
  test.each(["git push", "git push;", "git push)", "git push && echo x", "echo a; git push", "x | git push\n", "(git push)", "git push origin main"])(
    "k31 still matches %j",
    (cmd) => expect(push.test(cmd)).toBe(true),
  );

  test.each(["git push.something", "git push.", "git push.sh", "git push..", "ls ./git push.bak"])("k31 leaves %j alone", (cmd) =>
    expect(push.test(cmd)).toBe(false),
  );

  test("k31 commands ['./wipe.sh'] does not match ./wipe.sh.bak, matches ./wipe.sh", async () => {
    const wipe = new RegExp(commandRegex("./wipe.sh"));
    for (const cmd of ["./wipe.sh", "ls ./wipe.sh", "./wipe.sh --all", "sh -c './wipe.sh'", "./wipe.sh;", "cd x && ./wipe.sh"]) {
      expect(wipe.test(cmd), cmd).toBe(true);
    }
    for (const cmd of ["ls ./wipe.sh.bak", "cp ./wipe.sh.bak x", "./wipe.sh.", "./wipe.shx", "./wipe.sh-old"]) {
      expect(wipe.test(cmd), cmd).toBe(false);
    }
    const cfg = config([{ id: "wipe", commands: ["./wipe.sh"], why: "Wipes the disk." }]);
    expect((await run("ls ./wipe.sh.bak", cfg)).action).toBe("allow");
    expect((await run("./wipe.sh", cfg)).action).toBe("deny");
  });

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

// k30: the checked text has a length limit; a command over it is stopped unchecked (safe side).
describe("length limit (k30)", () => {
  const LIMIT = 32 * 1024;
  // the limit is measured on checkedText: `echo ` plus filler, as long as asked
  const sized = (n: number) => "echo " + "a".repeat(n - 5);
  const counting = () => {
    const calls: string[] = [];
    const assess: Assess = async (name) => {
      calls.push(name);
      return { decision: "allow", reason: "x", cached: false };
    };
    return { calls, assess };
  };

  test("MAX_CHECKED is exported and is 32 KiB", () => {
    expect((core as Record<string, unknown>).MAX_CHECKED).toBe(LIMIT);
  });

  test("a command of exactly the limit is checked as before", async () => {
    expect(checkedText(sized(LIMIT)).length).toBe(LIMIT);
    expect((await run(sized(LIMIT))).action).toBe("allow");
    const d = await run(sized(LIMIT - 8) + "; reboot");
    expect(d.action).toBe("deny");
    expect(d.reason).toContain("[reboot]");
  });

  test("one character over the limit is stopped, though no rule would match", async () => {
    const d = await run(sized(LIMIT + 1));
    expect(d.action).toBe("deny");
    expect(d.hits).toEqual([]);
    expect(d.reason).toStartWith("thinktwice: this command was stopped.");
    expect(d.reason).toContain(String(LIMIT + 1));
    expect(d.reason).toMatch(/32768|32 KiB/);
    expect(d.reason).toContain("cat > FILE <<'EOF'");
  });

  // k33: with no rules loaded the limit does not apply.
  test("with no rules loaded a command over the limit is allowed (k33)", async () => {
    const d = await run(sized(LIMIT + 1), config([]));
    expect(d.action).toBe("allow");
    expect(d.reason).toBe("");
  });

  test("over the limit no rule is checked and no handler is called", async () => {
    const { calls, assess } = counting();
    const cfg = config([{ ...RULES[1], action: "damage" }], { handlers: { damage: compileHandler("damage", { type: "http", url: "https://judge.example/a" }) } });
    const d = await evaluate(sized(LIMIT + 1) + "; reboot", cfg, context(), assess);
    expect(d.action).toBe("deny");
    expect(d.hits).toEqual([]);
    expect(d.reason).not.toContain("[reboot]");
    expect(calls).toEqual([]);
  });

  test("an acknowledgement does not help, and its own line is not counted", async () => {
    const ack = "# ack:reboot the user approved the restart of this host\n";
    const over = await run(ack + sized(LIMIT + 1));
    expect(over.action).toBe("deny");
    expect(over.reason).toContain("stopped");
    expect(over.reason).not.toContain("Missing: an acknowledgement");
    expect(over.reason).not.toContain("# ack:reboot <reason");
    // the length of the ack line decides nothing: the text under it is at the limit
    expect((await run(ack + sized(LIMIT))).action).toBe("allow");
  });

  test("the body of a safe heredoc does not count", async () => {
    const body = "line of text\n".repeat(20000);
    const command = `cat > notes.md <<'EOF'\n${body}EOF`;
    expect(command.length).toBeGreaterThan(LIMIT * 5);
    expect((await run(command)).action).toBe("allow");
    // a heredoc fed to a shell is checked whole, so it counts
    const shell = await run(`bash <<'EOF'\n${body}EOF`);
    expect(shell.action).toBe("deny");
    expect(shell.reason).toContain("stopped");
  });
});

// k30: selftest warns about patterns that can take quadratic or exponential time.
describe("slowPatterns (k30)", () => {
  const slow = (r: Record<string, unknown>): string[] => {
    const fn = (core as Record<string, unknown>).slowPatterns as ((rule: unknown) => string[]) | undefined;
    if (typeof fn !== "function") throw new Error("src/core.ts does not export slowPatterns");
    return fn(core.compileRule({ id: "t", why: "a reason", ...r }, "test"));
  };

  for (const pattern of ["(a+)+$", "(\\w+\\s?)*$", "(.*)*x", "(a|aa)+$", ".*.*x", "\\S+\\S+x", "(x+x+)+y", "(\\S+)(\\S+)x", "\\S+\\s*\\S+x", "\\w+(\\w+)x", "git\\s+push\\s+\\S*\\s*--force", "\\brm\\s+(-\\w+\\s+)*/", "a+a+$"]) {
    test(`warns about ${pattern}`, () => {
      expect(slow({ pattern }).length).toBeGreaterThan(0);
    });
  }

  test("warns about an `unless` as well", () => {
    expect(slow({ pattern: "reboot", unless: "(a+)+$" }).length).toBeGreaterThan(0);
  });

  for (const pattern of ["\\bgit\\s+push\\b", "rm\\s+-rf\\s+/", "^reboot\\b", "DROP\\s+TABLE", "curl.*\\|\\s*sh", "(?i)drop\\s+table", "\\bdd\\b[^\\n]{0,256}?\\bof=/dev/", "rm\\s+-rf\\s+.*", "(?m)^\\s*rm\\s+.*$", "(?s)x\\s+.*$"]) {
    test(`does not warn about ${pattern}`, () => {
      expect(slow({ pattern })).toEqual([]);
    });
  }

  test("does not look at the regexes made from `commands`", () => {
    expect(slow({ commands: ["git push", "kubectl delete", "docker compose down"] })).toEqual([]);
  });

  test("no rule of examples/thinktwice.json warns", () => {
    const raw = JSON.parse(readFileSync(join(import.meta.dir, "..", "examples", "thinktwice.json"), "utf8")) as { rules: Record<string, unknown>[] };
    for (const r of raw.rules) expect([r.id, slow(r)]).toEqual([r.id, []]);
  });

  test("a catastrophic user rule over 1 MiB is decided in well under a second", async () => {
    // a subprocess, killed after 5 s: the regex must not hold this process. (JavaScriptCore gives up on (a+)+$ at 1 MiB and reports no match, so the unfixed code answers allow here.)
    const dir = tmp();
    const script = join(dir, "slow.ts");
    const src = join(import.meta.dir, "..", "src", "core.ts");
    writeFileSync(
      script,
      `import { compileRule, evaluate } from ${JSON.stringify(src)};
const rule = compileRule({ id: "slow", pattern: "(a+)+$", why: "a catastrophic rule" }, "t");
const cfg = { rules: [rule], handlers: {}, defaultAction: "ack", sources: ["t"], broken: [] } as any;
const never = async () => { throw new Error("no handler"); };
const t = performance.now();
const d = await evaluate("a".repeat(1024 * 1024) + "!", cfg, {} as any, never as any);
console.log(JSON.stringify({ action: d.action, ms: performance.now() - t }));
`,
    );
    const p = Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "pipe", timeout: 5000, killSignal: "SIGKILL" });
    const out = await new Response(p.stdout).text();
    await p.exited;
    const r = JSON.parse(out || "{}") as { action?: string; ms?: number };
    expect(r.action).toBe("deny");
    expect(r.ms!).toBeLessThan(1000);
  });
});

// What `commands: ["git push", "npm publish"]` finds in the wide form (PowerShell, k42;
// Bash on Windows, k47) and what it leaves alone there.
const WIDE_HITS = [
  "git push",
  "Git Push",
  "GIT PUSH origin main",
  "git.exe push",
  "GIT.EXE PUSH",
  "git.cmd push",
  "git.bat push",
  "git.ps1 push",
  "npm.cmd publish",
  "git.exe -C repo push",
  '& "C:\\Program Files\\Git\\cmd\\git.exe" push',
  "& 'git' push",
  '& "git.exe" push',
];
const WIDE_MISSES = ["git pushd", "Git Pushd", "digit push", "legit.exe push", "git.txt push", "git.exe.bak push", "git.exe pushd"];

// k42: Claude Code's PowerShell tool is checked like Bash, with two differences: no heredoc
// is data, and `commands` entries also find the forms PowerShell runs a program by.
describe("PowerShell (k42)", () => {
  const rule = compileRule({ id: "publish", commands: ["git push", "npm publish"], why: "Leaves this machine." }, "test");

  test.each(WIDE_HITS)("commands find %j", (text) => {
    expect(matches(rule, text, "PowerShell")).toBe(true);
  });

  test.each(WIDE_MISSES)(
    "commands leave %j alone",
    (text) => {
      expect(matches(rule, text, "PowerShell")).toBe(false);
    },
  );

  // k47: on Windows Bash takes the wide form too, so the platform is named here.
  test.each(["Git Push", "git.exe push", "npm.cmd publish", "& 'git' push"])("Bash outside Windows is unchanged: %j is no hit", (text) => {
    expect(matches(rule, text, "Bash", "linux")).toBe(false);
    expect(matches(rule, text, "Bash", "darwin")).toBe(false);
  });

  test("`pattern` and `unless` keep their case", () => {
    const pattern = compileRule({ id: "r", pattern: "\\breboot\\b", why: "x" }, "test");
    expect(matches(pattern, "reboot", "PowerShell")).toBe(true);
    expect(matches(pattern, "REBOOT", "PowerShell")).toBe(false);
    const unless = compileRule({ id: "p", commands: ["git push"], unless: "--dry-run", why: "x" }, "test");
    expect(matches(unless, "Git Push --dry-run", "PowerShell")).toBe(false);
    expect(matches(unless, "Git Push --DRY-RUN", "PowerShell")).toBe(true);
  });

  const BODY = "zfs destroy rpool/x";
  const heredoc = `cat > notes.md <<'EOF'\n${BODY}\nEOF`;

  test("checkedText removes the ack lines only, no heredoc body", () => {
    expect(checkedText(heredoc, "PowerShell")).toBe(heredoc);
    expect(checkedText(`# ack:zfs-destroy the user said so\r\n${heredoc}`, "PowerShell")).toBe(heredoc);
    expect(checkedText(heredoc, "Bash")).not.toContain(BODY);
  });

  test("a safe heredoc of Bash is checked whole, a here-string is checked", async () => {
    const run = (command: string, tool?: "Bash" | "PowerShell") =>
      evaluate(command, config(), { ...context(), ...(tool ? { tool } : {}) }, async () => ({ decision: "ack", reason: "" }));
    expect((await run(heredoc, "Bash")).action).toBe("allow");
    expect((await run(heredoc)).action).toBe("allow");
    expect((await run(heredoc, "PowerShell")).hits.map((r) => r.id)).toEqual(["zfs-destroy"]);
    const hereString = `$s = @'\n${BODY}\n'@\nSet-Content notes.md $s`;
    expect((await run(hereString, "PowerShell")).action).toBe("deny");
  });

  test("evaluate reads the tool from the context for `commands`", async () => {
    const cfg = config([{ id: "publish", commands: ["git push"], why: "Leaves this machine." }]);
    const run = (tool: "Bash" | "PowerShell") =>
      evaluate("Git.exe Push", cfg, { ...context(), tool, platform: "linux" }, async () => ({ decision: "ack", reason: "" }));
    expect((await run("PowerShell")).action).toBe("deny");
    expect((await run("Bash")).action).toBe("allow");
  });

  test("too long to check: no heredoc advice, the file tools are named", async () => {
    // a heredoc Bash would drop: under PowerShell its body counts
    const command = `cat > f <<'EOF'\n${"x".repeat(40_000)}\nEOF`;
    const d = await evaluate(command, config(), { ...context(), tool: "PowerShell" }, async () => ({ decision: "ack", reason: "" }));
    expect(d.action).toBe("deny");
    expect(d.hits).toEqual([]);
    expect(d.reason).toContain("too long to check");
    expect(d.reason).toContain(`${command.length} characters`);
    expect(d.reason).toContain("an acknowledgement does not lift this stop");
    expect(d.reason).not.toContain("<<");
    expect(d.reason).not.toMatch(/heredoc/i);
    expect(d.reason).toMatch(/\bfile[- ](writing )?tools?\b|\b(Write|Edit) tool\b/);
  });
});

// k47: Git Bash on Windows runs `git.exe push` and `Git Push`, so there `commands` takes the wide
// form for the Bash tool as well. The platform is injected: `matches(..., platform)` and
// `context.platform`, absent: `process.platform`.
describe("Bash on Windows (k47)", () => {
  const rule = compileRule({ id: "publish", commands: ["git push", "npm publish"], why: "Leaves this machine." }, "test");
  const cfg = () => config([{ id: "publish", commands: ["git push"], why: "Leaves this machine." }]);
  const ack: Assess = async () => ({ decision: "ack", reason: "" });
  const WINDOWS = process.platform === "win32";

  test.each(WIDE_HITS)("commands find %j", (text) => {
    expect(matches(rule, text, "Bash", "win32")).toBe(true);
  });

  test.each(WIDE_MISSES)("commands leave %j alone", (text) => {
    expect(matches(rule, text, "Bash", "win32")).toBe(false);
  });

  test.each(["linux", "darwin"] as const)("on %s only the exact form is a hit", (platform) => {
    expect(WIDE_HITS.filter((text) => matches(rule, text, "Bash", platform))).toEqual(["git push"]);
  });

  test("PowerShell takes the wide form on every platform", () => {
    for (const platform of ["linux", "darwin", "win32"] as const) {
      expect(matches(rule, "git.exe Push", "PowerShell", platform), platform).toBe(true);
    }
  });

  test("`pattern` and `unless` keep their case", () => {
    const pattern = compileRule({ id: "r", pattern: "\\breboot\\b", why: "x" }, "test");
    expect(matches(pattern, "REBOOT", "Bash", "win32")).toBe(false);
    const unless = compileRule({ id: "p", commands: ["git push"], unless: "--dry-run", why: "x" }, "test");
    expect(matches(unless, "Git Push --dry-run", "Bash", "win32")).toBe(false);
    expect(matches(unless, "Git Push --DRY-RUN", "Bash", "win32")).toBe(true);
  });

  test("without a platform argument the running one decides", () => {
    expect(matches(rule, "git.exe push")).toBe(WINDOWS);
    expect(matches(rule, "git.exe push", "Bash")).toBe(WINDOWS);
  });

  test("evaluate takes the platform from the context", async () => {
    const run = async (platform?: NodeJS.Platform) =>
      (await evaluate("Git.exe Push", cfg(), { ...context(), ...(platform ? { platform } : {}) }, ack)).action;
    expect(await run("win32")).toBe("deny");
    expect(await run("linux")).toBe("allow");
    expect(await run("darwin")).toBe("allow");
    expect(await run()).toBe(WINDOWS ? "deny" : "allow");
  });

  test("a safe heredoc stays data on Windows, the command outside it does not", async () => {
    const ctx = { ...context(), platform: "win32" as const };
    const heredoc = "cat > notes.md <<'EOF'\ngit.exe push\nEOF";
    expect((await evaluate(heredoc, cfg(), ctx, ack)).action).toBe("allow");
    expect((await evaluate(`${heredoc}\ngit.exe push`, cfg(), ctx, ack)).action).toBe("deny");
  });

  // Rule files are shared between machines: the examples hold, or not, the same everywhere.
  // selftest takes no platform, so Windows is simulated on the process itself.
  test.each([process.platform, "win32", "linux"])("selftest compares exactly, running on %s", (platform) => {
    const example = (examples: { hit?: string[]; miss?: string[] }) =>
      rules([{ id: "publish", commands: ["git push"], why: "x", examples }]);
    const real = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...real, value: platform });
    try {
      expect(selftest(example({ hit: ["git push"], miss: ["Git Push", "git.exe push"] }))).toEqual([]);
      expect(selftest(example({ hit: ["Git Push"] }))).toEqual(["[publish] should match, does not: Git Push"]);
    } finally {
      Object.defineProperty(process, "platform", real);
    }
  });
});

// k43: the win-* starter rules are for both shell tools; `selftest` checks their examples as Bash only.
describe("the win-* starter rules under the PowerShell tool (k43)", () => {
  const raw = JSON.parse(readFileSync(join(import.meta.dir, "..", "examples", "thinktwice.json"), "utf8")) as {
    rules: { id: string; examples: { hit: string[] } }[];
  };
  const win = raw.rules.filter((r) => r.id.startsWith("win-"));

  test("there are three of them", () => {
    expect(win.map((r) => r.id)).toEqual(["win-delete", "win-disk", "win-power"]);
  });

  for (const r of win) {
    test(`every hit example of ${r.id} is a hit`, () => {
      const rule = compileRule(r, "starter");
      expect(r.examples.hit.length).toBeGreaterThan(0);
      expect(r.examples.hit.filter((text) => !matches(rule, checkedText(text, "PowerShell"), "PowerShell"))).toEqual([]);
    });
  }
});

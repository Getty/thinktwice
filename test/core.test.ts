import { describe, expect, test } from "bun:test";

import { compileHandler } from "../src/config.ts";
import { checkedText, commandRegex, compileRule, evaluate, parseAcks, selftest, toRegExp } from "../src/core.ts";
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

describe("ack lines in the checked text", () => {
  const R = "the user approved this, host checked";

  test.each([
    ["an ack alone on the first line goes with its line break", `# ack:reboot ${R}\nreboot`, "reboot"],
    ["an ack alone in the middle goes with its line break", `ls\n# ack:reboot ${R}\nreboot`, "ls\nreboot"],
    ["an ack alone on the last line goes with the break before it", `reboot\n# ack:reboot ${R}`, "reboot"],
    ["several acks alone, indented or not, go with their line breaks", `# ack:a ${R}\n  # ack:b ${R}\nls\n# ack:c ${R}\nreboot\n# ack:d ${R}`, "ls\nreboot"],
    ["an ack alone goes with its CRLF line break", `# ack:reboot ${R}\r\nls\r\n# ack:x ${R}\r\nreboot\r\n# ack:y ${R}`, "ls\r\nreboot"],
    ["an ack after a command goes with the blank before it", `reboot # ack:reboot ${R}`, "reboot"],
    ["an ack after a command leaves the line break that ends the line", `ls # ack:reboot ${R}\nreboot`, "ls\nreboot"],
    ["an ack after a command leaves a CRLF line break whole", `ls\t# ack:reboot ${R}\r\nreboot`, "ls\r\nreboot"],
    ["a command that is only an ack leaves nothing", `# ack:reboot ${R}`, ""],
  ])("%s", (_name, command, text) => {
    expect(checkedText(command)).toBe(text);
  });

  test("other comments and blank lines stay", () => {
    expect(checkedText(`# note\n\nls # ack: no id\n# ack:x ${R}\nreboot`)).toBe("# note\n\nls # ack: no id\nreboot");
  });

  test("the acks given are read as before", () => {
    expect(parseAcks(`ls # ack:a,b ${R}\r\n  # ack:c ${R}\nreboot`)).toEqual({ a: R, b: R, c: R });
  });

  // The trap: an ack after a command must not take the line break that ends its line,
  // or the next line's command would merge into it and slip past the rules.
  test("an ack after a command does not merge the next command into it (commands rule)", async () => {
    const cfg = config([{ id: "push", commands: ["git push"], why: "Leaves the machine." }]);
    const d = await run(`echo done # ack:reboot ${R}\ngit push origin main`, cfg);
    expect(d.hits.map((r) => r.id)).toEqual(["push"]);
    expect(d.action).toBe("deny");
  });

  test("an ack after a command does not merge the next command into it (pattern rule)", async () => {
    const d = await run(`echo ok # ack:zfs-destroy ${R}\r\nreboot`);
    expect(d.hits.map((r) => r.id)).toEqual(["reboot"]);
    expect(d.action).toBe("deny");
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

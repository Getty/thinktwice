import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { run } from "../src/cli.ts";
import type { Context } from "../src/types.ts";
import { VERSION } from "../src/version.ts";
import { RULES, context, tmp, tree, writeConfig } from "./lib/helper.ts";

const EXAMPLES = join(dirname(import.meta.dir), "examples", "thinktwice.json");

async function cli(argv: string[], ctx: Context = context(), env: Record<string, string> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(argv, { env: { ...ctx.env, ...env }, cwd: ctx.project, out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

function withRules(raw: unknown[] = RULES, extra: Record<string, unknown> = {}): Context {
  const ctx = context();
  writeConfig(ctx, { rules: raw, ...extra });
  return ctx;
}

let asked = 0;
const judge = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch() {
    asked++;
    return Response.json({ decision: "deny", reason: "db1 serves production." });
  },
});
afterAll(() => judge.stop(true));

describe("thinktwice", () => {
  test("--version, help, and anything else", async () => {
    expect(await cli(["--version"])).toEqual({ code: 0, out: `thinktwice ${VERSION}`, err: "" });
    expect((await cli(["-V"])).out).toBe(`thinktwice ${VERSION}`);
    const help = await cli(["help"]);
    expect(help.code).toBe(0);
    expect(help.out).toContain("thinktwice check [--assess] [--powershell] '<command>'");
    expect((await cli([])).code).toBe(2);
    expect((await cli(["frobnicate"])).code).toBe(2);
  });

  test("no configuration", async () => {
    const ctx = context();
    const r = await cli(["rules"], ctx);
    expect(r.code).toBe(1);
    expect(r.err).toContain("thinktwice: no configuration");
    expect(r.err).toContain(join(ctx.home, ".claude", "thinktwice.json"));
    expect(r.err).toContain(join(ctx.project, ".claude", "thinktwice.json"));
    expect(r.err).toContain(join(ctx.project, ".claude", "thinktwice.local.json"));
    expect(r.err).toContain("try `thinktwice init`");
  });

  test("a broken configuration is reported with path and cause, exit 1", async () => {
    const ctx = context();
    const path = writeConfig(ctx, { rules: [{ id: "x" }] });
    for (const sub of ["selftest", "rules"]) {
      const r = await cli([sub], ctx);
      expect(r.code).toBe(1);
      const lines = `${r.out}\n${r.err}`.split("\n").filter((l) => l.startsWith("!"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(path);
      expect(lines[0]).toContain("needs a 'why'");
    }
  });

  test("rules and selftest keep the valid files and report the broken one", async () => {
    const ctx = context();
    const user = writeConfig(ctx, { rules: [RULES[0]] }, "user");
    const project = writeConfig(ctx, { rules: [RULES[1], { id: "x" }] });
    const rules = await cli(["rules"], ctx);
    expect(rules.code).toBe(1);
    expect(rules.out).toContain(`# ${user}`);
    expect(rules.out).not.toContain(`# ${project}`);
    expect(rules.out).toContain("zfs-destroy");
    expect(rules.out).not.toContain("reboot");
    expect(`${rules.out}\n${rules.err}`.split("\n").filter((l) => l.startsWith("!") && l.includes(project))).toHaveLength(1);
    const self = await cli(["selftest"], ctx);
    expect(self.code).toBe(1);
    expect(self.out).toContain("1 rules");
    expect(`${self.out}\n${self.err}`.split("\n").filter((l) => l.startsWith("!") && l.includes(project))).toHaveLength(1);
  });

  test("a broken file with no valid one: rules still lists the problem, no rules", async () => {
    const ctx = context();
    const path = writeConfig(ctx, "{broken");
    const r = await cli(["rules"], ctx);
    expect(r.code).toBe(1);
    expect(r.err).not.toContain("no configuration");
    expect(`${r.out}\n${r.err}`).toContain(`! ${path}`);
  });

  test("check works with the valid rules", async () => {
    const ctx = context();
    writeConfig(ctx, { rules: [RULES[1]] }, "user");
    const path = writeConfig(ctx, "{broken");
    const r = await cli(["check", "reboot"], ctx);
    expect(r.code).toBe(0);
    expect(r.out).toStartWith("deny  (rules: reboot)");
    // the broken file is named on stderr
    expect(r.err).toContain(path);
  });
});

describe("check", () => {
  test("the decision and the reason", async () => {
    const ctx = withRules();
    const r = await cli(["check", "zfs destroy tank/old"], ctx);
    expect(r.code).toBe(0);
    expect(r.out).toStartWith("deny  (rules: zfs-destroy)\n\nthinktwice: this command was stopped.");
    expect((await cli(["check", "ls -la"], ctx)).out).toBe("allow  (rules: none)");
    const acked = await cli(["check", "# ack:zfs-destroy the user approved deleting tank/old\nzfs destroy tank/old"], ctx);
    expect(acked.out).toBe("allow  (rules: zfs-destroy; acknowledged: zfs-destroy)");
  });

  test("usage", async () => {
    expect((await cli(["check"], withRules())).code).toBe(2);
    expect((await cli(["check", "a", "b"], withRules())).err).toBe("usage: thinktwice check [--assess] [--powershell] '<command>'");
  });

  test("a handler is asked only with --assess", async () => {
    const ctx = withRules([{ ...RULES[1], action: "damage" }], {
      handlers: { damage: { type: "http", url: `http://127.0.0.1:${judge.port}/`, cache: 0 } },
    });
    asked = 0;
    const dry = await cli(["check", "ssh db1 reboot"], ctx);
    expect(asked).toBe(0);
    expect(dry.out).toStartWith("deny  (rules: reboot)");
    expect(dry.out).toContain("Assessment (damage): not asked; `thinktwice check --assess` calls the handler.");
    const live = await cli(["check", "--assess", "ssh db1 reboot"], ctx);
    expect(asked).toBe(1);
    expect(live.out).toContain("⛔ [reboot] refused by damage");
    expect(live.out).toContain("Assessment (damage): db1 serves production.");
  });
});

describe("rules", () => {
  test("files, rules with their action, handlers, problems", async () => {
    const ctx = context();
    const user = writeConfig(ctx, { rules: [RULES[0]], handlers: { judge: { type: "mcp", server: "local", tool: "assess" } } }, "user");
    const project = writeConfig(ctx, { rules: [RULES[2], { ...RULES[1], action: "nobody" }] });
    const local = writeConfig(ctx, { rules: [] }, "local");
    const r = await cli(["rules"], ctx);
    expect(r.code).toBe(0);
    expect(r.out.split("\n")).toEqual([
      `# ${user}`,
      `# ${project}`,
      `# ${local}`,
      `zfs-destroy  ack       Deletes data for good.  (from ${user})`,
      `rm-rf-root   block     Deletes the root file system.  (from ${project})`,
      `reboot       nobody    Interrupts services.  (from ${project})`,
      "# handler judge: mcp local tool assess",
      "! [reboot] action 'nobody' is neither ack, block, ask nor a configured handler",
    ]);
  });
});

// k26, the form is the test writer's choice (the card names none): each rule line ends in
// `  (from <path>)`, the file the rule that applies comes from.
describe("rules: where a rule comes from (k26)", () => {
  test("a rule replaced by the local file shows the local file, the others their own", async () => {
    const ctx = context();
    const user = writeConfig(ctx, { rules: [RULES[0], RULES[1]] }, "user");
    const project = writeConfig(ctx, { rules: [RULES[2]] });
    const local = writeConfig(ctx, { rules: [{ ...RULES[1], why: "Replaced locally." }] }, "local");
    const lines = (await cli(["rules"], ctx)).out.split("\n");
    const of = (id: string) => lines.find((l) => l.startsWith(`${id} `))!;
    expect(of("zfs-destroy")).toEndWith(`  (from ${user})`);
    expect(of("rm-rf-root")).toEndWith(`  (from ${project})`);
    expect(of("reboot")).toContain("Replaced locally.");
    expect(of("reboot")).toEndWith(`  (from ${local})`);
    expect(of("reboot")).not.toContain(user);
  });
});

describe("unknown rule keys (k19)", () => {
  const typo = { id: "b1", pattern: "MARKB", why: "x", actoin: "block" };

  test("rules marks the key like a bad action", async () => {
    const r = await cli(["rules"], withRules([typo]));
    expect(r.code).toBe(0);
    expect(r.out.split("\n")).toContain("! [b1] unknown key 'actoin'");
  });

  test("selftest prints it in its own style (no '!') and exits 1", async () => {
    const r = await cli(["selftest"], withRules([typo]));
    expect(r.code).toBe(1);
    expect(r.out.split("\n")).toContain("[b1] unknown key 'actoin'");
  });

  test("the rule still loads and its other fields apply", async () => {
    const r = await cli(["check", "echo MARKB"], withRules([typo]));
    expect(r.code).toBe(0);
    expect(r.out).toStartWith("deny  (rules: b1");
  });

  test("every known key (and the old 'level') is no unknown key", async () => {
    const ok = { id: "k1", level: "think", pattern: "P", commands: ["git push"], unless: "U", why: "x", check: "c", examples: { hit: ["P"], miss: ["Q"] } };
    const full = { id: "k2", action: "ack", pattern: "P", why: "x" };
    const r = await cli(["rules"], withRules([ok, full]));
    expect(r.out).not.toContain("unknown key");
  });
});

describe("selftest", () => {
  test("the starter rules in examples/ hold", async () => {
    const r = await cli(["selftest"], context(), { THINKTWICE_CONFIG: EXAMPLES });
    expect(r).toEqual({ code: 0, out: "thinktwice: 11 rules, all examples hold", err: "" });
  });

  test("a failing example, a rule without one, a problem", async () => {
    const ctx = withRules([{ ...RULES[0], examples: { hit: ["zpool status"] } }, { ...RULES[1], action: "nobody" }]);
    const r = await cli(["selftest"], ctx);
    expect(r.code).toBe(1);
    expect(r.out.split("\n")).toEqual([
      "[zfs-destroy] should match, does not: zpool status",
      "[reboot] action 'nobody' is neither ack, block, ask nor a configured handler",
      "no 'hit' example: reboot",
    ]);
  });
});

describe("init", () => {
  test("writes the starter rules into the project, once", async () => {
    const ctx = context();
    const target = join(ctx.project, ".claude", "thinktwice.json");
    const r = await cli(["init"], ctx);
    expect(r.code).toBe(0);
    expect(r.out).toStartWith(`wrote ${target}`);
    expect(readFileSync(target, "utf8")).toBe(readFileSync(EXAMPLES, "utf8"));
    const again = await cli(["init"], ctx);
    expect(again.code).toBe(1);
    expect(again.err).toBe(`thinktwice: ${target} exists, left as it is`);
    expect((await cli(["selftest"], ctx)).code).toBe(0);
  });

  test("--user writes into the Claude directory, CLAUDE_CONFIG_DIR included", async () => {
    const ctx = context();
    expect((await cli(["init", "--user"], ctx)).out).toStartWith(`wrote ${join(ctx.home, ".claude", "thinktwice.json")}`);
    const dir = join(tmp(), "claude");
    const r = await cli(["init", "--user"], context(), { CLAUDE_CONFIG_DIR: dir });
    expect(r.out).toStartWith(`wrote ${join(dir, "thinktwice.json")}`);
  });
});

describe("log", () => {
  test("the last entries, -n picks how many, broken lines are passed over", async () => {
    const ctx = context();
    const entry = (n: number, extra: Record<string, unknown> = {}) =>
      JSON.stringify({ ts: `2026-12-01T10:00:0${n}.000Z`, event: "denied", rules: ["reboot"], acks: {}, command: `reboot ${n}`, ...extra });
    writeFileSync(
      ctx.env.THINKTWICE_LOG!,
      [entry(1), "{broken", entry(2, { event: "acked", rules: ["a", "b"], acks: { a: "approved by the user" }, command: "# ack:a approved by the user\nreboot 2" })].join("\n") + "\n",
    );
    const all = await cli(["log"], ctx);
    expect(all.out.split("\n")).toEqual([
      "2026-12-01T10:00:01.000Z  denied   reboot",
      "    reboot 1",
      "2026-12-01T10:00:02.000Z  acked    a,b  [a: approved by the user]",
      "    reboot 2",
    ]);
    expect((await cli(["log", "-n", "1"], ctx)).out).toBe(all.out.split("\n").slice(2).join("\n"));
  });

  // k26: a refusal by a block rule is told apart from a missing acknowledgement. The choice (the
  // card names none): the event is `blocked` instead of `denied`; `denied` stays for the rest.
  test("a `blocked` event is shown as it is, an old `denied` line still reads", async () => {
    const ctx = context();
    const entry = (n: number, event: string, rules: string[]) =>
      JSON.stringify({ ts: `2026-12-01T10:00:0${n}.000Z`, event, rules, acks: {}, command: `cmd ${n}` });
    writeFileSync(ctx.env.THINKTWICE_LOG!, [entry(1, "denied", ["reboot"]), entry(2, "blocked", ["rm-rf-root"])].join("\n") + "\n");
    expect((await cli(["log"], ctx)).out.split("\n")).toEqual([
      "2026-12-01T10:00:01.000Z  denied   reboot",
      "    cmd 1",
      "2026-12-01T10:00:02.000Z  blocked  rm-rf-root",
      "    cmd 2",
    ]);
  });

  // k20: the command shows its first line (after the ack lines), not the last, and says how many lines follow.
  test("a multi-line command: first line cut at 160 characters, then (+1 line) or (+N lines)", async () => {
    const ctx = context();
    const entry = (command: string) =>
      JSON.stringify({ ts: "2026-12-01T10:00:00.000Z", event: "denied", rules: ["reboot"], acks: {}, command });
    const long = "x".repeat(200);
    writeFileSync(
      ctx.env.THINKTWICE_LOG!,
      [
        entry("cat <<'EOF' > notes.md\nline two\nEOF"),
        entry("# ack:a approved by the user\n# ack:b approved by the user\nreboot now\nsecond"),
        entry(`${long}\nb`),
        entry("reboot one line"),
      ].join("\n") + "\n",
    );
    const lines = (await cli(["log"], ctx)).out.split("\n").filter((l) => l.startsWith("    "));
    expect(lines).toEqual([
      "    cat <<'EOF' > notes.md (+2 lines)",
      "    reboot now (+1 line)",
      `    ${"x".repeat(160)} (+1 line)`,
      "    reboot one line",
    ]);
  });

  test("no log yet", async () => {
    expect(await cli(["log"])).toEqual({ code: 0, out: "", err: "" });
  });
});

describe("run from a subfolder of a git repository", () => {
  function repo() {
    const ctx = context();
    const root = tree({ ".git/": "", ".claude/thinktwice.json": JSON.stringify({ rules: RULES }), "sub/deeper/": "" }, join(ctx.home, "..", "repo"));
    return { ctx, sub: join(root, "sub", "deeper") };
  }

  test("rules lists the repository's rules", async () => {
    const { ctx, sub } = repo();
    const r = await cli(["rules"], { ...ctx, project: sub });
    expect(r.err).not.toContain("no configuration");
    expect(r.code).toBe(0);
    expect(r.out).toContain("zfs-destroy");
  });

  test("check stops a command the repository's rules match", async () => {
    const { ctx, sub } = repo();
    const r = await cli(["check", "zfs destroy tank/old"], { ...ctx, project: sub });
    expect(r.err).not.toContain("no configuration");
    expect(r.out).toStartWith("deny  (rules: zfs-destroy)");
  });
});

// k30: selftest and rules warn about patterns of quadratic or exponential run time.
describe("slow patterns (k30)", () => {
  const rule = (pattern: string, extra: Record<string, unknown> = {}) => ({
    id: "slow",
    pattern,
    why: "a rule for the test",
    examples: { hit: ["a$"], miss: ["b"] },
    ...extra,
  });

  test("selftest and rules print one `!` line per pattern, with the way out, and exit 1", async () => {
    const ctx = withRules([rule("(a+)+$", { examples: { hit: ["aa"], miss: ["b"] } })]);
    for (const sub of ["selftest", "rules"]) {
      const r = await cli([sub], ctx);
      expect(r.code).toBe(1);
      const lines = `${r.out}\n${r.err}`.split("\n").filter((l) => l.includes("quadratic or exponential"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/^!? ?\[slow\] pattern may run in quadratic or exponential time: /);
      expect(lines[0]).toContain("(a+)+$");
      expect(lines[0]).toContain("{0,256}");
    }
  });

  test("the `unless` is checked too", async () => {
    const ctx = withRules([{ id: "u", pattern: "reboot", unless: "(\\w+\\s?)*$", why: "a rule for the test" }]);
    const r = await cli(["selftest"], ctx);
    expect(r.code).toBe(1);
    expect(r.out).toContain("[u] pattern may run in quadratic or exponential time");
  });

  test("a bounded repeat is fine", async () => {
    const ctx = withRules([rule("(\\w{1,20}\\s?){0,8}x", { examples: { hit: ["ab x"] } })]);
    expect((await cli(["selftest"], ctx)).code).toBe(0);
  });

  test("the starter rules and `commands` rules give no warning", async () => {
    const r = await cli(["selftest"], context(), { THINKTWICE_CONFIG: EXAMPLES });
    expect(r.code).toBe(0);
    expect(`${r.out}${r.err}`).not.toContain("quadratic");
    const ctx = withRules([{ id: "c", commands: ["git push", "docker compose down"], why: "a rule for the test", examples: { hit: ["git push"] } }]);
    expect((await cli(["selftest"], ctx)).code).toBe(0);
    const rules = await cli(["rules"], withRules());
    expect(`${rules.out}${rules.err}`).not.toContain("quadratic");
  });

  test("`init` writes starter rules that selftest passes without a warning", async () => {
    const ctx = context();
    await cli(["init"], ctx);
    const r = await cli(["selftest"], ctx);
    expect(r.code).toBe(0);
    expect(r.out).not.toContain("quadratic");
  });
});

describe("check --powershell (k42)", () => {
  const publish = [{ id: "publish", commands: ["git push"], why: "Leaves this machine." }];

  test("the command is checked as a PowerShell command", async () => {
    const ctx = withRules(publish);
    // k47: without --powershell the command is a Bash command, wide on Windows only
    const bash = (await cli(["check", "Git.exe Push"], ctx)).out;
    if (process.platform === "win32") expect(bash).toStartWith("deny  (rules: publish)");
    else expect(bash).toBe("allow  (rules: none)");
    const r = await cli(["check", "--powershell", "Git.exe Push"], ctx);
    expect([r.code, r.err]).toEqual([0, ""]);
    expect(r.out).toStartWith("deny  (rules: publish)");
  });

  test("a Bash heredoc is checked whole", async () => {
    const command = "cat > f <<'EOF'\nzfs destroy tank/old\nEOF";
    const ctx = withRules();
    expect((await cli(["check", command], ctx)).out).toBe("allow  (rules: none)");
    expect((await cli(["check", "--powershell", command], ctx)).out).toStartWith("deny  (rules: zfs-destroy)");
  });

  test("with --assess the handler is told the tool", async () => {
    const bodies: Record<string, unknown>[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        bodies.push((await req.json()) as Record<string, unknown>);
        return Response.json({ decision: "deny", reason: "no" });
      },
    });
    try {
      const ctx = withRules([{ ...RULES[1], action: "damage" }], {
        handlers: { damage: { type: "http", url: `http://127.0.0.1:${server.port}/`, cache: 0 } },
      });
      await cli(["check", "--assess", "--powershell", "reboot"], ctx);
      await cli(["check", "--assess", "reboot"], ctx);
      expect(bodies.map((b) => [b.tool, b.command])).toEqual([["PowerShell", "reboot"], ["Bash", "reboot"]]);
    } finally {
      server.stop(true);
    }
  });
});

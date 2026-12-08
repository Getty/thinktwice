import { beforeAll, describe, expect, test } from "bun:test";
import { realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";

import { ConfigError, checkUrl, compileHandler, configFiles, expandEnv, findProject, loadConfig, problems, stateDir } from "../src/config.ts";
import { RULES, assertNoGitAbove, context, tree, writeConfig } from "./lib/helper.ts";

describe("loadConfig", () => {
  test("no file: no configuration", () => {
    expect(loadConfig(context())).toBeUndefined();
  });

  test("user and project files merge; the project's rule and handler win by name", () => {
    const ctx = context();
    writeConfig(ctx, {
      handlers: { damage: { type: "http", url: "https://user.example/a" }, other: { type: "http", url: "https://user.example/o" } },
      rules: [RULES[0], { ...RULES[1], why: "from the user" }],
    }, "user");
    writeConfig(ctx, {
      action: "damage",
      handlers: { damage: { type: "http", url: "https://project.example/a", timeout: 500 } },
      rules: [{ ...RULES[1], why: "from the project" }, RULES[3]],
    });
    const cfg = loadConfig(ctx)!;
    expect(cfg.rules.map((r) => r.id)).toEqual(["zfs-destroy", "reboot", "rm-r"]);
    expect(cfg.rules[1]!.why).toBe("from the project");
    expect(cfg.handlers.damage!.url).toBe("https://project.example/a");
    expect(cfg.handlers.damage!.timeout).toBe(100);
    expect(Object.keys(cfg.handlers).sort()).toEqual(["damage", "other"]);
    expect(cfg.defaultAction).toBe("damage");
    expect(cfg.sources).toHaveLength(2);
    expect(problems(cfg)).toEqual([]);
  });

  test("THINKTWICE_CONFIG names the one file to read", () => {
    const ctx = context();
    const path = writeConfig(ctx, { rules: [RULES[0]] }, "user");
    writeConfig(ctx, { rules: [RULES[1]] });
    const cfg = loadConfig({ ...ctx, env: { ...ctx.env, THINKTWICE_CONFIG: path } })!;
    expect(cfg.rules.map((r) => r.id)).toEqual(["zfs-destroy"]);
  });

  test("the local file comes last: user, project, local; the later rule and handler win by name", () => {
    const ctx = context();
    writeConfig(ctx, {
      handlers: { damage: { type: "http", url: "https://user.example/a" } },
      rules: [RULES[0], { ...RULES[1], why: "from the user" }],
    }, "user");
    writeConfig(ctx, {
      action: "ack",
      handlers: { damage: { type: "http", url: "https://project.example/a" }, kept: { type: "http", url: "https://project.example/k" } },
      rules: [{ ...RULES[1], why: "from the project" }, RULES[3]],
    });
    const local = writeConfig(ctx, {
      action: "damage",
      handlers: { damage: { type: "http", url: "https://local.example/a" } },
      rules: [{ ...RULES[1], why: "from the local file" }, RULES[2]],
    }, "local");
    const cfg = loadConfig(ctx)!;
    expect(cfg.rules.map((r) => r.id)).toEqual(["zfs-destroy", "rm-r", "reboot", "rm-rf-root"]);
    expect(cfg.rules.find((r) => r.id === "reboot")!.why).toBe("from the local file");
    expect(cfg.handlers.damage!.url).toBe("https://local.example/a");
    expect(Object.keys(cfg.handlers).sort()).toEqual(["damage", "kept"]);
    expect(cfg.defaultAction).toBe("damage");
    expect(cfg.sources).toHaveLength(3);
    expect(cfg.sources[2]).toBe(local);
    expect(problems(cfg)).toEqual([]);
  });

  test("the local file alone is read", () => {
    const ctx = context();
    const local = writeConfig(ctx, { rules: [RULES[0]] }, "local");
    const cfg = loadConfig(ctx)!;
    expect(cfg).toBeDefined();
    expect(cfg.rules.map((r) => r.id)).toEqual(["zfs-destroy"]);
    expect(cfg.sources).toEqual([local]);
  });

  test("a local file without an action keeps the earlier default", () => {
    const ctx = context();
    writeConfig(ctx, { action: "block", rules: [RULES[0]] });
    writeConfig(ctx, { rules: [RULES[1]] }, "local");
    const cfg = loadConfig(ctx)!;
    expect(cfg.rules.map((r) => r.id)).toEqual(["zfs-destroy", "reboot"]);
    expect(cfg.defaultAction).toBe("block");
  });

  test("THINKTWICE_CONFIG ignores the local file", () => {
    const ctx = context();
    const path = writeConfig(ctx, { rules: [RULES[0]] }, "user");
    writeConfig(ctx, { rules: [RULES[1]] });
    writeConfig(ctx, { rules: [RULES[2]] }, "local");
    const cfg = loadConfig({ ...ctx, env: { ...ctx.env, THINKTWICE_CONFIG: path } })!;
    expect(cfg.rules.map((r) => r.id)).toEqual(["zfs-destroy"]);
    expect(cfg.sources).toEqual([path]);
  });

  test("a valid configuration has nothing broken", () => {
    const ctx = context();
    writeConfig(ctx, { rules: [RULES[0]] });
    expect(loadConfig(ctx)!.broken).toEqual([]);
  });

  test("a broken local file is skipped and reported; the valid files still count", () => {
    const ctx = context();
    const user = writeConfig(ctx, { rules: [RULES[0]] }, "user");
    const project = writeConfig(ctx, { rules: [RULES[1]] });
    const local = writeConfig(ctx, "{broken", "local");
    const cfg = loadConfig(ctx)!;
    expect(cfg.rules.map((r) => r.id)).toEqual(["zfs-destroy", "reboot"]);
    expect(cfg.sources).toEqual([user, project]);
    expect(cfg.broken).toHaveLength(1);
    expect(cfg.broken[0]!.path).toBe(local);
    expect(cfg.broken[0]!.error.length).toBeGreaterThan(0);
  });

  test("a broken file is skipped whole: no rule, handler or action of it, not even the valid ones", () => {
    const ctx = context();
    const user = writeConfig(ctx, { action: "block", handlers: { keep: { type: "http", url: "https://user.example/k" } }, rules: [RULES[0]] }, "user");
    const project = writeConfig(ctx, {
      action: "damage",
      handlers: { damage: { type: "http", url: "https://project.example/a" } },
      // the first rule is fine, the second has no 'why'
      rules: [RULES[1], { id: "x" }],
    });
    const cfg = loadConfig(ctx)!;
    expect(cfg.rules.map((r) => r.id)).toEqual(["zfs-destroy"]);
    expect(Object.keys(cfg.handlers)).toEqual(["keep"]);
    expect(cfg.defaultAction).toBe("block");
    expect(cfg.sources).toEqual([user]);
    expect(cfg.broken).toEqual([{ path: project, error: expect.stringContaining("needs a 'why'") }]);
  });

  test("a broken file does not replace a rule of the same name from a valid file", () => {
    const ctx = context();
    writeConfig(ctx, { rules: [{ ...RULES[1], why: "from the user" }] }, "user");
    writeConfig(ctx, { rules: [{ ...RULES[1], why: "from the project" }, { id: "x" }] });
    const cfg = loadConfig(ctx)!;
    expect(cfg.rules.map((r) => [r.id, r.why])).toEqual([["reboot", "from the user"]]);
  });

  test("every broken file is reported, in reading order", () => {
    const ctx = context();
    const user = writeConfig(ctx, "[]", "user");
    const project = writeConfig(ctx, "{broken");
    const local = writeConfig(ctx, { rules: [{ id: "x" }] }, "local");
    const cfg = loadConfig(ctx)!;
    expect(cfg.broken.map((b) => b.path)).toEqual([user, project, local]);
  });

  test("only broken files: a configuration without rules, not undefined", () => {
    const ctx = context();
    const path = writeConfig(ctx, "{broken");
    const cfg = loadConfig(ctx);
    expect(cfg).toBeDefined();
    expect(cfg!.rules).toEqual([]);
    expect(cfg!.sources).toEqual([]);
    expect(cfg!.broken.map((b) => b.path)).toEqual([path]);
  });

  test("THINKTWICE_CONFIG naming a broken file: reported, no rules", () => {
    const ctx = context();
    const path = writeConfig(ctx, { rules: [{ id: "x" }] }, "user");
    writeConfig(ctx, { rules: [RULES[1]] });
    const cfg = loadConfig({ ...ctx, env: { ...ctx.env, THINKTWICE_CONFIG: path } })!;
    expect(cfg.rules).toEqual([]);
    expect(cfg.sources).toEqual([]);
    expect(cfg.broken).toEqual([{ path, error: expect.stringContaining("needs a 'why'") }]);
  });

  test("THINKTWICE_ON_FAILURE=closed: a broken file throws a ConfigError naming path and cause", () => {
    const ctx = context();
    writeConfig(ctx, { rules: [RULES[0]] });
    const local = writeConfig(ctx, { rules: [{ id: "x" }] }, "local");
    const closed = { ...ctx, env: { ...ctx.env, THINKTWICE_ON_FAILURE: "closed" } };
    expect(() => loadConfig(closed)).toThrow(ConfigError);
    expect(() => loadConfig(closed)).toThrow(`${local}: rule 'x' needs a 'why'`);
  });

  test.each([
    ["{broken", "JSON"],
    [[], "top level"],
    [{ rules: [RULES[0], RULES[0]] }, "appears twice"],
    [{ rules: {} }, "'rules' is a list"],
    [{ rules: [{ id: "x", pattern: "(", why: "w" }] }, "bad regex"],
    [{ handlers: { ack: { type: "http", url: "https://x.example" } } }, "reserved"],
    [{ handlers: { h: { type: "http", url: "http://x.example" } } }, "loopback"],
    [{ handlers: { h: { type: "mcp", tool: "t" } } }, "exactly one of"],
    [{ handlers: { h: { type: "mcp", server: "a", url: "https://x.example", tool: "t" } } }, "exactly one of"],
    [{ handlers: { h: { type: "ftp" } } }, "type must be"],
    [{ handlers: { h: { type: "http", url: "https://x.example", onError: "shrug" } } }, "onError"],
    [{ handlers: { h: { type: "http", url: "https://x.example", timeout: "5" } } }, "seconds"],
  ])("a file with %j is reported as broken, not thrown", (data, message) => {
    const ctx = context();
    const path = writeConfig(ctx, data);
    const cfg = loadConfig(ctx)!;
    expect(cfg.rules).toEqual([]);
    expect(cfg.broken).toHaveLength(1);
    expect(cfg.broken[0]!.path).toBe(path);
    expect(cfg.broken[0]!.error).toContain(message as string);
    expect(cfg.broken[0]!.error.length).toBeGreaterThan(0);
    // closed keeps the old behavior
    expect(() => loadConfig({ ...ctx, env: { ...ctx.env, THINKTWICE_ON_FAILURE: "closed" } })).toThrow(path);
  });

  test("a rule whose action is no handler is a problem", () => {
    const ctx = context();
    writeConfig(ctx, { rules: [{ ...RULES[1], action: "nobody" }] });
    expect(problems(loadConfig(ctx)!)).toEqual(["[reboot] action 'nobody' is neither ack, block, ask nor a configured handler"]);
  });
});

describe("handlers", () => {
  test("defaults", () => {
    const h = compileHandler("h", { type: "http", url: "https://x.example/a" });
    expect([h.timeout, h.cache, h.onError, h.mayAllow]).toEqual([20, 900, "ack", false]);
  });

  test("http is for loopback only", () => {
    for (const url of ["https://x.example/a", "http://localhost:8080/a", "http://127.0.0.1/a", "http://[::1]:9/a"]) {
      expect(checkUrl(url)).toBe(url);
    }
    for (const url of ["http://x.example/a", "ftp://x.example", "x.example", "http://127.0.0.1.evil.example/"]) {
      expect(() => checkUrl(url)).toThrow();
    }
  });

  test("${VAR} and ${VAR:-default}", () => {
    expect(expandEnv("Bearer ${TOKEN}", { TOKEN: "abc" })).toBe("Bearer abc");
    expect(expandEnv("${HOST:-localhost}:1", {})).toBe("localhost:1");
    expect(() => expandEnv("${TOKEN}", {})).toThrow("TOKEN is not set");
  });
});

describe("findProject", () => {
  const cfg = JSON.stringify({ rules: [RULES[0]] });
  beforeAll(assertNoGitAbove);

  test("a subfolder of a git repository finds the repository's file", () => {
    const base = tree({ ".git/": "", ".claude/thinktwice.json": cfg, "sub/deeper/": "" });
    expect(findProject(join(base, "sub", "deeper"))).toBe(base);
  });

  test("the git root is the limit: a file above it is not found", () => {
    const base = tree({ ".claude/thinktwice.json": cfg, "repo/.git/": "", "repo/sub/": "" });
    expect(findProject(join(base, "repo", "sub"))).toBe(join(base, "repo", "sub"));
  });

  test(".git as a file (worktree, submodule) is a git root too", () => {
    const base = tree({ ".claude/thinktwice.json": cfg, "wt/.git": "gitdir: /elsewhere", "wt/sub/": "" });
    expect(findProject(join(base, "wt", "sub"))).toBe(join(base, "wt", "sub"));
    const inside = tree({ "wt/.git": "gitdir: /elsewhere", "wt/.claude/thinktwice.json": cfg, "wt/sub/": "" });
    expect(findProject(join(inside, "wt", "sub"))).toBe(join(inside, "wt"));
  });

  test("no git root: only the start folder, a file in a parent is not found", () => {
    const base = tree({ ".claude/thinktwice.json": cfg, "sub/": "" });
    expect(findProject(join(base, "sub"))).toBe(join(base, "sub"));
  });

  test("no git root: a file in the start folder is the project", () => {
    const base = tree({ "sub/.claude/thinktwice.json": cfg });
    expect(findProject(join(base, "sub"))).toBe(join(base, "sub"));
  });

  test("the nearest folder wins, the levels are not merged", () => {
    const base = tree({ ".git/": "", ".claude/thinktwice.json": cfg, "sub/.claude/thinktwice.json": cfg, "sub/deeper/": "" });
    expect(findProject(join(base, "sub", "deeper"))).toBe(join(base, "sub"));
  });

  test("thinktwice.local.json alone is enough to find the folder", () => {
    const base = tree({ ".git/": "", ".claude/thinktwice.local.json": cfg, "sub/deeper/": "" });
    expect(findProject(join(base, "sub", "deeper"))).toBe(base);
  });

  test("a git repository without any file: the start folder", () => {
    const base = tree({ ".git/": "", "sub/deeper/": "" });
    expect(findProject(join(base, "sub", "deeper"))).toBe(join(base, "sub", "deeper"));
  });

  test("a symlink out of a repository: the repository over the link's path does not count", () => {
    const outer = tree({ ".git/": "", ".claude/thinktwice.json": cfg });
    const norepo = tree({ "x/": "" });
    symlinkSync(join(norepo, "x"), join(outer, "l"));
    expect(findProject(join(outer, "l"))).toBe(join(outer, "l"));
  });

  test("a symlink into a repository: the real repository's file is found, its real folder named", () => {
    const repo = tree({ ".git/": "", ".claude/thinktwice.json": cfg, "sub/": "" });
    const elsewhere = tree({});
    symlinkSync(join(repo, "sub"), join(elsewhere, "link"));
    expect(findProject(join(elsewhere, "link"))).toBe(realpathSync(repo));
  });

  test.skipIf(process.getuid === undefined)("a .git of another user is no git root: the start folder", () => {
    const base = tree({ ".git/": "", ".claude/thinktwice.json": cfg, "sub/": "" });
    expect(findProject(join(base, "sub"), process.getuid!())).toBe(base);
    expect(findProject(join(base, "sub"), process.getuid!() + 1)).toBe(join(base, "sub"));
  });

  test("a start that is a file (ENOTDIR) or a symlink loop (ELOOP) does not throw: the start as given", () => {
    const base = tree({ "file": "x" });
    symlinkSync(join(base, "a"), join(base, "b"));
    symlinkSync(join(base, "b"), join(base, "a"));
    expect(findProject(join(base, "file"))).toBe(join(base, "file"));
    expect(findProject(join(base, "a"))).toBe(join(base, "a"));
  });

  test("loadConfig reads the file of the folder findProject names", () => {
    const base = tree({ ".git/": "", ".claude/thinktwice.json": cfg, "home/.claude/": "", "sub/deeper/": "" });
    const ctx = { ...context(), home: join(base, "home"), project: findProject(join(base, "sub", "deeper")) };
    ctx.env = { ...ctx.env, HOME: ctx.home };
    expect(loadConfig(ctx)!.rules.map((r) => r.id)).toEqual(["zfs-destroy"]);
  });
});

describe("configFiles", () => {
  test("the git root is HOME: the user file is the project file, listed once", () => {
    const home = tree({ ".git/": "", ".claude/thinktwice.json": JSON.stringify({ rules: [RULES[0]] }), "sub/": "" });
    const ctx = { ...context(), home, project: findProject(join(home, "sub")) };
    ctx.env = { ...ctx.env, HOME: home };
    const files = configFiles(ctx);
    expect(files.filter((f) => f === join(home, ".claude", "thinktwice.json"))).toHaveLength(1);
    expect(new Set(files).size).toBe(files.length);
    expect(loadConfig(ctx)!.sources).toHaveLength(1);
  });
});

describe("stateDir", () => {
  const home = join("h", "user");
  test("THINKTWICE_STATE wins on every platform", () => {
    expect(stateDir({ home, env: { THINKTWICE_STATE: "s", LOCALAPPDATA: "l", XDG_STATE_HOME: "x" } })).toBe("s");
  });

  test.skipIf(process.platform === "win32")("elsewhere: XDG_STATE_HOME, else ~/.local/state; LOCALAPPDATA is ignored", () => {
    expect(stateDir({ home, env: { XDG_STATE_HOME: "x", LOCALAPPDATA: "l" } })).toBe(join("x", "thinktwice"));
    expect(stateDir({ home, env: { LOCALAPPDATA: "l" } })).toBe(join(home, ".local", "state", "thinktwice"));
  });

  test.skipIf(process.platform !== "win32")("Windows: LOCALAPPDATA\\thinktwice, else the same fallback as elsewhere (Windows only)", () => {
    expect(stateDir({ home, env: { LOCALAPPDATA: "C:\\L", XDG_STATE_HOME: "x" } })).toBe(join("C:\\L", "thinktwice"));
    expect(stateDir({ home, env: {} })).toBe(join(home, ".local", "state", "thinktwice"));
  });
});

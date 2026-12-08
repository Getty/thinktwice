import { describe, expect, test } from "bun:test";

import { ConfigError, checkUrl, compileHandler, expandEnv, loadConfig, problems } from "../src/config.ts";
import { RULES, context, writeConfig } from "./lib/helper.ts";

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

  test("a broken local file throws a ConfigError naming its path", () => {
    const ctx = context();
    writeConfig(ctx, { rules: [RULES[0]] });
    const local = writeConfig(ctx, "{broken", "local");
    expect(() => loadConfig(ctx)).toThrow(local);
    expect(() => loadConfig(ctx)).toThrow(ConfigError);
  });

  test.each([
    ["{broken", "thinktwice.json"],
    [[], "top level"],
    [{ rules: [RULES[0], RULES[0]] }, "appears twice"],
    [{ rules: {} }, "'rules' is a list"],
    [{ handlers: { ack: { type: "http", url: "https://x.example" } } }, "reserved"],
    [{ handlers: { h: { type: "http", url: "http://x.example" } } }, "loopback"],
    [{ handlers: { h: { type: "mcp", tool: "t" } } }, "exactly one of"],
    [{ handlers: { h: { type: "mcp", server: "a", url: "https://x.example", tool: "t" } } }, "exactly one of"],
    [{ handlers: { h: { type: "ftp" } } }, "type must be"],
    [{ handlers: { h: { type: "http", url: "https://x.example", onError: "shrug" } } }, "onError"],
    [{ handlers: { h: { type: "http", url: "https://x.example", timeout: "5" } } }, "seconds"],
  ])("rejects %j", (data, message) => {
    const ctx = context();
    writeConfig(ctx, data);
    expect(() => loadConfig(ctx)).toThrow(message as string);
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

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { VERSION } from "../src/version.ts";

const ROOT = dirname(import.meta.dir);
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string };

test("src/version.ts is package.json's version", () => {
  expect(VERSION).toBe(pkg.version);
});

test("the plugin manifest names no other version", () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, ".claude-plugin", "plugin.json"), "utf8")) as { version?: string };
  if (manifest.version !== undefined) expect(manifest.version).toBe(pkg.version);
});

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatRules, loadRulesConfig, ruleConfigPaths } from "../src/rule-config.ts";

const roots: string[] = [];
after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

function root() {
  const dir = mkdtempSync(join(tmpdir(), "behavior-fix-rules-"));
  roots.push(dir);
  return dir;
}

test("loads optional global and project rule files", () => {
  const base = root();
  const agentDir = join(base, "agent");
  const cwd = join(base, "work");
  mkdirSync(join(agentDir, "behavior-fix-settings"), { recursive: true });
  mkdirSync(join(cwd, ".pi-behavior-fix"), { recursive: true });
  writeFileSync(join(agentDir, "behavior-fix-settings", "rules.md"), "\ufeff  全局提示：先确认假设。 \n");
  writeFileSync(join(cwd, ".pi-behavior-fix", "rules.md"), "项目提示：不要改数据库。\n");

  const config = loadRulesConfig(agentDir, cwd);
  assert.equal(config.global, "全局提示：先确认假设。");
  assert.equal(config.project, "项目提示：不要改数据库。");
  assert.deepEqual(config.issues, []);
  assert.deepEqual(config.paths, ruleConfigPaths(agentDir, cwd));
  assert.equal(formatRules("", config), "规则优先级：用户当前直接、明确的请求 > 项目规则 > 全局规则。\n\n【全局规则】\n全局提示：先确认假设。\n\n【项目规则】\n项目提示：不要改数据库。");
});

test("missing files produce no rules and oversized files are ignored with an issue", () => {
  const base = root();
  const agentDir = join(base, "agent");
  const cwd = join(base, "work");
  mkdirSync(join(cwd, ".pi-behavior-fix"), { recursive: true });
  writeFileSync(join(cwd, ".pi-behavior-fix", "rules.md"), "x".repeat(16 * 1024 + 1));

  const config = loadRulesConfig(agentDir, cwd);
  assert.equal(config.global, undefined);
  assert.equal(config.project, undefined);
  assert.equal(config.issues.length, 1);
  assert.match(config.issues[0], /项目规则超过 16384 字节上限/);
  assert.equal(formatRules("", config), "");
});

test("formatRules merges global context with configured rules and labels precedence", () => {
  const config = {
    paths: { global: "g", project: "p" },
    global: "GLOBAL_FILE",
    project: "PROJECT_FILE",
    issues: [],
  };
  assert.equal(formatRules("GLOBAL_CONTEXT", config), "规则优先级：用户当前直接、明确的请求 > 项目规则 > 全局规则。\n\n【全局规则】\nGLOBAL_CONTEXT\n\nGLOBAL_FILE\n\n【项目规则】\nPROJECT_FILE");
  assert.equal(formatRules("", { ...config, project: undefined, global: undefined }), "");
});

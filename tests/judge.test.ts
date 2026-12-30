import { test } from "node:test";
import assert from "node:assert/strict";
import { findingKey, judgeUserRequest } from "../src/judge.ts";

test("findingKey groups common categories and normalizes fallback rules", () => {
  assert.equal(findingKey({ rule: "首次调用工具前应先简述目标" }), "opening");
  assert.equal(findingKey({ rule: "进度反馈不足" }), "progress");
  assert.equal(findingKey({ rule: "编辑前先阅读文件" }), "editRead");
  assert.equal(findingKey({ rule: "  使用  git 前先确认 " }), "rule:使用 git 前先确认");
});

test("judgeUserRequest redacts secrets and truncates long prompts", () => {
  assert.equal(judgeUserRequest(" \n "), undefined);
  const text = judgeUserRequest("修复 bug\nAuthorization: Bearer abc123token\npassword=abc123\n普通说明");
  assert.ok(text);
  assert.match(text, /Authorization: \[REDACTED\]/);
  assert.doesNotMatch(text, /abc123token|password=abc123/);
  assert.match(text, /普通说明/);
  const long = judgeUserRequest("x".repeat(1000));
  assert.equal(long?.length, 801);
  assert.ok(long?.endsWith("…"));
});


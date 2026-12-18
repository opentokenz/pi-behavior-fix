import { after, test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DIRECTORY_RULE_FILE, DirectoryRuleStore } from "../src/directory-rules.ts";

const tempRoots: string[] = [];
after(() => { for (const root of tempRoots) rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "pi-behavior-file-test-"));
  tempRoots.push(root);
  const agent = join(root, "agent");
  const cwd = join(root, "project");
  mkdirSync(agent);
  mkdirSync(cwd);
  return { root, cwd, agent, path: join(cwd, DIRECTORY_RULE_FILE), rules: new DirectoryRuleStore(agent) };
}
const one = [{ id: "r-00000001", text: "synthetic directory rule" }];

test("confirmed content is shared by physical cwd, but a copied file stays untrusted", () => {
  const f = fixture();
  const snapshot = f.rules.update(f.cwd, () => one);
  const peer = new DirectoryRuleStore(f.agent);
  assert.deepEqual(peer.inspect(f.cwd).snapshot, snapshot);

  const clonedCwd = join(f.root, "cloned-project");
  const clonedFile = join(clonedCwd, DIRECTORY_RULE_FILE);
  mkdirSync(dirname(clonedFile), { recursive: true, mode: 0o700 });
  copyFileSync(f.path, clonedFile);
  assert.equal(peer.inspect(clonedCwd).pending, true);
  assert.equal(peer.inspect(clonedCwd).snapshot, undefined);

  const anotherAgent = join(f.root, "another-agent");
  mkdirSync(anotherAgent);
  assert.equal(new DirectoryRuleStore(anotherAgent).inspect(f.cwd).snapshot, undefined);
  if (process.getuid) {
    assert.equal(statSync(dirname(f.path)).mode & 0o777, 0o700);
    assert.equal(statSync(f.path).mode & 0o777, 0o600);
  }
});

test("manual invalid JSON, unconfirmed edits and an existing write lock are not overwritten", () => {
  const f = fixture();
  f.rules.update(f.cwd, () => one);
  writeFileSync(f.path, "{ invalid");
  assert.throws(() => f.rules.update(f.cwd), /不是有效 JSON/);
  assert.equal(readFileSync(f.path, "utf-8"), "{ invalid");

  const manual = JSON.stringify({ version: 1, rules: [] });
  writeFileSync(f.path, manual);
  assert.throws(() => f.rules.update(f.cwd, () => one), /尚未确认/);
  assert.equal(readFileSync(f.path, "utf-8"), manual);
  assert.deepEqual(f.rules.update(f.cwd).rules, []);
  assert.equal(readFileSync(f.path, "utf-8"), manual);

  const lock = join(dirname(f.path), ".rules.lock");
  writeFileSync(lock, "another writer");
  assert.throws(() => f.rules.update(f.cwd, () => one), /另一个 Pi/);
  assert.equal(readFileSync(lock, "utf-8"), "another writer");
  assert.equal(readFileSync(f.path, "utf-8"), manual);
});

test("rule file and rule directory symlinks are refused without touching targets", { skip: process.platform === "win32" }, () => {
  const f = fixture();
  const elsewhere = join(f.root, "elsewhere");
  mkdirSync(elsewhere, { mode: 0o700 });
  const foreign = join(elsewhere, "rules.json");
  writeFileSync(foreign, JSON.stringify({ version: 1, rules: one }));
  symlinkSync(elsewhere, dirname(f.path), "dir");
  assert.throws(() => f.rules.inspect(f.cwd), /不支持符号链接/);
  assert.throws(() => f.rules.update(f.cwd), /不支持符号链接/);

  rmSync(dirname(f.path));
  mkdirSync(dirname(f.path), { mode: 0o700 });
  symlinkSync(foreign, f.path, "file");
  assert.throws(() => f.rules.inspect(f.cwd), /不支持链接/);
  assert.throws(() => f.rules.update(f.cwd), /不支持链接/);
  assert.deepEqual(JSON.parse(readFileSync(foreign, "utf-8")).rules, one);
});

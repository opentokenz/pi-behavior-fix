import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DIRECTORY_RULE_FILE, DirectoryRuleStore, directoryRuleId } from "../src/directory-rules.ts";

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
const one = "synthetic directory rule";
const add = (text = one) => ({ operation: "add" as const, text });

test("confirmed Markdown is shared by physical cwd, but a copied Markdown file stays untrusted", () => {
  const f = fixture();
  const snapshot = f.rules.update(f.cwd, add());
  assert.equal(readFileSync(f.path, "utf-8"), "# 目录规则\n\n- synthetic directory rule\n");
  assert.deepEqual(snapshot.rules, [{ id: directoryRuleId(one), text: one }]);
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

test("Markdown edits preserve headings, blank lines and inline markup; reorder changes revision, not IDs", () => {
  const f = fixture();
  const text = "Read **source** before \x60edit\x60 — see [notes](notes.md).";
  const md = "# One\r\n\r\n- " + text + "\r\n\r\n## Two\r\n- Second\r\n";
  mkdirSync(dirname(f.path), { mode: 0o700 });
  writeFileSync(f.path, md);
  assert.equal(f.rules.inspect(f.cwd).snapshot, undefined);
  const first = f.rules.update(f.cwd);
  assert.deepEqual(first.rules.map(rule => rule.text), [text, "Second"]);
  assert.equal(readFileSync(f.path, "utf-8"), md);
  f.rules.update(f.cwd, add("Third"));
  assert.equal(readFileSync(f.path, "utf-8"), md + "- Third\r\n");
  f.rules.update(f.cwd, { operation: "drop", id: directoryRuleId("Third") });
  assert.equal(readFileSync(f.path, "utf-8"), md);

  writeFileSync(f.path, "# Reordered\n- Second\n- " + text + "\n");
  assert.equal(f.rules.inspect(f.cwd).snapshot, undefined);
  const reordered = f.rules.update(f.cwd);
  assert.notEqual(reordered.revision, first.revision);
  assert.deepEqual(reordered.rules, [...first.rules].reverse());
  writeFileSync(f.path, "# Reordered\n- Second (edited)\n- " + text + "\n");
  const edited = f.rules.update(f.cwd);
  assert.notEqual(edited.rules[0].id, reordered.rules[0].id);
  assert.equal(edited.rules[1].id, reordered.rules[1].id);
});

test("invalid Markdown, duplicates, unconfirmed edits and an existing write lock are not overwritten", () => {
  const f = fixture();
  f.rules.update(f.cwd, add());
  for (const [manual, error] of [["not a top-level list", /第 1 行无效/], ["- Repeat\n- Repeat\n", /第 2 行.*重复/]] as const) {
    writeFileSync(f.path, manual);
    assert.throws(() => f.rules.update(f.cwd), error);
    assert.equal(readFileSync(f.path, "utf-8"), manual);
  }
  const manual = "# intentionally empty\n";
  writeFileSync(f.path, manual);
  assert.throws(() => f.rules.update(f.cwd, add()), /尚未确认/);
  assert.equal(readFileSync(f.path, "utf-8"), manual);
  assert.deepEqual(f.rules.update(f.cwd).rules, []);
  assert.equal(readFileSync(f.path, "utf-8"), manual);

  const lock = join(dirname(f.path), ".rules.lock");
  writeFileSync(lock, "another writer");
  assert.throws(() => f.rules.update(f.cwd, add()), /另一个 Pi/);
  assert.equal(readFileSync(lock, "utf-8"), "another writer");
  assert.equal(readFileSync(f.path, "utf-8"), manual);
});

test("a numbered deletion backed by an old approved revision cannot delete after a peer reorders", () => {
  const f = fixture();
  f.rules.update(f.cwd, add("A"));
  const viewed = f.rules.update(f.cwd, add("B"));
  assert.ok(viewed.revision);
  const reordered = "- B\n- A\n";
  writeFileSync(f.path, reordered);
  const peer = new DirectoryRuleStore(f.agent);
  peer.update(f.cwd);
  assert.throws(() => f.rules.update(f.cwd, { operation: "drop", id: viewed.rules[0].id, expectedRevision: viewed.revision }), /列表已变化/);
  assert.equal(readFileSync(f.path, "utf-8"), reordered);
});

test("JSON rules are ignored even if previously trusted; deleting Markdown never falls back to JSON", () => {
  const f = fixture();
  mkdirSync(dirname(f.path), { mode: 0o700 });
  const legacyPath = join(dirname(f.path), "rules.json");
  const legacyRaw = '{"version":1,"rules":[{"id":"r-00000001","text":"obsolete directory JSON rule"}]}\n';
  writeFileSync(legacyPath, legacyRaw);

  const oldTrustDir = join(f.agent, "obsolete-directory-trust");
  mkdirSync(oldTrustDir, { mode: 0o700 });
  const digest = (value: string) => createHash("sha256").update(value).digest("hex");
  const oldTrustPath = join(oldTrustDir, digest(realpathSync(f.cwd)) + ".json");
  const oldTrust = JSON.stringify({ version: 1, digest: digest(JSON.stringify([{ id: directoryRuleId(one), text: one }])), revision: "00000000-0000-0000-0000-000000000001" });
  writeFileSync(oldTrustPath, oldTrust, { mode: 0o600 });
  assert.equal(f.rules.inspect(f.cwd).pending, false);
  assert.equal(f.rules.inspect(f.cwd).snapshot, undefined);

  writeFileSync(f.path, "- " + one + "\n");
  assert.equal(f.rules.inspect(f.cwd).pending, true);
  assert.equal(f.rules.inspect(f.cwd).snapshot, undefined);
  assert.notEqual(f.rules.update(f.cwd).revision, JSON.parse(oldTrust).revision);
  rmSync(f.path);
  assert.equal(f.rules.inspect(f.cwd).snapshot, undefined);
  assert.deepEqual(f.rules.update(f.cwd).rules, []);
  assert.deepEqual(f.rules.inspect(f.cwd).snapshot?.rules, []);
  assert.equal(readFileSync(legacyPath, "utf-8"), legacyRaw);
  assert.equal(readFileSync(oldTrustPath, "utf-8"), oldTrust);
});

test("rule file and rule directory symlinks are refused without touching targets", { skip: process.platform === "win32" }, () => {
  const f = fixture();
  const elsewhere = join(f.root, "elsewhere");
  mkdirSync(elsewhere, { mode: 0o700 });
  const foreign = join(elsewhere, "rules.md");
  const foreignRaw = "- " + one + "\n";
  writeFileSync(foreign, foreignRaw);
  symlinkSync(elsewhere, dirname(f.path), "dir");
  assert.throws(() => f.rules.inspect(f.cwd), /不支持符号链接/);
  assert.throws(() => f.rules.update(f.cwd), /不支持符号链接/);

  rmSync(dirname(f.path));
  mkdirSync(dirname(f.path), { mode: 0o700 });
  symlinkSync(foreign, f.path, "file");
  assert.throws(() => f.rules.inspect(f.cwd), /不支持链接/);
  assert.throws(() => f.rules.update(f.cwd), /不支持链接/);
  assert.equal(readFileSync(foreign, "utf-8"), foreignRaw);
});

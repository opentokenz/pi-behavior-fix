import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { observeBash, verificationResults } from "../src/bash-evidence.ts";
import { Observer } from "../src/observer.ts";
import { RepoResolver } from "../src/repositories.ts";

const roots: string[] = [];
function tempRoot() {
  const root = mkdtempSync(join(tmpdir(), "behavior-fix-repos-"));
  roots.push(root);
  return root;
}
after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

function gitRepo(path: string) {
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, ".git"), "gitdir: /tmp/fake-worktree\n");
}

test("repository resolution uses the nearest .git and keeps non-git directories lazy", () => {
  const root = tempRoot();
  const outer = join(root, "outer");
  const nested = join(outer, "packages", "nested");
  const plain = join(root, "plain");
  const projectA = join(plain, "projectA");
  const projectB = join(plain, "projectB");
  gitRepo(outer);
  gitRepo(nested);
  mkdirSync(join(plain, "sub"), { recursive: true });
  mkdirSync(projectA, { recursive: true });
  mkdirSync(projectB, { recursive: true });

  const resolver = new RepoResolver(plain);
  const outerInfo = resolver.file(join(outer, "src", "a.ts"));
  const nestedInfo = resolver.file(join(nested, "b.ts"));
  const plainInfo = resolver.file(join(plain, "sub", "c.ts"));
  const missing = new RepoResolver("/repo").file("a.ts");

  assert.equal(outerInfo.kind, "git");
  assert.equal(outerInfo.root, realpathSync(outer));
  assert.equal(nestedInfo.kind, "git");
  assert.equal(nestedInfo.root, realpathSync(nested));
  assert.notEqual(outerInfo.key, nestedInfo.key);
  assert.equal(plainInfo.kind, "non-git");
  assert.equal(plainInfo.root, realpathSync(join(plain, "sub")));
  assert.equal(plainInfo.key, resolver.file(join(plain, "sub", "other.ts")).key);
  assert.notEqual(plainInfo.key, resolver.file(join(plain, "other.ts")).key);
  assert.notEqual(
    resolver.file(join(projectA, "src.ts")).key,
    resolver.file(join(projectB, "src.ts")).key,
  );
  assert.equal(missing.kind, "non-git");
  assert.equal(missing.root, "/repo");
  assert.equal(missing.key, new RepoResolver("/repo").file("different.ts").key);
  assert.match(outerInfo.key, /^git:/);
  assert.match(plainInfo.key, /^dir:/);
});

test("bash repository parsing follows cd and --prefix without scanning directories", () => {
  const root = tempRoot();
  const repoA = join(root, "a");
  const nested = join(repoA, "nested");
  const repoB = join(root, "b");
  gitRepo(repoA);
  gitRepo(nested);
  gitRepo(repoB);
  const resolver = new RepoResolver(root);
  const a = resolver.directory(repoA);
  const inner = resolver.directory(nested);
  const b = resolver.directory(repoB);

  assert.equal(resolver.bash("cd a && npm test").primary.key, a.key);
  assert.equal(resolver.bash("npm --prefix a test").primary.key, a.key);
  assert.equal(resolver.bash("npm --prefix=a test").primary.key, a.key);
  assert.equal(resolver.bash("npm test --prefix a").primary.key, a.key);
  assert.equal(resolver.bash("cd a/nested && npm test").primary.key, inner.key);
  const touched = resolver.bash("cd a && cd ../b && cp x y.ts");
  assert.equal(touched.primary.key, b.key);
  assert.ok(touched.touched.some(repo => repo.key === a.key));
  assert.ok(touched.touched.some(repo => repo.key === b.key));
});

test("chained cd and npm --prefix verification commands are recognized", () => {
  const chained = observeBash("cd repo && npm test");
  assert.ok(chained.verification);
  assert.equal("direct" in chained.verification ? chained.verification.direct : "", "cd repo && npm test");
  const results = verificationResults(chained.verification, undefined, false);
  assert.deepEqual(results, [{ command: "cd repo && npm test", passed: true }]);

  const prefixed = observeBash("npm --prefix repo test");
  assert.ok(prefixed.verification);
  assert.equal("direct" in prefixed.verification ? prefixed.verification.direct : "", "npm --prefix repo test");
  const failed = verificationResults(prefixed.verification, undefined, true);
  assert.deepEqual(failed, [{ command: "npm --prefix repo test", passed: false }]);

  assert.equal(observeBash("cd repo && echo not-a-check").verification, undefined);
});

test("Observer keeps validation proof and invalidation isolated per repository", () => {
  const root = tempRoot();
  const repoA = join(root, "a");
  const repoB = join(root, "b");
  gitRepo(repoA);
  gitRepo(repoB);
  const id = { provider: "magpie", model: "flash", thinking: "max" };
  const observer = new Observer(id, root, new Set(["read", "edit", "write", "bash"]));
  let serial = 0;
  const run = (name: string, args: unknown, isError = false) => {
    const toolCallId = String(++serial);
    observer.toolStart({ toolCallId, toolName: name, args });
    observer.toolEnd({ toolCallId, toolName: name, isError, durationMs: 1, result: { content: [] } });
  };

  run("bash", { command: "cd a && npm test" });
  run("bash", { command: "cd b && npm test" });
  assert.deepEqual(observer.verificationSummary().active, { passed: 2, failed: 0 });
  assert.equal(observer.takeSignals().filter(signal => signal.type === "validation").length, 2);

  const aKey = new RepoResolver(root).directory(repoA).key;
  run("edit", { path: join(repoA, "src.ts") });
  const signals = observer.takeSignals();
  const invalidation = signals.find(signal => signal.type === "invalidated");
  assert.ok(invalidation && invalidation.type === "invalidated");
  assert.equal(invalidation.repo.key, aKey);
  assert.deepEqual(invalidation.commands, ["cd a && npm test"]);
  assert.deepEqual(observer.verificationSummary().active, { passed: 1, failed: 0 });

  run("edit", { path: join(repoB, "src.ts") });
  assert.deepEqual(observer.verificationSummary().active, { passed: 0, failed: 0 });
  assert.equal(observer.verificationSummary().invalidation?.cause, "mutation");
});

test("Observer invalidates non-git validation when editing through a symlinked path", () => {
  const root = tempRoot();
  mkdirSync(join(root, "sub"), { recursive: true });
  writeFileSync(join(root, "sub", "a.ts"), "export const a = 1;\n");
  const aliasParent = tempRoot();
  const alias = join(aliasParent, "alias");
  symlinkSync(root, alias);
  const observer = new Observer({ provider: "magpie", model: "flash", thinking: "max" }, root, new Set(["read", "edit", "write", "bash"]));
  let serial = 0;
  const run = (name: string, args: unknown, isError = false) => {
    const toolCallId = String(++serial);
    observer.toolStart({ toolCallId, toolName: name, args });
    observer.toolEnd({ toolCallId, toolName: name, isError, durationMs: 1, result: { content: [] } });
  };
  run("bash", { command: "npm test" });
  assert.equal(observer.verificationSummary().active.passed, 1);
  observer.takeSignals();
  run("edit", { path: join(alias, "sub", "a.ts") });
  const invalidation = observer.takeSignals().find(signal => signal.type === "invalidated");
  assert.ok(invalidation && invalidation.type === "invalidated");
  assert.deepEqual(invalidation.commands, ["npm test"]);
  assert.equal(observer.verificationSummary().active.passed, 0);
});

test("bash directory options include --chdir and attached -C forms", () => {
  const root = tempRoot();
  const repoA = join(root, "a");
  gitRepo(repoA);
  const resolver = new RepoResolver(root);
  const a = resolver.directory(repoA);
  for (const command of ["npm --chdir a test", "npm --chdir=a test", "npm -Ca test", "npm -C=a test"]) {
    const result = resolver.bash(command);
    assert.equal(result.primary.key, a.key);
    assert.deepEqual(result.touched.map(repo => repo.key), [a.key]);
  }
});

test("non-git file path tokens in bash do not poison later file repository roots", () => {
  const root = tempRoot();
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
  const resolver = new RepoResolver(root);
  resolver.bash("cat src/a.ts");
  const file = resolver.file(join(root, "src", "a.ts"));
  assert.equal(file.kind, "non-git");
  assert.equal(file.root, realpathSync(join(root, "src")));
  assert.equal(file.key, resolver.file(join(root, "src", "b.ts")).key);
});

test("standalone cargo fmt invalidates prior validation with a formatter signal", () => {
  const root = tempRoot();
  const observer = new Observer({ provider: "magpie", model: "flash", thinking: "max" }, root, new Set(["read", "edit", "write", "bash"]));
  let serial = 0;
  const run = (command: string) => {
    const toolCallId = String(++serial);
    observer.toolStart({ toolCallId, toolName: "bash", args: { command } });
    observer.toolEnd({ toolCallId, toolName: "bash", isError: false, durationMs: 1, result: { content: [] } });
  };
  run("npm test");
  assert.equal(observer.verificationSummary().active.passed, 1);
  observer.takeSignals();
  run("cargo fmt --all");
  const invalidation = observer.takeSignals().find(signal => signal.type === "invalidated");
  assert.ok(invalidation && invalidation.type === "invalidated");
  assert.equal(invalidation.cause, "formatter");
  assert.deepEqual(invalidation.commands, ["npm test"]);
  assert.equal(observer.verificationSummary().active.passed, 0);
});

test("Observer records non-git fixed and chained validation commands without a repository", () => {
  const root = tempRoot();
  const id = { provider: "magpie", model: "flash", thinking: "max" };
  const observer = new Observer(id, root, new Set(["read", "edit", "write", "bash"]));
  let serial = 0;
  const run = (name: string, args: unknown, isError = false) => {
    const toolCallId = String(++serial);
    observer.toolStart({ toolCallId, toolName: name, args });
    observer.toolEnd({ toolCallId, toolName: name, isError, durationMs: 1, result: { content: [] } });
  };
  run("bash", { command: "npm test" });
  assert.equal(observer.verificationSummary().active.passed, 1);
  run("edit", { path: "a.ts" });
  const invalidated = observer.takeSignals().find(signal => signal.type === "invalidated");
  assert.ok(invalidated && invalidated.type === "invalidated");
  assert.equal(invalidated.repo.kind, "non-git");
  assert.deepEqual(invalidated.commands, ["npm test"]);
});

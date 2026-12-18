import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SESSION_RULE_LIMIT, validRuleText, type SessionRule } from "./session-rules.ts";

export const DIRECTORY_RULE_FILE = ".pi-behavior-score/rules.json";
const RULE_DIR = ".pi-behavior-score";
const TRUST_DIR = "behavior-score-directory-trust";
const RULE_MAX_BYTES = 96 * 1024;
const owner = process.getuid?.();

function absent(error: unknown) { return (error as NodeJS.ErrnoException)?.code === "ENOENT"; }
function hash(text: string) { return createHash("sha256").update(text).digest("hex"); }

export type DirectoryRuleSnapshot = { rules: readonly SessionRule[]; revision?: string };
type Approval = { version: 1; digest: string; revision: string };

function privateDirectory(path: string, create: boolean) {
  if (create) {
    try { mkdirSync(path, { mode: 0o700 }); } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
    }
  }
  try {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (owner !== undefined && (stat.uid !== owner || (stat.mode & 0o077) !== 0))) {
      throw new Error("规则和信任目录必须是本人拥有的私有目录（macOS/Linux: 0700）；不支持符号链接。");
    }
    return stat;
  } catch (error) {
    if (absent(error)) return undefined;
    throw error;
  }
}

// Fixed filenames under verified private directories. Do not open a symlink, special file or multiply linked file.
function readPrivate(dir: string, filename: string, limit: number): string | undefined {
  const parent = privateDirectory(dir, false);
  if (!parent) return undefined;
  const path = join(dir, filename);
  let before;
  try { before = lstatSync(path); } catch (error) {
    if (absent(error)) return undefined;
    throw error;
  }
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 ||
      (owner !== undefined && (before.uid !== owner || (before.mode & 0o022) !== 0))) {
    throw new Error("规则或信任文件必须是本人拥有、不能由其他用户写入的普通文件；不支持链接。");
  }
  if (before.size > limit) throw new Error("规则或信任文件过大。");
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const current = fstatSync(fd);
    const currentParent = privateDirectory(dir, false);
    if (!current.isFile() || current.nlink !== 1 || current.ino !== before.ino || current.dev !== before.dev ||
        currentParent?.ino !== parent.ino || currentParent.dev !== parent.dev) {
      throw new Error("读取期间规则文件或目录发生变化，请重试。");
    }
    const buffer = Buffer.alloc(limit + 1);
    let size = 0;
    for (;;) {
      const count = readSync(fd, buffer, size, buffer.length - size, null);
      size += count;
      if (size > limit) throw new Error("规则或信任文件过大。");
      if (!count) break;
    }
    const end = fstatSync(fd);
    if (end.size !== current.size || end.mtimeMs !== current.mtimeMs) throw new Error("读取期间规则文件发生变化，请重试。");
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size));
  } finally {
    closeSync(fd);
  }
}

function parseRules(raw: string | undefined): SessionRule[] {
  if (raw === undefined) return [];
  let file: { version?: unknown; rules?: unknown } | null;
  try { file = JSON.parse(raw); } catch { throw new Error("rules.json 不是有效 JSON；原文件和已确认规则未修改。"); }
  if (file?.version !== 1 || !Array.isArray(file.rules) || file.rules.length > SESSION_RULE_LIMIT) {
    throw new Error("rules.json 须包含 version: 1 和有效的 rules 数组（至多 16 条）。");
  }
  const ids = new Set<string>();
  return file.rules.map(rule => {
    if (!rule || typeof rule.id !== "string" || !/^r-[0-9a-f]{8}$/.test(rule.id) || ids.has(rule.id) || !validRuleText(rule.text)) {
      throw new Error("规则 ID 须为唯一的 r- 加 8 位小写十六进制；正文须为 1–500 字符的单行文本。");
    }
    ids.add(rule.id);
    return { id: rule.id, text: rule.text.trim() };
  });
}

function readApproval(dir: string, name: string): Approval | undefined {
  const raw = readPrivate(dir, name, 4096);
  if (raw === undefined) return undefined;
  try {
    const value = JSON.parse(raw) as Partial<Approval> | null;
    if (value?.version === 1 && typeof value.digest === "string" && /^[0-9a-f]{64}$/.test(value.digest) &&
        typeof value.revision === "string" && /^[0-9a-f-]{36}$/.test(value.revision)) return value as Approval;
  } catch { /* corrupt records never authorize a rule */ }
  throw new Error("本机规则信任记录无效；未加载未经确认的内容。");
}

function atomicWrite(dir: string, filename: string, content: string, verify?: () => void) {
  const tmp = join(dir, ".tmp-" + randomUUID());
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  let renamed = false;
  try {
    try { writeFileSync(fd, content, "utf-8"); fsyncSync(fd); } finally { closeSync(fd); }
    verify?.();
    renameSync(tmp, join(dir, filename));
    renamed = true;
  } finally {
    if (!renamed) unlinkSync(tmp);
  }
}

export class DirectoryRuleStore {
  private readonly agentDir: string;
  constructor(agentDir: string) { this.agentDir = agentDir; }

  private paths(cwd: string) {
    const root = realpathSync(cwd);
    return { root, dir: join(root, RULE_DIR), trustDir: join(this.agentDir, TRUST_DIR), trustName: hash(root) + ".json" };
  }

  inspect(cwd: string): { snapshot?: DirectoryRuleSnapshot; pending?: boolean; knownRevision?: string } {
    const { dir, trustDir, trustName } = this.paths(cwd);
    const approval = readApproval(trustDir, trustName);
    const raw = readPrivate(dir, "rules.json", RULE_MAX_BYTES);
    if (!approval || raw === undefined) return { pending: raw !== undefined || !!approval, knownRevision: approval?.revision };
    const rules = parseRules(raw);
    if (hash(JSON.stringify(rules)) !== approval.digest) return { pending: true, knownRevision: approval.revision };
    return { snapshot: { rules, revision: approval.revision } };
  }

  // An explicit reload adopts the current file. Command mutations only build on previously approved disk content.
  update(cwd: string, change?: (rules: readonly SessionRule[]) => readonly SessionRule[]): DirectoryRuleSnapshot {
    const { dir, trustDir, trustName } = this.paths(cwd);
    privateDirectory(dir, true);
    privateDirectory(trustDir, true);
    const lock = join(dir, ".rules.lock");
    let lockFd: number;
    try { lockFd = openSync(lock, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600); } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "EEXIST") throw new Error("另一个 Pi 正在保存目录规则，稍等再试；不会覆盖它的更改。");
      throw error;
    }
    try {
      const previous = readPrivate(dir, "rules.json", RULE_MAX_BYTES);
      const rules = parseRules(previous);
      const old = readApproval(trustDir, trustName);
      const digest = hash(JSON.stringify(rules));
      const approved = !!old && previous !== undefined && old.digest === digest;
      if (change && !approved && (old || previous !== undefined)) {
        throw new Error("rules.json 有尚未确认的修改；核对文件后先运行 /score rules reload。");
      }
      const next = change ? change(rules) : rules;
      const nextDigest = hash(JSON.stringify(next));
      const checkDisk = (expected: string | undefined) => {
        if (readPrivate(dir, "rules.json", RULE_MAX_BYTES) !== expected) throw new Error("规则文件在保存时被其他程序编辑；原编辑未被覆盖，请重试。");
      };
      if (approved && nextDigest === digest) return { rules: next, revision: old.revision };
      const replacement = previous === undefined || change ? JSON.stringify({ version: 1, rules: next }, null, 2) + "\n" : previous;
      if (replacement !== previous) atomicWrite(dir, "rules.json", replacement, () => checkDisk(previous));
      const revision = randomUUID();
      atomicWrite(trustDir, trustName, JSON.stringify({ version: 1, digest: nextDigest, revision }) + "\n", () => checkDisk(replacement));
      return { rules: next, revision };
    } finally {
      closeSync(lockFd);
      unlinkSync(lock);
    }
  }
}

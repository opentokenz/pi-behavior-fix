import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SESSION_RULE_LIMIT, SESSION_RULE_TEXT_LIMIT, validRuleText, type SessionRule } from "./session-rules.ts";

const RULE_DIR = ".pi-behavior-fix";
const RULE_NAME = "rules.md";
export const DIRECTORY_RULE_FILE = `${RULE_DIR}/${RULE_NAME}`;
const TRUST_DIR = "behavior-fix-markdown-trust";
const RULE_MAX_BYTES = 96 * 1024;
const owner = process.getuid?.();

function absent(error: unknown) { return (error as NodeJS.ErrnoException)?.code === "ENOENT"; }
function hash(text: string) { return createHash("sha256").update(text).digest("hex"); }

export type DirectoryRuleSnapshot = { rules: readonly SessionRule[]; revision?: string };
type DirectoryRuleChange =
  | { operation: "add"; text: string }
  | { operation: "drop"; id: string; expectedRevision?: string };
type Approval = { version: 2; digest: string; revision: string };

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
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, size));
  } finally {
    closeSync(fd);
  }
}

export function directoryRuleId(text: string) {
  // Directory IDs are internal content anchors, never Markdown syntax.
  return "r-" + hash(text.trim()).slice(0, 16);
}

function parseRules(raw: string | undefined) {
  const lines = raw?.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const rules: SessionRule[] = [];
  const positions: number[] = [];
  const ids = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    const physicalLine = lines[i].replace(/\r?\n$/, "");
    const line = i === 0 ? physicalLine.replace(/^\ufeff/, "") : physicalLine;
    if (!line.trim() || /^#{1,6}(?:[ \t]|$)/.test(line)) continue;
    const text = line.startsWith("- ") ? line.slice(2).trim() : "";
    if (!validRuleText(text)) {
      throw new Error(`rules.md 第 ${i + 1} 行无效：每条规则须用顶层「- 」开头，正文为 1–${SESSION_RULE_TEXT_LIMIT} 字符的单行文本；也可使用标题和空行。`);
    }
    if (rules.length >= SESSION_RULE_LIMIT) throw new Error(`最多保留 ${SESSION_RULE_LIMIT} 条目录规则。`);
    const id = directoryRuleId(text);
    if (ids.has(id)) throw new Error(`rules.md 第 ${i + 1} 行与已有规则重复；请保留一条。`);
    ids.add(id);
    positions.push(i);
    rules.push({ id, text });
  }
  return { rules, positions, lines };
}

function readApproval(dir: string, name: string): Approval | undefined {
  const raw = readPrivate(dir, name, 4096);
  if (raw === undefined) return undefined;
  try {
    const value = JSON.parse(raw) as Partial<Approval> | null;
    if (value?.version === 2 && typeof value.digest === "string" && /^[0-9a-f]{64}$/.test(value.digest) &&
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
    const raw = readPrivate(dir, RULE_NAME, RULE_MAX_BYTES);
    if (!approval || raw === undefined) return { pending: raw !== undefined || !!approval, knownRevision: approval?.revision };
    const { rules } = parseRules(raw);
    if (hash(JSON.stringify(rules)) !== approval.digest) return { pending: true, knownRevision: approval.revision };
    return { snapshot: { rules, revision: approval.revision } };
  }

  // An explicit reload adopts Markdown. Mutations only build on previously approved disk content.
  update(cwd: string, change?: DirectoryRuleChange): DirectoryRuleSnapshot {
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
      const previous = readPrivate(dir, RULE_NAME, RULE_MAX_BYTES);
      const { rules, positions, lines } = parseRules(previous);
      const old = readApproval(trustDir, trustName);
      const digest = hash(JSON.stringify(rules));
      const approved = !!old && previous !== undefined && old.digest === digest;
      if (change && !approved && (old || previous !== undefined)) {
        throw new Error("rules.md 有尚未确认的修改；核对文件后先运行 /score rules reload。");
      }
      let replacement = previous ?? "# 目录规则\n";
      if (change?.operation === "add") {
        const text = change.text.trim();
        if (!validRuleText(text)) throw new Error(`规则须为 1–${SESSION_RULE_TEXT_LIMIT} 字符的单行文本。`);
        if (!rules.some(rule => rule.text === text)) {
          const eol = replacement.includes("\r\n") ? "\r\n" : "\n";
          const gap = previous === undefined || (replacement && !replacement.endsWith("\n")) ? eol : "";
          replacement += `${gap}- ${text}${eol}`;
        }
      } else if (change?.operation === "drop") {
        if (change.expectedRevision !== undefined && old?.revision !== change.expectedRevision) {
          throw new Error("目录规则列表已变化；先运行 /score rules 再按新序号撤销。");
        }
        const index = rules.findIndex(rule => rule.id === change.id);
        if (index === -1) throw new Error("没有找到此有效目录规则；用 /score rules 查看。");
        const line = positions[index];
        const bom = line === 0 && previous?.startsWith("\ufeff") ? "\ufeff" : "";
        replacement = bom + lines.filter((_text, i) => i !== line).join("");
      }
      if (Buffer.byteLength(replacement, "utf8") > RULE_MAX_BYTES) throw new Error("规则文件过大。");
      const next = parseRules(replacement).rules;
      const nextDigest = hash(JSON.stringify(next));
      const checkDisk = (expected: string | undefined) => {
        if (readPrivate(dir, RULE_NAME, RULE_MAX_BYTES) !== expected) throw new Error("规则文件在保存时被其他程序编辑；原编辑未被覆盖，请重试。");
      };
      if (approved && nextDigest === digest) {
        checkDisk(previous);
        return { rules, revision: old.revision };
      }
      if (replacement !== previous) atomicWrite(dir, RULE_NAME, replacement, () => checkDisk(previous));
      const revision = randomUUID();
      atomicWrite(trustDir, trustName, JSON.stringify({ version: 2, digest: nextDigest, revision }) + "\n", () => checkDisk(replacement));
      return { rules: next, revision };
    } finally {
      closeSync(lockFd);
      unlinkSync(lock);
    }
  }
}

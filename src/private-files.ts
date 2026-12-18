import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const owner = process.getuid?.();

function absent(error: unknown) { return (error as NodeJS.ErrnoException)?.code === "ENOENT"; }

export function privateDirectory(path: string, create: boolean, label = "规则和信任") {
  if (create) {
    try { mkdirSync(path, { mode: 0o700 }); } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
    }
  }
  try {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (owner !== undefined && (stat.uid !== owner || (stat.mode & 0o077) !== 0))) {
      throw new Error(`${label}目录必须是本人拥有的私有目录（macOS/Linux: 0700）；不支持符号链接。`);
    }
    return stat;
  } catch (error) {
    if (absent(error)) return undefined;
    throw error;
  }
}

// Fixed filenames under verified private directories. Do not open a symlink, special file or multiply linked file.
export function readPrivate(dir: string, filename: string, limit: number, label = "规则和信任"): string | undefined {
  const parent = privateDirectory(dir, false, label);
  if (!parent) return undefined;
  const path = join(dir, filename);
  let before;
  try { before = lstatSync(path); } catch (error) {
    if (absent(error)) return undefined;
    throw error;
  }
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 ||
      (owner !== undefined && (before.uid !== owner || (before.mode & 0o022) !== 0))) {
    throw new Error(`${label}文件必须是本人拥有、不能由其他用户写入的普通文件；不支持链接。`);
  }
  if (before.size > limit) throw new Error(`${label}文件过大。`);
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const current = fstatSync(fd);
    const currentParent = privateDirectory(dir, false, label);
    if (!current.isFile() || current.nlink !== 1 || current.ino !== before.ino || current.dev !== before.dev ||
        currentParent?.ino !== parent.ino || currentParent.dev !== parent.dev) {
      throw new Error("读取期间文件或目录发生变化，请重试。");
    }
    const buffer = Buffer.alloc(limit + 1);
    let size = 0;
    for (;;) {
      const count = readSync(fd, buffer, size, buffer.length - size, null);
      size += count;
      if (size > limit) throw new Error(`${label}文件过大。`);
      if (!count) break;
    }
    const end = fstatSync(fd);
    if (end.size !== current.size || end.mtimeMs !== current.mtimeMs) throw new Error("读取期间文件发生变化，请重试。");
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, size));
  } finally {
    closeSync(fd);
  }
}

export function atomicWrite(dir: string, filename: string, content: string, verify?: () => void) {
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

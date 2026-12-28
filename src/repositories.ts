import { createHash } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";

export type RepoKind = "git" | "non-git";
export type RepoInfo = { key: string; kind: RepoKind; root: string };
export type BashRepos = { primary: RepoInfo; touched: RepoInfo[] };

export function shortDigest(value: string, length = 12) {
  return createHash("sha256").update(value).digest("hex").slice(0, length);
}

function existingRealpath(path: string) {
  try { return realpathSync.native(path); } catch { return resolve(path); }
}

// Resolve symlinks on the existing prefix, then append any missing suffix.
export function canonicalPath(path: string) {
  let current = resolve(path);
  const tail: string[] = [];
  while (true) {
    try {
      const real = realpathSync.native(current);
      return tail.length ? resolve(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(path);
      tail.push(basename(current));
      current = parent;
    }
  }
}

function isDirectory(path: string) {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

export function resolveUserPath(path: string, base: string) {
  const expanded = path === "~" ? homedir() : path.startsWith("~/") ? resolve(homedir(), path.slice(2)) : path;
  return resolve(base, expanded);
}

function shellTokens(command: string) {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (const char of command) {
    if (escaped) { current += char; escaped = false; continue; }
    if (char === "\\" && quote !== "'") { escaped = true; continue; }
    if (quote) { if (char === quote) quote = null; else current += char; continue; }
    if (char === "'" || char === '"') { quote = char; continue; }
    if (/[\s;|&()<>]/.test(char)) {
      if (current) { tokens.push(current); current = ""; }
      continue;
    }
    current += char;
  }
  if (current) tokens.push(current);
  return tokens;
}

function looksLikePath(token: string) {
  if (!token || token.startsWith("-") || token.includes("://") || token.startsWith("$")) return false;
  return token === "." || token === ".." || token.startsWith("/") || token.startsWith("./") || token.startsWith("../") || token.startsWith("~/") || token.includes("/");
}

// Lazy, bounded repository identity resolution. It checks only ancestor `.git`
// entries; it never scans directories or reads repository contents.
export class RepoResolver {
  readonly cwd: string;
  private readonly realCwd: string;
  private readonly gitRoots = new Map<string, string | null>();
  private readonly infos = new Map<string, RepoInfo>();
  private readonly fileCache = new Map<string, RepoInfo>();
  private readonly directoryCache = new Map<string, RepoInfo>();

  constructor(cwd: string) {
    this.cwd = resolve(cwd);
    this.realCwd = existingRealpath(this.cwd);
  }

  private info(kind: RepoKind, root: string): RepoInfo {
    const realRoot = existingRealpath(root);
    const key = `${kind === "git" ? "git" : "dir"}:${shortDigest(realRoot)}`;
    const cached = this.infos.get(key);
    if (cached) return cached;
    const info: RepoInfo = { key, kind, root: realRoot };
    this.infos.set(key, info);
    return info;
  }

  private findGitRoot(start: string): string | undefined {
    let current = existingRealpath(start);
    const visited: string[] = [];
    while (true) {
      const cached = this.gitRoots.get(current);
      if (cached !== undefined) {
        for (const dir of visited) this.gitRoots.set(dir, cached);
        return cached ?? undefined;
      }
      visited.push(current);
      if (existsSync(resolve(current, ".git"))) {
        for (const dir of visited) this.gitRoots.set(dir, current);
        return current;
      }
      const parent = dirname(current);
      if (parent === current) {
        for (const dir of visited) this.gitRoots.set(dir, null);
        return;
      }
      current = parent;
    }
  }

  private nonGitRoot(path: string, directory: boolean) {
    const candidate = directory ? path : dirname(path);
    return existingRealpath(candidate);
  }

  file(path: string, base = this.cwd): RepoInfo {
    const absolute = resolveUserPath(path, base);
    const cached = this.fileCache.get(absolute);
    if (cached) return cached;
    const start = isDirectory(absolute) ? absolute : dirname(absolute);
    const gitRoot = this.findGitRoot(start);
    const info = gitRoot ? this.info("git", gitRoot) : this.info("non-git", this.nonGitRoot(absolute, false));
    this.fileCache.set(absolute, info);
    return info;
  }

  directory(path = this.cwd, base = this.cwd): RepoInfo {
    const absolute = resolveUserPath(path, base);
    const cached = this.directoryCache.get(absolute);
    if (cached) return cached;
    const gitRoot = this.findGitRoot(absolute);
    const info = gitRoot ? this.info("git", gitRoot) : this.info("non-git", this.nonGitRoot(absolute, true));
    this.directoryCache.set(absolute, info);
    return info;
  }

  cwdRepo() {
    return this.directory(this.cwd);
  }

  bash(command: string, base = this.cwd): BashRepos {
    let current = resolve(base);
    let commandDir = current;
    const touched = new Map<string, RepoInfo>();
    const tokens = shellTokens(command);
    const addDirectory = (path: string) => {
      const info = this.directory(path, current);
      touched.set(info.key, info);
      return info;
    };
    const addPath = (path: string) => {
      const info = isDirectory(path) ? this.directory(path, current) : this.file(path, current);
      touched.set(info.key, info);
      return info;
    };
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (token === "cd" || token === "pushd") {
        const next = tokens[i + 1];
        if (next && next !== "-" && !next.startsWith("-")) {
          current = resolveUserPath(next, current);
          commandDir = current;
          addDirectory(current);
          i++;
        }
        continue;
      }
      if (token.startsWith("--prefix=") || token.startsWith("--cwd=") || token.startsWith("--chdir=")) {
        const target = token.slice(token.indexOf("=") + 1);
        if (target) {
          const resolved = resolveUserPath(target, current);
          addDirectory(resolved);
          commandDir = resolved;
        }
        continue;
      }
      if (token.startsWith("-C") && token.length > 2) {
        const raw = token.startsWith("-C=") ? token.slice(3) : token.slice(2);
        if (raw) {
          const resolved = resolveUserPath(raw, current);
          addDirectory(resolved);
          commandDir = resolved;
        }
        continue;
      }
      if (token === "--prefix" || token === "--cwd" || token === "--chdir" || token === "-C") {
        const next = tokens[i + 1];
        if (next && !next.startsWith("-")) {
          const target = resolveUserPath(next, current);
          addDirectory(target);
          commandDir = target;
          i++;
        }
        continue;
      }
      if (token === "--workspace" || token === "--workspace=") {
        const next = token === "--workspace" ? tokens[i + 1] : undefined;
        if (next && looksLikePath(next)) {
          addDirectory(resolveUserPath(next, current));
          i++;
        }
        continue;
      }
      if (token.startsWith("--workspace=")) {
        const target = token.slice("--workspace=".length);
        if (target && looksLikePath(target)) addDirectory(resolveUserPath(target, current));
        continue;
      }
      if (i > 0 && looksLikePath(token)) {
        addPath(resolveUserPath(token, current));
      }
    }
    const primary = this.directory(commandDir);
    touched.set(primary.key, primary);
    return { primary, touched: [...touched.values()] };
  }
}

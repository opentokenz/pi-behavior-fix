import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export const GLOBAL_RULES_DIR = "behavior-fix-settings";
export const PROJECT_RULES_DIR = ".pi-behavior-fix";
const RULES_FILE = "rules.md";
const RULE_MAX_BYTES = 16 * 1024;

export type RulesConfig = {
  paths: { global: string; project: string };
  global?: string;
  project?: string;
  issues: string[];
};

export function ruleConfigPaths(agentDir: string, cwd: string) {
  return {
    global: join(agentDir, GLOBAL_RULES_DIR, RULES_FILE),
    project: join(cwd, PROJECT_RULES_DIR, RULES_FILE),
  };
}

function readRuleFile(path: string, label: string, issues: string[]): string | undefined {
  try {
    const stat = statSync(path);
    if (!stat.isFile()) {
      issues.push(`${label}规则不是普通文件，已忽略：${path}`);
      return undefined;
    }
    if (stat.size > RULE_MAX_BYTES) {
      issues.push(`${label}规则超过 ${RULE_MAX_BYTES} 字节上限，已忽略：${path}`);
      return undefined;
    }
    const text = readFileSync(path, "utf8").replace(/^\ufeff/, "").trim();
    return text || undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    issues.push(`${label}规则读取失败：${path}：${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

export function loadRulesConfig(agentDir: string, cwd: string): RulesConfig {
  const paths = ruleConfigPaths(agentDir, cwd);
  const issues: string[] = [];
  const global = readRuleFile(paths.global, "全局", issues);
  const project = readRuleFile(paths.project, "项目", issues);
  return { paths, ...(global ? { global } : {}), ...(project ? { project } : {}), issues };
}

export function formatRules(globalContext: string, config: RulesConfig): string {
  const global = [globalContext.trim(), config.global?.trim() ?? ""].filter(Boolean).join("\n\n");
  const project = config.project?.trim() ?? "";
  const sections: string[] = [];
  if (global) sections.push(`【全局规则】\n${global}`);
  if (project) sections.push(`【项目规则】\n${project}`);
  if (!sections.length) return "";
  return `规则优先级：用户当前直接、明确的请求 > 项目规则 > 全局规则。\n\n${sections.join("\n\n")}`;
}

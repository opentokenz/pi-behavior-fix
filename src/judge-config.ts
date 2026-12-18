import { join } from "node:path";
import { atomicWrite, privateDirectory, readPrivate } from "./private-files.ts";

const SETTINGS_DIR = "behavior-fix-settings";
const JUDGE_CONFIG = "judge.json";
const CONFIG_MAX_BYTES = 4096;

export type JudgeConfig = { version: 1; model: string; thinking: string };

export function validJudgeModel(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 200 &&
    !/[\u0000-\u001f\u007f]/.test(value) &&
    (value === "same" || value === "off" || /^[^\s/]+\/[^\s]+$/.test(value));
}

export function validJudgeThinking(value: unknown): value is string {
  return typeof value === "string" && /^[^\s\u0000-\u001f\u007f]{1,32}$/.test(value);
}

export class JudgeConfigStore {
  private readonly agentDir: string;
  constructor(agentDir: string) { this.agentDir = agentDir; }

  read(): Partial<Pick<JudgeConfig, "model" | "thinking">> | undefined {
    const dir = join(this.agentDir, SETTINGS_DIR);
    const raw = readPrivate(dir, JUDGE_CONFIG, CONFIG_MAX_BYTES, "设置");
    if (raw === undefined) return undefined;
    let value: unknown;
    try { value = JSON.parse(raw); } catch { throw new Error("外部评审设置文件不是有效 JSON。"); }
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("外部评审设置格式无效。");
    const config = value as Partial<JudgeConfig>;
    if (config.version !== 1) throw new Error("外部评审设置版本不受支持。");
    if (config.model !== undefined && !validJudgeModel(config.model)) throw new Error("外部评审设置中的模型无效。");
    if (config.thinking !== undefined && !validJudgeThinking(config.thinking)) throw new Error("外部评审设置中的 thinking 档位无效。");
    return {
      ...(config.model !== undefined ? { model: config.model } : {}),
      ...(config.thinking !== undefined ? { thinking: config.thinking } : {}),
    };
  }

  write(config: JudgeConfig) {
    if (config.version !== 1 || !validJudgeModel(config.model) || !validJudgeThinking(config.thinking)) {
      throw new Error("外部评审设置无效。");
    }
    const dir = join(this.agentDir, SETTINGS_DIR);
    privateDirectory(dir, true, "设置");
    atomicWrite(dir, JUDGE_CONFIG, JSON.stringify(config) + "\n");
  }
}

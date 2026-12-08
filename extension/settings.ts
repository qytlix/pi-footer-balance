/**
 * 配置读取 —— DESIGN.md §6
 *
 * 优先级：
 * 1. pi.getSettings().footerBalance（如果 pi 的设置校验保留了未知键）；
 * 2. ~/.pi/agent/footer-balance.json（扩展自有的配置文件，最稳）；
 * 3. 内置默认值。
 *
 * 项目级 .pi/footer-balance.json 只在项目受信任时读取（ctx.isProjectTrusted()）。
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface PeakOptions {
  enabled: boolean;
  multiplier: number;
  /** 北京时间整点；[startHour, endHour) 为峰时 */
  startHour: number;
  endHour: number;
}

export interface FooterBalanceConfig {
  enabled: boolean;
  chatECNU: {
    quotaTtlSeconds: number;
    showSessionCredits: boolean;
    /** 余额低于该百分比触发 warning / error */
    warningPercent: number;
    errorPercent: number;
    peak: PeakOptions;
  };
  openaiCodex: {
    enabled: boolean;
    /** 数据来源：headers = 被动抓响应头（默认，零额外请求）；endpoint = 主动 GET（需显式开启）；off = 不显示 */
    source: "headers" | "endpoint" | "off";
    /** endpoint 模式下的 URL；留空表示不启用 */
    usageUrl: string;
    /** endpoint 模式的刷新间隔下限（秒） */
    ttlSeconds: number;
  };
}

export const DEFAULT_CONFIG: FooterBalanceConfig = {
  enabled: true,
  chatECNU: {
    quotaTtlSeconds: 60,
    showSessionCredits: true,
    warningPercent: 10,
    errorPercent: 2,
    peak: { enabled: true, multiplier: 2, startHour: 8, endHour: 22 },
  },
  openaiCodex: {
    enabled: true,
    source: "headers",
    usageUrl: "",
    ttlSeconds: 300,
  },
};

/** 宽松合并：外部文件的字段覆盖默认值，类型不符的字段忽略 */
function merge(base: FooterBalanceConfig, raw: unknown): FooterBalanceConfig {
  const out: FooterBalanceConfig = structuredClone(base);
  if (!raw || typeof raw !== "object") return out;
  const r = raw as Record<string, any>;
  if (typeof r.enabled === "boolean") out.enabled = r.enabled;

  const c = r.chatECNU;
  if (c && typeof c === "object") {
    if (num(c.quotaTtlSeconds) !== undefined) out.chatECNU.quotaTtlSeconds = Math.max(5, num(c.quotaTtlSeconds)!);
    if (typeof c.showSessionCredits === "boolean") out.chatECNU.showSessionCredits = c.showSessionCredits;
    if (num(c.warningPercent) !== undefined) out.chatECNU.warningPercent = num(c.warningPercent)!;
    if (num(c.errorPercent) !== undefined) out.chatECNU.errorPercent = num(c.errorPercent)!;
    const p = c.peak;
    if (p && typeof p === "object") {
      if (typeof p.enabled === "boolean") out.chatECNU.peak.enabled = p.enabled;
      if (num(p.multiplier) !== undefined && num(p.multiplier)! > 0) out.chatECNU.peak.multiplier = num(p.multiplier)!;
      if (num(p.startHour) !== undefined) out.chatECNU.peak.startHour = clampHour(num(p.startHour)!);
      if (num(p.endHour) !== undefined) out.chatECNU.peak.endHour = clampHour(num(p.endHour)!);
    }
  }

  const x = r.openaiCodex;
  if (x && typeof x === "object") {
    if (typeof x.enabled === "boolean") out.openaiCodex.enabled = x.enabled;
    if (x.source === "headers" || x.source === "endpoint" || x.source === "off") out.openaiCodex.source = x.source;
    if (typeof x.usageUrl === "string") out.openaiCodex.usageUrl = x.usageUrl;
    if (num(x.ttlSeconds) !== undefined) out.openaiCodex.ttlSeconds = Math.max(60, num(x.ttlSeconds)!);
  }
  return out;
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function clampHour(h: number): number {
  return Math.min(23, Math.max(0, Math.round(h)));
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

/**
 * 读取配置。pi.getSettings() 可能因 schema 校验丢掉未知键，所以外部文件是主路径。
 */
export function loadConfig(pi: { getSettings(): any }, projectTrusted = false): FooterBalanceConfig {
  let cfg = structuredClone(DEFAULT_CONFIG);
  const fromSettings = pi.getSettings?.()?.footerBalance;
  if (fromSettings) cfg = merge(cfg, fromSettings);

  const globalFile = readJson(join(homedir(), ".pi", "agent", "footer-balance.json"));
  if (globalFile) cfg = merge(cfg, globalFile);

  if (projectTrusted) {
    const projectFile = readJson(join(process.cwd(), ".pi", "footer-balance.json"));
    if (projectFile) cfg = merge(cfg, projectFile);
  }
  return cfg;
}

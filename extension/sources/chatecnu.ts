/**
 * chatECNU 余额源 —— DESIGN.md §4
 *
 * 剩余额度：GET {baseUrl}/quota（Bearer = 该 provider 解析出的 apiKey）
 *   响应：{ provider_id, unit, windows:[{type,limit,used,remaining,reset_at}],
 *           resource_packs:[...], ops_console_url }
 * 会话消耗：把每条 assistant 消息/usage 条目的 usage.cost 按时间戳乘峰谷系数。
 *
 * 为什么乘一下就能得到 credits：
 *   pi 的 cost = tokens/1e6 × models.json 里的单价（pi-ai models.js 已验证），
 *   而 chatECNU 的单价本来就是按 credits/1M 填的，所以 cost 数值就等于 credits。
 *   峰时官方扣 2 倍，pi 不知道，所以按消息时间戳补乘一个系数即可，
 *   不需要另存一份单价表，也不会和 models.json 漂移。
 *
 * 配置在 settings.ts；测试用 makeSource() 直接注入时钟和 fetch。
 */

import type { BalanceSource, BalanceView, ModelAuth, ModelLike, SessionUsage, SourceEnv, UsageCall } from "../types.ts";
import { formatCredits, formatTokens } from "../render.ts";
import type { PeakOptions } from "../settings.ts";

interface QuotaWindow {
  type: string;
  limit: number | null;
  used: number | null;
  remaining: number | null;
  resetAt: string | null;
}

interface ResourcePack {
  name: string;
  remaining: number | null;
  total: number | null;
  used: number | null;
  status: string;
  expiresAt: string | null;
}

interface QuotaSnapshot {
  unit: string;
  windows: QuotaWindow[];
  packs: ResourcePack[];
  consoleURL: string | null;
  fetchedAt: number;
}

export type QuotaState = "ok" | "stale" | "unavailable";

export interface ChatECNUOptions {
  quotaTtlSeconds: number;
  showSessionCredits: boolean;
  warningPercent: number;
  errorPercent: number;
  peak: PeakOptions;
}

const DEFAULT_BASE_URL = "https://chat.ecnu.edu.cn/open/api/v1";

export class ChatECNUBalanceSource implements BalanceSource {
  readonly id = "chatECNU";
  readonly providerIds = ["chatECNU"] as const;

  private snapshot: QuotaSnapshot | null = null;
  private state: QuotaState = "unavailable";
  private inflight: Promise<void> | null = null;
  private lastFailure: string | null = null;

  private readonly opts: ChatECNUOptions;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: ChatECNUOptions, fetchImpl: typeof fetch = fetch) {
    this.opts = opts;
    this.fetchImpl = fetchImpl;
  }

  matches(model: ModelLike | undefined): boolean {
    return model?.provider === "chatECNU";
  }

  // --- 会话消耗 ---

  /** 峰谷修正后的本会话 credits */
  sessionCredits(usage: SessionUsage | null): number | null {
    if (!usage) return 0;
    if (!this.opts.showSessionCredits) return null;
    let credits = 0;
    for (const call of usage.calls) {
      if (!call.provider || !this.providerIds.includes(call.provider)) continue;
      credits += call.cost * peakMultiplier(call, this.opts.peak);
    }
    return credits;
  }

  // --- 额度拉取 ---

  ensureFresh(env: SourceEnv): void {
    const ttlMs = this.opts.quotaTtlSeconds * 1000;
    const fresh = this.snapshot && env.now() - this.snapshot.fetchedAt <= ttlMs;
    if (fresh || this.inflight) return;
    void this.refresh(env);
  }

  async refresh(env: SourceEnv): Promise<void> {
    if (this.inflight) return this.inflight;
    this.inflight = this.doRefresh(env).finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async doRefresh(env: SourceEnv): Promise<void> {
    const auth = await env.getAuth("chatECNU");
    if (!auth?.apiKey) {
      this.state = "unavailable";
      this.lastFailure = "拿不到 chatECNU 的凭据";
      return;
    }
    const baseUrl = (auth.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    try {
      const res = await this.fetchImpl(`${baseUrl}/quota`, {
        headers: {
          ...auth.headers,
          Authorization: `Bearer ${auth.apiKey}`,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        // 401/403/404/429/5xx 一律标记不可用，保留上一份好快照，不清凭据、不重试风暴
        this.state = this.snapshot ? "stale" : "unavailable";
        this.lastFailure = `HTTP ${res.status}`;
        return;
      }
      const raw: any = await res.json();
      this.snapshot = normalizeQuota(raw, env.now());
      this.state = "ok";
      this.lastFailure = null;
    } catch (error) {
      this.state = this.snapshot ? "stale" : "unavailable";
      this.lastFailure = error instanceof Error ? error.message : String(error);
    }
  }

  // --- 展示 ---

  render(env: SourceEnv, usage: SessionUsage | null): BalanceView | null {
    const credits = this.sessionCredits(usage);
    const prefix = this.opts.showSessionCredits ? `本回 ${formatCredits(credits ?? 0)}cr · ` : "";
    const window = mainWindow(this.snapshot);

    if (!window || window.remaining === null) {
      const text = this.state === "ok" ? `${prefix}余?` : `${prefix}余?`;
      return { text, tone: "dim" };
    }

    const text =
      window.limit !== null && window.limit > 0
        ? `${prefix}余 ${formatCredits(window.remaining)}/${formatTokens(window.limit)}`
        : `${prefix}余 ${formatCredits(window.remaining)}`;

    if (this.state !== "ok") return { text, tone: "dim" };

    let tone: BalanceView["tone"] = "normal";
    if (window.limit !== null && window.limit > 0) {
      const percent = (window.remaining / window.limit) * 100;
      if (percent <= this.opts.errorPercent) tone = "error";
      else if (percent <= this.opts.warningPercent) tone = "warning";
    }
    return { text, tone };
  }

  describe(env: SourceEnv, usage: SessionUsage | null): string[] {
    const lines: string[] = [];
    const age = this.snapshot ? Math.round((env.now() - this.snapshot.fetchedAt) / 1000) : null;
    const stateText =
      this.state === "ok" ? "正常" : this.state === "stale" ? "不可用（显示上次结果）" : "不可用";
    lines.push(`chatECNU 配额：${stateText}${age !== null ? ` · ${age}s 前拉取` : ""}`);
    if (this.lastFailure) lines.push(`  最近错误：${this.lastFailure}`);
    if (!this.snapshot) {
      lines.push("  还没有拿到过配额数据");
    } else {
      for (const w of this.snapshot.windows) {
        const reset = w.resetAt ? ` · 重置 ${formatReset(w.resetAt)}` : "";
        lines.push(`  ${w.type || "窗口"}：余 ${fmtNum(w.remaining)} / ${fmtNum(w.limit)}${reset}`);
      }
      if (this.snapshot.windows.length === 0) lines.push("  服务端没有返回周期窗口");
      for (const p of this.snapshot.packs) {
        const exp = p.expiresAt ? ` · 到期 ${formatReset(p.expiresAt)}` : "";
        lines.push(`  资源包 ${p.name}：余 ${fmtNum(p.remaining)} / ${fmtNum(p.total)}（${p.status || "active"}）${exp}`);
      }
      if (this.snapshot.consoleURL) lines.push(`  详情页：${this.snapshot.consoleURL}`);
    }
    const credits = this.sessionCredits(usage);
    if (credits !== null) {
      const peakNote = this.opts.peak.enabled ? "（已按峰谷系数修正）" : "（谷价口径）";
      lines.push(`  本会话消耗：≈${formatCredits(credits)} credits${peakNote}`);
    }
    return lines;
  }

  dispose(): void {}

  /** 仅供测试/诊断 */
  peek(): { snapshot: QuotaSnapshot | null; state: QuotaState; lastFailure: string | null } {
    return { snapshot: this.snapshot, state: this.state, lastFailure: this.lastFailure };
  }
}

// --- 纯函数（单测覆盖） ---

/** 宽容解析 /quota 响应：缺字段按未知处理，客户端只做百分比，不互相推算 */
export function normalizeQuota(raw: any, now: number): QuotaSnapshot {
  const num = (v: unknown): number | null =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
  const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);
  const windows = Array.isArray(raw?.windows) ? raw.windows.slice(0, 64) : [];
  const packs = Array.isArray(raw?.resource_packs) ? raw.resource_packs.slice(0, 256) : [];
  const consoleURL = str(raw?.ops_console_url) ?? str(raw?.console_url);
  return {
    unit: str(raw?.unit)?.slice(0, 32) ?? "credits",
    windows: windows
      .filter((w: any) => w && typeof w === "object")
      .map((w: any) => ({
        type: str(w.type) ?? "",
        limit: num(w.limit),
        used: num(w.used),
        remaining: num(w.remaining),
        resetAt: str(w.reset_at),
      })),
    packs: packs
      .filter((p: any) => p && typeof p === "object")
      .filter((p: any) => !["expired", "revoked", "disabled", "deleted"].includes(String(p.status ?? "").toLowerCase()))
      .map((p: any) => ({
        name: str(p.name) ?? str(p.id) ?? "资源包",
        remaining: num(p.remaining_credits),
        total: num(p.total_credits),
        used: num(p.used_credits),
        status: str(p.status) ?? "",
        expiresAt: str(p.expires_at),
      })),
    consoleURL: consoleURL && consoleURL.startsWith("https://") ? consoleURL : null,
    fetchedAt: now,
  };
}

/** 主窗口取 fixed_168h，没有就取第一个 */
export function mainWindow(snapshot: QuotaSnapshot | null): QuotaWindow | null {
  if (!snapshot || snapshot.windows.length === 0) return null;
  return snapshot.windows.find((w) => w.type === "fixed_168h") ?? snapshot.windows[0];
}

/**
 * 峰谷系数：工作日（周一至周五）北京时间 [startHour, endHour) 为峰时。
 * 用 Intl 取北京时间的星期与小时，避免受本机时区影响。
 */
export function peakMultiplier(call: UsageCall, peak: PeakOptions): number {
  if (!peak.enabled) return 1;
  return isPeakTime(call.timestamp, peak) ? peak.multiplier : 1;
}

const BEIJING_FORMAT = new Intl.DateTimeFormat("en-US", {
  timeZone: "Asia/Shanghai",
  weekday: "short",
  hour: "2-digit",
  hour12: false,
});

const WEEKDAYS = new Set(["Mon", "Tue", "Wed", "Thu", "Fri"]);

export function isPeakTime(timestampMs: number, peak: PeakOptions): boolean {
  const parts = BEIJING_FORMAT.formatToParts(new Date(timestampMs));
  const weekday = parts.find((p) => p.type === "weekday")?.value ?? "";
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? "0");
  if (!WEEKDAYS.has(weekday)) return false;
  return hour >= peak.startHour && hour < peak.endHour;
}

function fmtNum(n: number | null): string {
  return n === null ? "?" : `${Math.round(n)}`;
}

function formatReset(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Date(ms).toLocaleString("zh-CN", { hour12: false });
}

/**
 * Codex 订阅额度源 —— DESIGN.md §5 / docs/codex-usage-source.md
 *
 * 数据来源三种，默认 headers：
 * - "headers"：被动抓取，零额外请求、零额外账号风险。两个入口：
 *   a) provider_stream_event 的 codex.rate_limits 事件（实测 WebSocket 传输也会发），
 *      带 primary/secondary 的 used_percent + reset_after_seconds + credits.balance；
 *   b) after_provider_response 的 x-codex-* 响应头（仅 SSE 传输触发，作兜底）。
 * - "endpoint"：主动 GET 一个用量端点（非公开接口，默认关闭，需显式配置 usageUrl）。
 * - "off"：不显示。
 *
 * 无论哪种来源，展示的都是服务端给的百分比，不在本地推算额度。
 */

import type { BalanceSource, BalanceView, ModelLike, SessionUsage, SourceEnv } from "../types.ts";

export interface CodexOptions {
  enabled: boolean;
  source: "headers" | "endpoint" | "off";
  usageUrl: string;
  ttlSeconds: number;
}

interface RateWindow {
  usedPercent: number;
  /** 重置时间（毫秒），未知为 null */
  resetAt: number | null;
}

interface CodexSnapshot {
  primary: RateWindow | null;
  secondary: RateWindow | null;
  credits: { hasCredits: boolean; unlimited: boolean; balance: number | null } | null;
  promo: string | null;
  fetchedAt: number;
  origin: "headers" | "endpoint";
}

export class CodexBalanceSource implements BalanceSource {
  readonly id = "openai-codex";
  readonly providerIds = ["openai-codex"] as const;

  private snapshot: CodexSnapshot | null = null;
  private state: "ok" | "stale" | "unavailable" = "unavailable";
  private inflight: Promise<void> | null = null;
  private lastFailure: string | null = null;

  private readonly opts: CodexOptions;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: CodexOptions, fetchImpl: typeof fetch = fetch) {
    this.opts = opts;
    this.fetchImpl = fetchImpl;
  }

  matches(model: ModelLike | undefined): boolean {
    if (!this.opts.enabled || this.opts.source === "off") return false;
    return model?.provider === "openai-codex";
  }

  /** after_provider_response 的响应头入口（被动、零额外请求） */
  ingestHeaders(headers: Record<string, string | string[] | undefined>, now = Date.now()): void {
    if (this.opts.source !== "headers") return;
    const get = (name: string): string | undefined => {
      const raw = headers[name] ?? headers[name.toLowerCase()];
      return Array.isArray(raw) ? raw[0] : raw;
    };
    const primaryUsed = parsePercent(get("x-codex-primary-used-percent"));
    const secondaryUsed = parsePercent(get("x-codex-secondary-used-percent"));
    if (primaryUsed === null && secondaryUsed === null) return;

    const primaryResetAt =
      parseResetAt(get("x-codex-primary-reset-at")) ??
      parseResetAfter(get("x-codex-primary-reset-after-seconds"), now);
    const secondaryResetAt =
      parseResetAt(get("x-codex-secondary-reset-at")) ??
      parseResetAfter(get("x-codex-secondary-reset-after-seconds"), now);

    const hasCredits = parseBool(get("x-codex-credits-has-credits"));
    const unlimited = parseBool(get("x-codex-credits-unlimited"));
    const balance = parseNumber(get("x-codex-credits-balance"));

    this.snapshot = {
      primary: primaryUsed === null ? this.snapshot?.primary ?? null : { usedPercent: primaryUsed, resetAt: primaryResetAt },
      secondary:
        secondaryUsed === null ? this.snapshot?.secondary ?? null : { usedPercent: secondaryUsed, resetAt: secondaryResetAt },
      credits:
        hasCredits === null && unlimited === null && balance === null
          ? this.snapshot?.credits ?? null
          : { hasCredits: hasCredits ?? false, unlimited: unlimited ?? false, balance },
      promo: get("x-codex-promo-message") ?? this.snapshot?.promo ?? null,
      fetchedAt: now,
      origin: "headers",
    };
    this.state = "ok";
    this.lastFailure = null;
  }

  /**
   * provider_stream_event 入口：部分传输会在流事件里带 rate limit 快照。
   * 只认结构可见的字段，认不出就忽略。
   */
  ingestStreamEvent(data: unknown, now = Date.now()): void {
    if (this.opts.source !== "headers") return;
    const event = data as Record<string, any> | null;
    const rateLimits = findRateLimits(data);
    if (!rateLimits) return;
    const primary = parseRateWindow(rateLimits.primary ?? rateLimits.primary_window);
    const secondary = parseRateWindow(rateLimits.secondary ?? rateLimits.secondary_window);
    if (!primary && !secondary) return;
    // 实测结构（codex.rate_limits）：credits/promo 与 rate_limits 同级
    const credits = parseCredits(event?.credits) ?? this.snapshot?.credits ?? null;
    const promo =
      (typeof event?.promo?.message === "string" && event.promo.message) ||
      (typeof rateLimits.promo_message === "string" && rateLimits.promo_message) ||
      this.snapshot?.promo ||
      null;
    this.snapshot = { primary, secondary, credits, promo, fetchedAt: now, origin: "headers" };
    this.state = "ok";
    this.lastFailure = null;
  }

  ensureFresh(env: SourceEnv): void {
    if (this.opts.source !== "endpoint" || !this.opts.usageUrl) return;
    if (this.inflight) return;
    const fresh = this.snapshot && env.now() - this.snapshot.fetchedAt <= this.opts.ttlSeconds * 1000;
    if (fresh) return;
    void this.refresh(env);
  }

  async refresh(env: SourceEnv): Promise<void> {
    if (this.opts.source !== "endpoint" || !this.opts.usageUrl) return;
    if (this.inflight) return this.inflight;
    this.inflight = this.doRefresh(env).finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async doRefresh(env: SourceEnv): Promise<void> {
    const auth = await env.getAuth("openai-codex");
    if (!auth?.apiKey) {
      this.state = this.snapshot ? "stale" : "unavailable";
      this.lastFailure = "拿不到 openai-codex 的凭据";
      return;
    }
    try {
      const res = await this.fetchImpl(this.opts.usageUrl, {
        headers: { ...auth.headers, Authorization: `Bearer ${auth.apiKey}`, Accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        this.state = this.snapshot ? "stale" : "unavailable";
        this.lastFailure = `HTTP ${res.status}`;
        return;
      }
      const raw: unknown = await res.json();
      const parsed = parseUsageEndpoint(raw);
      if (!parsed) {
        this.state = this.snapshot ? "stale" : "unavailable";
        this.lastFailure = "响应结构无法识别";
        return;
      }
      this.snapshot = { ...parsed, fetchedAt: env.now(), origin: "endpoint" };
      this.state = "ok";
      this.lastFailure = null;
    } catch (error) {
      this.state = this.snapshot ? "stale" : "unavailable";
      this.lastFailure = error instanceof Error ? error.message : String(error);
    }
  }

  render(_env: SourceEnv, _usage: SessionUsage | null): BalanceView | null {
    if (!this.snapshot) return { text: "5h? · 7d?", tone: "dim" };
    // 展示剩余百分比：服务端给的是已用百分比，这里换算成 100 - used。
    const segments: string[] = [];
    const remaining = (w: RateWindow | null): number | null => (w ? Math.max(0, 100 - w.usedPercent) : null);
    const primaryRemaining = remaining(this.snapshot.primary);
    const secondaryRemaining = remaining(this.snapshot.secondary);
    if (primaryRemaining !== null) segments.push(`5h ${Math.round(primaryRemaining)}%`);
    if (secondaryRemaining !== null) segments.push(`7d ${Math.round(secondaryRemaining)}%`);
    if (segments.length === 0) return { text: "5h? · 7d?", tone: "dim" };

    // 剩余越少越危险
    const lowestRemaining = Math.min(
      primaryRemaining ?? 100,
      secondaryRemaining ?? 100,
    );
    const tone: BalanceView["tone"] =
      this.state !== "ok" ? "dim" : lowestRemaining <= 10 ? "error" : lowestRemaining <= 25 ? "warning" : "normal";
    return { text: segments.join(" · "), tone };
  }

  describe(env: SourceEnv, _usage: SessionUsage | null): string[] {
    const lines: string[] = [];
    const age = this.snapshot ? Math.round((env.now() - this.snapshot.fetchedAt) / 1000) : null;
    lines.push(
      `openai-codex 额度：${this.state === "ok" ? "正常" : this.state === "stale" ? "过期（显示上次结果）" : "不可用"}` +
        `${this.snapshot ? ` · 来源 ${this.snapshot.origin}` : ""}${age !== null ? ` · ${age}s 前` : ""}`,
    );
    if (this.lastFailure) lines.push(`  最近错误：${this.lastFailure}`);
    if (!this.snapshot) {
      lines.push(
        this.opts.source === "headers"
          ? "  还没有抓到过配额头（WebSocket 传输不触发响应头事件；SSE 会话或 /balance 后重试）"
          : "  还没有数据",
      );
    } else {
      const describeWindow = (label: string, w: RateWindow | null) => {
        if (!w) return;
        const reset = w.resetAt ? ` · 重置 ${new Date(w.resetAt).toLocaleString("zh-CN", { hour12: false })}` : "";
        lines.push(`  ${label}：剩余 ${(100 - w.usedPercent).toFixed(1)}%（已用 ${w.usedPercent.toFixed(1)}%）${reset}`);
      };
      describeWindow("5 小时窗口", this.snapshot.primary);
      describeWindow("7 天窗口", this.snapshot.secondary);
      if (this.snapshot.credits) {
        const c = this.snapshot.credits;
        lines.push(
          `  余额：${c.unlimited ? "不限量" : c.balance !== null ? `${c.balance}` : c.hasCredits ? "有余额" : "无余额"}`,
        );
      }
      if (this.snapshot.promo) lines.push(`  提示：${this.snapshot.promo}`);
    }
    return lines;
  }

  dispose(): void {}

  /** 仅供测试/诊断 */
  peek(): { snapshot: CodexSnapshot | null; state: string; lastFailure: string | null } {
    return { snapshot: this.snapshot, state: this.state, lastFailure: this.lastFailure };
  }
}

// --- 纯函数（单测覆盖） ---

function parsePercent(value: string | undefined): number | null {
  const n = parseNumber(value);
  if (n === null || n < 0) return null;
  return Math.min(100, n);
}

function parseNumber(value: string | undefined): number | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const n = Number.parseFloat(trimmed.replace(/%$/, ""));
  return Number.isFinite(n) ? n : null;
}

function parseBool(value: string | undefined): boolean | null {
  if (value === undefined) return null;
  const v = value.trim().toLowerCase();
  if (v === "true" || v === "1" || v === "yes") return true;
  if (v === "false" || v === "0" || v === "no") return false;
  return null;
}

function parseResetAt(value: string | undefined): number | null {
  if (!value) return null;
  // 既支持 RFC 3339，也支持纯 Unix 秒
  const asNumber = Number(value);
  if (Number.isFinite(asNumber) && asNumber > 0) return asNumber < 1e12 ? asNumber * 1000 : asNumber;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function parseResetAfter(value: string | undefined, now: number): number | null {
  const seconds = parseNumber(value);
  if (seconds === null) return null;
  return now + seconds * 1000;
}

/** credits 结构：{ has_credits, unlimited, balance }，balance 在部分版本里是字符串 */
function parseCredits(raw: any): CodexSnapshot["credits"] {
  if (!raw || typeof raw !== "object") return null;
  const balance =
    typeof raw.balance === "number" ? raw.balance : typeof raw.balance === "string" ? Number.parseFloat(raw.balance) : NaN;
  return {
    hasCredits: raw.has_credits === true,
    unlimited: raw.unlimited === true,
    balance: Number.isFinite(balance) ? balance : null,
  };
}

function parseRateWindow(raw: any): RateWindow | null {
  if (!raw || typeof raw !== "object") return null;
  const used = typeof raw.used_percent === "number" ? raw.used_percent : typeof raw.usedPercent === "number" ? raw.usedPercent : null;
  if (used === null || !Number.isFinite(used)) return null;
  let resetAt: number | null = null;
  if (typeof raw.reset_at === "string") resetAt = parseResetAt(raw.reset_at);
  else if (typeof raw.reset_at === "number") resetAt = parseResetAt(String(raw.reset_at));
  else if (typeof raw.resets_at === "number") resetAt = parseResetAt(String(raw.resets_at));
  else if (typeof raw.reset_after_seconds === "number") resetAt = Date.now() + raw.reset_after_seconds * 1000;
  return { usedPercent: Math.min(100, Math.max(0, used)), resetAt };
}

/** 在响应体里找形如 rate_limits 的对象（容忍多一层包裹） */
function findRateLimits(data: unknown, depth = 0): any | null {
  if (!data || typeof data !== "object" || depth > 4) return null;
  const obj = data as Record<string, any>;
  if (obj.rate_limits && typeof obj.rate_limits === "object") return obj.rate_limits;
  if (obj.rateLimits && typeof obj.rateLimits === "object") return obj.rateLimits;
  for (const key of ["response", "data", "usage", "result"]) {
    const found = findRateLimits(obj[key], depth + 1);
    if (found) return found;
  }
  return null;
}

/** endpoint 模式的响应解析（结构未公开，尽量宽容） */
function parseUsageEndpoint(
  raw: unknown,
): { primary: RateWindow | null; secondary: RateWindow | null; credits: CodexSnapshot["credits"]; promo: string | null } | null {
  const rateLimits = findRateLimits(raw) ?? (raw && typeof raw === "object" ? (raw as any) : null);
  if (!rateLimits) return null;
  const primary = parseRateWindow(rateLimits.primary ?? rateLimits.primary_window ?? rateLimits.five_hour);
  const secondary = parseRateWindow(rateLimits.secondary ?? rateLimits.secondary_window ?? rateLimits.weekly);
  if (!primary && !secondary) return null;
  const credits = parseCredits(rateLimits.credits);
  const promo = typeof rateLimits.promo_message === "string" ? rateLimits.promo_message : null;
  return { primary, secondary, credits, promo };
}

/**
 * chatECNU 余额源 — DESIGN.md §4
 *
 * 剩余额度：GET {baseUrl}/quota（Bearer = models.json 里 chatECNU 的 apiKey）
 *   响应: { unit, windows: [{type:"fixed_168h", limit, used, remaining, reset_at}],
 *           resource_packs: [...], ops_console_url }
 * 会话消耗：扫 branch 累加 assistant usage.cost.total
 *   （models.json 的 chatECNU cost 单价已按 credits/1M 设置，数值≈credits，谷价口径；
 *     峰时 2 倍修正见 DESIGN.md §4.2-B，M3 再做）
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { BalanceSource, BalanceView, ModelLike, SessionUsageTotals } from "../types.js";

interface QuotaWindow {
  type: string;
  limit: number | null;
  used: number | null;
  remaining: number | null;
  resetAt: string | null;
}

interface QuotaSnapshot {
  unit: string;
  windows: QuotaWindow[];
  packs: { name: string; remaining: number | null; total: number | null; status: string }[];
  consoleURL: string | null;
  fetchedAt: number;
}

export class ChatECNUBalanceSource implements BalanceSource {
  readonly id = "chatECNU";
  private snapshot: QuotaSnapshot | null = null;
  private unavailable = false;
  private inflight: Promise<void> | null = null;
  private credits = 0; // 最近一次 sessionCredits() 的累加结果，view() 用

  constructor(private opts: { quotaTtlSeconds?: number; showSessionCredits?: boolean } = {}) {}

  matches(model: ModelLike | undefined): boolean {
    return model?.provider === "chatECNU";
  }

  // --- models.json 读取（apiKey 只用于发请求，绝不打印/落盘） ---

  private readConfig(): { baseUrl: string; apiKey: string } | null {
    try {
      const path = join(homedir(), ".pi", "agent", "models.json");
      const data = JSON.parse(readFileSync(path, "utf8"));
      const provider = data.providers?.chatECNU;
      if (provider?.baseUrl && provider?.apiKey) {
        return { baseUrl: provider.baseUrl.replace(/\/+$/, ""), apiKey: provider.apiKey };
      }
    } catch { /* 配置读不到就降级 */ }
    return null;
  }

  // --- 会话 credits ---

  sessionCredits(totals: SessionUsageTotals | null): number | null {
    if (this.opts.showSessionCredits === false) return null;
    // 方案 A（DESIGN.md §4.2）：chatECNU 的 cost 单价已按 credits/1M 设置，
    // footer 按 provider 过滤累加的 usage.cost.total 数值≈本会话 credits（谷价口径；峰时×2 修正属 M3）
    this.credits = totals?.cost ?? 0;
    return this.credits;
  }

  // --- quota 拉取 ---

  async onMessageEnd(): Promise<void> {
    const ttl = (this.opts.quotaTtlSeconds ?? 60) * 1000;
    if (!this.snapshot || Date.now() - this.snapshot.fetchedAt > ttl || this.unavailable) {
      await this.refresh();
    }
  }

  async refresh(): Promise<void> {
    if (this.inflight) return this.inflight;
    this.inflight = this.doRefresh().finally(() => { this.inflight = null; });
    return this.inflight;
  }

  private async doRefresh(): Promise<void> {
    const config = this.readConfig();
    if (!config) { this.unavailable = true; return; }
    try {
      const res = await fetch(`${config.baseUrl}/quota`, {
        headers: { Authorization: `Bearer ${config.apiKey}`, Accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) { this.unavailable = true; return; }
      const raw = await res.json();
      // 宽容解析（EduWork quota-protocol：缺字段按未知，不互相推算）
      const num = (v: any) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
      this.snapshot = {
        unit: typeof raw.unit === "string" ? raw.unit.slice(0, 32) : "credits",
        windows: Array.isArray(raw.windows) ? raw.windows.slice(0, 64).map((w: any) => ({
          type: String(w?.type ?? ""),
          limit: num(w?.limit), used: num(w?.used), remaining: num(w?.remaining),
          resetAt: typeof w?.reset_at === "string" ? w.reset_at : null,
        })) : [],
        packs: Array.isArray(raw.resource_packs) ? raw.resource_packs.slice(0, 256)
          .filter((p: any) => !["expired", "revoked", "disabled", "deleted"].includes(String(p?.status ?? "").toLowerCase()))
          .map((p: any) => ({ name: String(p?.name ?? p?.id ?? "资源包"), remaining: num(p?.remaining_credits), total: num(p?.total_credits), status: String(p?.status ?? "") })) : [],
        consoleURL: typeof raw.ops_console_url === "string" && raw.ops_console_url.startsWith("https://") ? raw.ops_console_url : null,
        fetchedAt: Date.now(),
      };
      this.unavailable = false;
    } catch {
      this.unavailable = true; // 网络/解析失败：显示 "余?"，下个 message_end 再试
    }
  }

  // --- 展示 ---

  view(): BalanceView | null {
    const w = this.snapshot?.windows.find((x) => x.type === "fixed_168h") ?? this.snapshot?.windows[0];
    if (!w) return null;
    const session = this.opts.showSessionCredits === false ? "" : `本回 ${fmt(this.credits)}cr · `;
    if (w.remaining === null) return { text: `${session}余?`, tone: "dim" };
    const text = w.limit !== null
      ? `${session}余 ${fmt(w.remaining)}/${fmt(w.limit)}`
      : `${session}余 ${fmt(w.remaining)}`;
    let tone: BalanceView["tone"] = "normal";
    if (w.limit !== null && w.limit > 0) {
      const pct = (w.remaining / w.limit) * 100;
      if (pct <= 2) tone = "error";
      else if (pct <= 10) tone = "warning";
    }
    return { text, tone };
  }

  async describe(): Promise<string[]> {
    const lines = [`chatECNU 配额（${Math.round((Date.now() - (this.snapshot?.fetchedAt ?? 0)) / 1000)}s 前拉取）`];
    if (this.unavailable && !this.snapshot) lines.push("  ⚠ quota 接口暂不可用");
    for (const w of this.snapshot?.windows ?? []) {
      lines.push(`  ${w.type || "窗口"}: 余 ${w.remaining ?? "?"} / ${w.limit ?? "?"}${w.resetAt ? ` · 重置 ${new Date(w.resetAt).toLocaleString("zh-CN")}` : ""}`);
    }
    for (const p of this.snapshot?.packs ?? []) {
      lines.push(`  资源包 ${p.name}: 余 ${p.remaining ?? "?"} / ${p.total ?? "?"} (${p.status || "active"})`);
    }
    if (this.snapshot?.consoleURL) lines.push(`  详情: ${this.snapshot.consoleURL}`);
    lines.push(`  本会话消耗: ≈${fmt(this.credits)} credits（谷价口径，峰时官方扣 2 倍未计入）`);
    return lines;
  }
}

function fmt(n: number): string {
  if (!Number.isFinite(n)) return "?";
  if (n < 100) return n.toFixed(1);
  if (n < 10000) return `${Math.round(n)}`;
  return `${(n / 1000).toFixed(1)}k`;
}

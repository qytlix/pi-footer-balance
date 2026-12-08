/**
 * Codex 订阅额度源 — DESIGN.md §5（占位，等 M2 调查结论）
 *
 * 目标：显示 ChatGPT 订阅的 5 小时窗口 + 7 天窗口用量，如 "5h 42% · 7d 18%"。
 *
 * 已知约束：
 * - pi 的 openai-codex provider 走 https://chatgpt.com/backend-api，默认 WebSocket
 * - after_provider_response 在 WS 传输下不触发（SSE 兜底时才触发）
 * - auth.json 有 openai-codex 的 access/refresh token + accountId（值不进代码/日志）
 *
 * M2 调查步骤（按序验证，任一成功即实现）：
 * 1. 临时扩展在 after_provider_response 里 dump 全部响应头，强制/等待 SSE 传输，
 *    找 x-codex-*-used-percent / reset 一类头
 * 2. provider_stream_event dump WS 帧事件类型清单，找 rate_limit 类事件
 * 3. 查 codex-rs 源码/抓包，找 backend-api 的 usage 端点，用 access token 直接 GET
 * 4. 全部失败 → matches() 永远返回 false，Codex 模型保持内置 (sub) 显示
 */

import type { BalanceSource, BalanceView, ModelLike, SessionUsageTotals } from "../types.js";

export class CodexBalanceSource implements BalanceSource {
  readonly id = "openai-codex";

  // M2 前不认领任何模型：footer 对 codex 模型回退到内置 $cost/(sub) 显示
  matches(_model: ModelLike | undefined): boolean {
    return false; // TODO(M2): 数据源验证通过后改为 model?.provider === "openai-codex"（或含 openai 订阅）
  }

  sessionCredits(_totals: SessionUsageTotals | null): number | null {
    return null; // 订阅制没有"本次消耗 credits"概念；M2 后如拿到窗口内 token 增量可补
  }

  async refresh(): Promise<void> {
    // TODO(M2)
  }

  view(): BalanceView | null {
    return null; // TODO(M2): { text: "5h 42% · 7d 18%", tone: ... }
  }

  async describe(): Promise<string[]> {
    return ["openai-codex: 额度数据源待 M2 调查（见本文件头部注释）"];
  }
}

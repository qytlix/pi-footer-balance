/**
 * BalanceSource 接口 — 见 DESIGN.md §3
 */

export interface BalanceView {
  /** 塞进 footer 成本段位置的文本，如 "本回 12.4cr · 余 24.9k/25k" */
  text: string;
  /** 着色语义：正常/警告(≤10%)/错误(≤2%)/暗色 */
  tone?: "normal" | "warning" | "error" | "dim";
}

export interface ModelLike {
  provider?: string;
  id?: string;
}

export interface BalanceSource {
  /** provider id，如 "chatECNU" */
  readonly id: string;
  /** 当前模型是否由此 source 负责；false 时 footer 回退到内置 $cost 显示 */
  matches(model: ModelLike | undefined): boolean;
  /** message_end 钩子：缓存过期则后台刷新等 */
  onMessageEnd?(): Promise<void>;
  /** 手动刷新（/balance） */
  refresh(): Promise<void>;
  /** 本会话消耗（同步；totals 为 footer 按 provider 过滤后的 branch 累加结果；无概念返回 null） */
  sessionCredits(totals: SessionUsageTotals | null): number | null;
  /** footer 用的余额视图；拿不到返回 null（footer 显示 "余?" 或回退 $cost） */
  view(): BalanceView | null;
  /** /balance 命令的详情行 */
  describe?(): string[] | Promise<string[]>;
}

/** branch 上 assistant 消息的 usage 累加结果（由 footer 按 provider 过滤后传入） */
export interface SessionUsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** pi 按 models.json 单价算出的成本合计；chatECNU 口径下数值≈credits（DESIGN.md §4.2-A） */
  cost: number;
}

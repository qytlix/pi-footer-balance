/**
 * pi-footer-balance 类型定义
 *
 * 设计见 ../DESIGN.md §3。核心约定：
 * - render() 是同步的，只读缓存快照，绝不发网络请求；
 * - 刷新一律走后端（ensureFresh / refresh），失败降级为占位文本，不抛错；
 * - 会话用量由 footer 统一扫 sessionManager.getEntries() 得到，按 provider 分桶后交给 source。
 */

/** 余额段的着色语义 */
export type Tone = "normal" | "warning" | "error" | "dim";

/** 塞进 footer 成本段位置的内容 */
export interface BalanceView {
  text: string;
  tone?: Tone;
}

/** footer 只关心模型的最小信息 */
export interface ModelLike {
  provider?: string;
  id?: string;
  reasoning?: boolean;
}

/** 单条 usage 记录，用于会话消耗与峰谷重算 */
export interface UsageCall {
  /** 毫秒时间戳（来自 session entry 的 timestamp） */
  timestamp: number;
  /** assistant 消息的 provider；usage 类条目也有 */
  provider?: string;
  /** 实际响应的模型（可能被路由） */
  model?: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** pi 按 models.json 单价算出的成本（chatECNU 口径下数值≈credits） */
  cost: number;
}

/** 一份用量合计 */
export interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
}

/** 整个会话的用量视图 */
export interface SessionUsage {
  /** 全部 entry 的合计（与内置 footer 同口径） */
  total: UsageTotals;
  /** 按 provider 分桶（assistant 消息与 usage 条目） */
  byProvider: Map<string, UsageTotals>;
  /** 逐条记录，供峰谷重算 */
  calls: UsageCall[];
  /** 最近一条 assistant 消息的缓存命中率（0–100），无缓存读写时为 undefined */
  latestCacheHitRate?: number;
}

/** provider 的请求凭据（由 ctx.modelRegistry.getProviderAuth() 解析） */
export interface ModelAuth {
  apiKey?: string;
  headers?: Record<string, string>;
  baseUrl?: string;
}

/** source 运行时依赖的环境（便于单测注入假实现） */
export interface SourceEnv {
  model: ModelLike | undefined;
  /** 解析 provider 凭据；OAuth 由 pi 负责刷新 */
  getAuth(provider: string): Promise<ModelAuth | undefined>;
  now(): number;
}

/** 一个 provider 的余额数据源 */
export interface BalanceSource {
  /** source 标识，也用于日志/详情 */
  readonly id: string;
  /** 归属该 source 的 provider id 列表（用于从 branch 用量里取桶） */
  readonly providerIds: readonly string[];

  /** 当前模型是否由该 source 负责；false 时 footer 回退到内置 $cost 显示 */
  matches(model: ModelLike | undefined): boolean;

  /** 同步渲染余额段；无数据返回 null */
  render(env: SourceEnv, usage: SessionUsage | null): BalanceView | null;

  /** 缓存过期时在后台刷新（同步返回，不阻塞渲染） */
  ensureFresh(env: SourceEnv): void;

  /** 强制刷新（/balance 命令） */
  refresh(env: SourceEnv): Promise<void>;

  /** /balance 命令的详情行 */
  describe(env: SourceEnv, usage: SessionUsage | null): string[];

  /** 清理定时器等资源 */
  dispose(): void;
}

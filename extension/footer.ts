/**
 * 自定义 footer —— DESIGN.md §2
 *
 * 逐条对齐 pi 1.8.0 的 dist/modes/interactive/components/footer.js：
 * - 统计口径：扫 ctx.sessionManager.getEntries()（整个会话，不是当前 branch），
 *   累加 usage 条目 / assistant 消息 / 带 usage 的 toolResult / compaction+summary；
 * - 统计结果按 (sessionId, leafId, entryCount, model) 缓存，避免每帧全扫；
 * - 成本段换成 BalanceSource 的余额段，没有匹配 source 时回退内置 $cost / (sub)；
 * - 上下文 %、thinking 级别、provider 前缀、扩展状态行、截断策略均与内置一致。
 *
 * 与内置版的三处已知差异（pi 没有给扩展暴露对应接口）：
 * 1. 虚拟模型的 “→ 路由模型” 后缀不显示（扩展拿不到 session.routedModel，
 *    而 assistant 消息的 responseModel 在 chatECNU 下经常与模型名不同，不能拿来近似）；
 * 2. 实验特性标记 “xp” 不显示（areExperimentalFeaturesEnabled 未导出）；
 * 3. 自动压缩标记 (auto) 用 pi.getSettings().compaction.enabled 近似。
 */

import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { formatCwdForFooter, formatTokens, layoutStatsLine, sanitizeStatusText } from "./render.ts";
import type { BalanceSource, BalanceView, SessionUsage, SourceEnv, UsageCall, UsageTotals } from "./types.ts";

/** 移植基线：pi-coding-agent 1.8.0（升级时对照内置 footer.js 检查漂移） */
export const PI_BASELINE = "1.8.0";

export interface FooterInstallOptions {
  sources: BalanceSource[];
  env: SourceEnv;
  /** 自动压缩是否开启（用于 (auto) 标记） */
  autoCompactEnabled(): boolean;
  /** 订阅制模型判断（用于回退时的 (sub) 后缀） */
  isSubscriptionModel?(provider: string | undefined): boolean;
}

interface StatsCache {
  sessionId: string;
  leafId: string | null;
  entryCount: number;
  modelKey: string;
  usage: SessionUsage;
}

export interface FooterHandle {
  /** 数据变化后请求重绘（footer 只在下一帧读取快照） */
  requestRender(): void;
  /** 会话用量快照；/balance 命令复用，保证详情与 footer 显示同口径 */
  getUsage(): SessionUsage;
}

export function installFooter(ctx: any, options: FooterInstallOptions): FooterHandle {
  const { sources, env, autoCompactEnabled } = options;
  let currentTui: any = null;
  let cache: StatsCache | null = null;

  const getUsage = (): SessionUsage => {
    const sm = ctx.sessionManager;
    const sessionId = sm.getSessionId();
    const leafId = sm.getLeafId();
    const entries = sm.getEntries();
    const modelKey = `${ctx.model?.provider ?? ""}/${ctx.model?.id ?? ""}`;
    if (
      cache &&
      cache.sessionId === sessionId &&
      cache.leafId === leafId &&
      cache.entryCount === entries.length &&
      cache.modelKey === modelKey
    ) {
      return cache.usage;
    }
    const usage = scanUsage(entries);
    cache = { sessionId, leafId, entryCount: entries.length, modelKey, usage };
    return usage;
  };

  ctx.ui.setFooter((tui: any, theme: any, footerData: any) => {
    currentTui = tui;
    const unsubBranch = footerData.onBranchChange?.(() => tui.requestRender());

    return {
      dispose() {
        unsubBranch?.();
      },
      invalidate() {},
      render(width: number): string[] {
        const usage = getUsage();
        const state = ctx.model;
        const contextUsage = ctx.getContextUsage?.();
        const contextWindow = contextUsage?.contextWindow ?? state?.contextWindow ?? 0;
        const contextPercentValue = contextUsage?.percent ?? 0;
        const contextPercent = contextUsage?.percent !== null && contextUsage?.percent !== undefined
          ? contextPercentValue.toFixed(1)
          : "?";

        // --- 路径行：~/ 缩写 + git 分支 + 会话名 ---
        let pwd = formatCwdForFooter(
          ctx.sessionManager.getCwd?.() ?? ctx.cwd ?? process.cwd(),
          process.env.HOME || process.env.USERPROFILE,
        );
        const branch = footerData.getGitBranch?.();
        if (branch) pwd = `${pwd} (${branch})`;
        const sessionName = ctx.sessionManager.getSessionName?.();
        if (sessionName) pwd = `${pwd} • ${sessionName}`;
        const pwdLine = truncateToWidth(theme.fg("dim", pwd), width, theme.fg("dim", "..."));

        // --- 统计行左侧：token 统计 ---
        const parts: Array<{ text: string; dim: boolean }> = [];
        const t = usage.total;
        if (t.input) parts.push({ text: `↑${formatTokens(t.input)}`, dim: true });
        if (t.output) parts.push({ text: `↓${formatTokens(t.output)}`, dim: true });
        if (t.cacheRead) parts.push({ text: `R${formatTokens(t.cacheRead)}`, dim: true });
        if (t.cacheWrite) parts.push({ text: `W${formatTokens(t.cacheWrite)}`, dim: true });
        if ((t.cacheRead > 0 || t.cacheWrite > 0) && usage.latestCacheHitRate !== undefined) {
          parts.push({ text: `CH${usage.latestCacheHitRate.toFixed(1)}%`, dim: true });
        }

        // --- 成本段位置：余额段（无 source 时回退内置 $cost / (sub)） ---
        const source = sources.find((s) => s.matches(state));
        let balance: BalanceView | null = null;
        if (source) {
          source.ensureFresh(env);
          balance = source.render(env, usage);
        }
        if (balance) {
          const tone = balance.tone ?? "normal";
          const colored =
            tone === "warning" ? theme.fg("warning", balance.text)
            : tone === "error" ? theme.fg("error", balance.text)
            : tone === "dim" ? theme.fg("dim", balance.text)
            : balance.text;
          parts.push({ text: colored, dim: tone === "normal" });
        } else {
          const usingSubscription =
            state?.provider === "kimi-coding" || options.isSubscriptionModel?.(state?.provider) === true;
          if (t.cost || usingSubscription) {
            parts.push({
              text: `$${t.cost.toFixed(3)}${usingSubscription ? " (sub)" : ""}`,
              dim: true,
            });
          }
        }

        // --- 上下文 %：>90 error，>70 warning，压缩后显示 ? ---
        const autoIndicator = autoCompactEnabled() ? " (auto)" : "";
        const contextPercentDisplay =
          contextPercent === "?"
            ? `?/${formatTokens(contextWindow)}${autoIndicator}`
            : `${contextPercent}%/${formatTokens(contextWindow)}${autoIndicator}`;
        const contextColored =
          contextPercentValue > 90
            ? theme.fg("error", contextPercentDisplay)
            : contextPercentValue > 70
              ? theme.fg("warning", contextPercentDisplay)
              : contextPercentDisplay;
        parts.push({ text: contextColored, dim: contextPercentValue <= 70 });

        // 逐段上 dim：内置版是把整段套进 dim，中间被彩色段的 reset 冲掉；
        // 这里逐段着色，视觉等价且不依赖 reset 顺序。
        let statsLeft = parts.map((p) => (p.dim ? theme.fg("dim", p.text) : p.text)).join(" ");
        if (visibleWidth(statsLeft) > width) {
          statsLeft = truncateToWidth(statsLeft, width, "...");
        }

        // --- 右侧：模型名 + thinking 级别，多 provider 时加 (provider) ---
        const modelName = state?.id || "no-model";
        let rightSideWithoutProvider = modelName;
        if (state?.reasoning) {
          const thinkingLevel = ctx.thinkingLevel || "off";
          rightSideWithoutProvider =
            thinkingLevel === "off" ? `${modelName} • thinking off` : `${modelName} • ${thinkingLevel}`;
        }
        let rightSide = rightSideWithoutProvider;
        if (footerData.getAvailableProviderCount?.() > 1 && state) {
          rightSide = `(${state.provider}) ${rightSideWithoutProvider}`;
          const statsLeftWidth = visibleWidth(statsLeft);
          if (statsLeftWidth + 2 + visibleWidth(rightSide) > width) {
            rightSide = rightSideWithoutProvider;
          }
        }
        const rightColored = theme.fg("dim", rightSide);

        const statsLine = layoutStatsLine(statsLeft, rightColored, width);
        const lines = [pwdLine, statsLine];

        // --- 扩展状态行：按 key 排序 + 压成单行 ---
        const statuses = footerData.getExtensionStatuses?.();
        if (statuses && statuses.size > 0) {
          const sorted = Array.from(statuses.entries() as Iterable<[string, string]>)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([, text]) => sanitizeStatusText(text));
          lines.push(truncateToWidth(sorted.join(" "), width, theme.fg("dim", "...")));
        }
        return lines;
      },
    };
  });

  return {
    requestRender() {
      currentTui?.requestRender?.();
    },
    getUsage,
  };
}

/**
 * 扫会话条目，产出与内置 footer 同口径的用量。
 * 这里刻意不缓存、不做 I/O，纯函数，单测直接喂假的 entries。
 */
export function scanUsage(entries: readonly any[]): SessionUsage {
  const total = createTotals();
  const byProvider = new Map<string, UsageTotals>();
  const calls: UsageCall[] = [];
  let latestCacheHitRate: number | undefined;

  const add = (bucket: UsageTotals, usage: any) => {
    bucket.input += usage.input ?? 0;
    bucket.output += usage.output ?? 0;
    bucket.cacheRead += usage.cacheRead ?? 0;
    bucket.cacheWrite += usage.cacheWrite ?? 0;
    bucket.cost += usage.cost?.total ?? 0;
  };
  const bucketFor = (provider: string): UsageTotals => {
    let b = byProvider.get(provider);
    if (!b) {
      b = createTotals();
      byProvider.set(provider, b);
    }
    return b;
  };
  const call = (entry: any, provider: string | undefined, model: string | undefined, usage: any) => {
    calls.push({
      timestamp: parseTimestamp(entry?.timestamp),
      provider,
      model,
      input: usage.input ?? 0,
      output: usage.output ?? 0,
      cacheRead: usage.cacheRead ?? 0,
      cacheWrite: usage.cacheWrite ?? 0,
      cost: usage.cost?.total ?? 0,
    });
  };

  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.type === "usage") {
      const provider = typeof entry.provider === "string" ? entry.provider : undefined;
      add(total, entry.usage ?? {});
      if (provider) add(bucketFor(provider), entry.usage ?? {});
      call(entry, provider, typeof entry.model === "string" ? entry.model : undefined, entry.usage ?? {});
    } else if (entry.type === "message" && entry.message?.role === "assistant") {
      const msg = entry.message;
      const usage = msg.usage;
      if (!usage) continue;
      add(total, usage);
      const provider = typeof msg.provider === "string" ? msg.provider : undefined;
      if (provider) add(bucketFor(provider), usage);
      call(entry, provider, msg.responseModel ?? msg.model, usage);
      const promptTokens = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
      latestCacheHitRate = promptTokens > 0 ? ((usage.cacheRead ?? 0) / promptTokens) * 100 : undefined;
    } else if (entry.type === "message" && entry.message?.role === "toolResult" && entry.message.usage) {
      add(total, entry.message.usage);
    } else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
      add(total, entry.usage);
    }
  }

  return { total, byProvider, calls, latestCacheHitRate };
}

function createTotals(): UsageTotals {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
}

function parseTimestamp(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return ms;
  }
  return Date.now();
}

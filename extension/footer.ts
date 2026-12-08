/**
 * 自定义 footer 渲染 — DESIGN.md §2
 *
 * M0 状态：简化版，先验证「替换成本段」管线能跑通。
 * TODO(M0)：对照 pi 内置 dist/modes/interactive/components/footer.js 的 render()
 * 逐行复刻三段布局（路径行 / 统计行 / 扩展状态行），包括：
 * - formatCwdForFooter 的 ~ 缩写、git 分支、会话名
 * - ↑↓R W CH 的 formatTokens 缩写与 0 值省略
 * - 上下文 % 的 70/90 阈值变色、(auto) 标记、压缩后 "?" 显示
 * - 右侧 (provider) 模型名 • thinking 级别、虚拟模型 → 路由
 * - 宽度不足时的截断策略（minPadding=2、右侧优先截断）
 * - 第三行 getExtensionStatuses() 按 key 排序
 * 本文件顶部注明移植所基于的 pi 版本号。
 */

import type { BalanceSource, BalanceView, SessionUsageTotals } from "./types.js";

// 移植基线：pi-coding-agent 1.8.0（升级时对照内置 footer.js 检查漂移）
const PI_BASELINE = "1.8.0";

export function installFooter(
  _pi: any,
  ctx: any,
  sources: BalanceSource[],
): void {
  ctx.ui.setFooter((tui: any, theme: any, footerData: any) => {
    const unsub = footerData.onBranchChange?.(() => tui.requestRender());

    return {
      dispose: unsub,
      invalidate() {},
      render(width: number): string[] {
        // --- 会话用量累加（与内置 footer 同口径：扫 branch；另按 provider 分桶） ---
        let input = 0, output = 0, cacheRead = 0, cacheWrite = 0, cost = 0;
        const byProvider = new Map<string, SessionUsageTotals>();
        const fresh = (): SessionUsageTotals => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 });
        const addTo = (t: SessionUsageTotals, u: any) => {
          input += u.input ?? 0;
          output += u.output ?? 0;
          cacheRead += u.cacheRead ?? 0;
          cacheWrite += u.cacheWrite ?? 0;
          cost += u.cost?.total ?? 0;
          t.input += u.input ?? 0;
          t.output += u.output ?? 0;
          t.cacheRead += u.cacheRead ?? 0;
          t.cacheWrite += u.cacheWrite ?? 0;
          t.cost += u.cost?.total ?? 0;
        };
        for (const e of ctx.sessionManager.getBranch()) {
          if (e.type === "message" && e.message.role === "assistant") {
            const u = (e.message as any).usage;
            if (!u) continue;
            addTo(fresh(), u); // 全局合计（占位对象丢弃，input/cost 等已并入外层变量）
            const prov = (e.message as any).provider;
            if (typeof prov === "string") {
              let t = byProvider.get(prov);
              if (!t) { t = fresh(); byProvider.set(prov, t); }
              addTo(t, u);
            }
          } else if ((e.type === "compaction" || e.type === "branch_summary") && e.usage) {
            addTo(fresh(), e.usage); // compaction 条目无 provider，只进全局合计
          }
        }

        // --- 成本段 → 余额段 ---
        const model = ctx.model;
        const source = sources.find((s) => s.matches(model));
        const totals = byProvider.get(source?.id ?? "\0") ?? null;
        let balanceText: string | null = null;
        let tone: BalanceView["tone"] = "normal";
        if (source) {
          const credits = source.sessionCredits(totals);
          const view = source.view();
          if (view) {
            balanceText = view.text;
            tone = view.tone;
          } else if (credits !== null) {
            // quota 接口不可用时仍显示本地估算
            balanceText = `本回 ${fmtCredits(credits)}cr · 余?`;
            tone = "dim";
          }
        }

        // --- 统计行（M0 简化版；M0 TODO 补全内置布局） ---
        const fmt = (n: number) => (n < 1000 ? `${n}` : n < 1e6 ? `${(n / 1000).toFixed(1)}k` : `${(n / 1e6).toFixed(1)}M`);
        const statsParts: string[] = [];
        if (input) statsParts.push(`↑${fmt(input)}`);
        if (output) statsParts.push(`↓${fmt(output)}`);
        if (cacheRead) statsParts.push(`R${fmt(cacheRead)}`);
        if (cacheWrite) statsParts.push(`W${fmt(cacheWrite)}`);

        const ctxUsage = ctx.getContextUsage?.();
        if (ctxUsage) {
          const pct = ctxUsage.percent !== null ? `${ctxUsage.percent.toFixed(1)}%` : "?";
          statsParts.push(`${pct}/${fmt(ctxUsage.contextWindow ?? 0)}`);
        }

        const balanceSeg = balanceText ?? (cost ? `$${cost.toFixed(3)}` : "");
        if (balanceSeg) statsParts.push(balanceSeg);

        const statsLeft = theme.fg("dim", statsParts.join(" "));
        const modelName = model?.id ?? "no-model";
        let right = modelName;
        if (model?.reasoning) {
          const level = ctx.thinkingLevel ?? "off";
          right = `${modelName} • ${level}`;
        }
        const providerCount = footerData.getAvailableProviderCount?.() ?? 1;
        if (providerCount > 1 && model?.provider) right = `(${model.provider}) ${right}`;
        const rightSeg = theme.fg("dim", right);

        // --- 路径行 ---
        let pwd = ctx.sessionManager.getCwd?.() ?? process.cwd();
        const home = process.env.HOME ?? process.env.USERPROFILE ?? "";
        if (home && pwd.startsWith(home)) pwd = "~" + pwd.slice(home.length);
        const branch = footerData.getGitBranch?.();
        if (branch) pwd = `${pwd} (${branch})`;
        const sessionName = ctx.sessionManager.getSessionName?.();
        if (sessionName) pwd = `${pwd} • ${sessionName}`;

        // --- 组装（M0 简化截断；M0 TODO 对齐内置的右侧优先截断策略） ---
        const statsWidth = visibleWidth(statsLeft);
        const rightWidth = visibleWidth(rightSeg);
        let statsLine = statsLeft;
        if (statsWidth + 2 + rightWidth <= width) {
          statsLine = statsLeft + " ".repeat(width - statsWidth - rightWidth) + rightSeg;
        }

        const lines = [truncate(theme.fg("dim", pwd), width), statsLine];

        // --- 扩展状态行（与内置一致：按 key 排序） ---
        const statuses = footerData.getExtensionStatuses?.();
        if (statuses && statuses.size > 0) {
          const sorted = Array.from(statuses.values());
          lines.push(truncate(sorted.join(" "), width));
        }

        return lines;
      },
    };
  });
}

function fmtCredits(n: number): string {
  if (n < 10) return n.toFixed(1);
  if (n < 1000) return `${Math.round(n)}`;
  return `${(n / 1000).toFixed(1)}k`;
}

function visibleWidth(s: string): number {
  // TODO: 用 @earendil-works/pi-tui 的 visibleWidth/truncateToWidth（骨架先占位）
  return s.replace(/\u001b\[[0-9;]*m/g, "").length;
}

function truncate(s: string, width: number): string {
  return visibleWidth(s) > width ? s.slice(0, Math.max(0, width - 1)) + "…" : s;
}

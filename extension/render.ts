/**
 * footer 渲染的纯函数层
 *
 * 逐条对齐 pi 1.8.0 的 dist/modes/interactive/components/footer.js：
 * - formatTokens：1000 / 10000 / 1M / 10M 四档，和内置一致；
 * - formatCwdForFooter：只有 cwd 位于 home 之内才缩写成 ~（用 path.relative 判断，
 *   不能用 startsWith，否则 /home/foo2 会被误判成 /home/foo 的子目录）；
 * - sanitizeStatusText：扩展状态行压成单行；
 * - layoutStatsLine：左侧统计 + 右侧模型，minPadding=2，宽度不足时优先截断右侧。
 *
 * 这些函数不依赖 pi 运行时，单测直接覆盖。
 */

import { relative, resolve, sep, isAbsolute } from "node:path";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

/** 与内置 footer 完全一致的数字缩写 */
export function formatTokens(count: number): string {
  if (count < 1000) return count.toString();
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1000000) return `${Math.round(count / 1000)}k`;
  if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
  return `${Math.round(count / 1000000)}M`;
}

/** 与内置 footer 一致的 home 缩写 */
export function formatCwdForFooter(cwd: string, home?: string): string {
  if (!home) return cwd;
  const resolvedCwd = resolve(cwd);
  const resolvedHome = resolve(home);
  const relativeToHome = relative(resolvedHome, resolvedCwd);
  const isInsideHome =
    relativeToHome === "" ||
    (relativeToHome !== ".." && !relativeToHome.startsWith(`..${sep}`) && !isAbsolute(relativeToHome));
  if (!isInsideHome) return cwd;
  return relativeToHome === "" ? "~" : `~${sep}${relativeToHome}`;
}

/** 扩展状态行：换行/制表符压成空格，连续空格合并 */
export function sanitizeStatusText(text: string): string {
  return text
    .replace(/[\r\n\t]/g, " ")
    .replace(/ +/g, " ")
    .trim();
}

/**
 * 统计行的左右拼接。
 * statsLeft 可能已带着色码（上下文%、余额段），所以按可见宽度对齐。
 * 放不下时优先压缩右侧，右侧一点空间都没有就只留左侧（内置逻辑）。
 */
export function layoutStatsLine(statsLeft: string, rightSide: string, width: number, minPadding = 2): string {
  const statsLeftWidth = visibleWidth(statsLeft);
  const rightSideWidth = visibleWidth(rightSide);
  if (statsLeftWidth + minPadding + rightSideWidth <= width) {
    return statsLeft + " ".repeat(width - statsLeftWidth - rightSideWidth) + rightSide;
  }
  const availableForRight = width - statsLeftWidth - minPadding;
  if (availableForRight > 0) {
    const truncatedRight = truncateToWidth(rightSide, availableForRight, "");
    const truncatedRightWidth = visibleWidth(truncatedRight);
    return statsLeft + " ".repeat(Math.max(0, width - statsLeftWidth - truncatedRightWidth)) + truncatedRight;
  }
  return statsLeft;
}

/** 一行的截断（内置用的是带 dim 省略号的 truncateToWidth） */
export function truncateLine(text: string, width: number, ellipsis: string): string {
  return truncateToWidth(text, width, ellipsis);
}

/** credits 数字：<100 保留 1 位小数，<10000 取整，再大用 k */
export function formatCredits(n: number): string {
  if (!Number.isFinite(n)) return "?";
  if (n < 100) return n.toFixed(1);
  if (n < 10000) return `${Math.round(n)}`;
  return `${(n / 1000).toFixed(1)}k`;
}

/**
 * pi-footer-balance — footer 成本段换成余额展示
 *
 * 设计见 ../DESIGN.md。当前是 M0 骨架：
 * - footer 布局复刻还是 TODO（先用简化版验证管线）
 * - chatECNU source 已能拉 /quota + 累加会话 credits（待验证 cost 单位假设）
 * - Codex source 是占位，等 M2 调查结论
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ChatECNUBalanceSource } from "./sources/chatecnu.js";
import { CodexBalanceSource } from "./sources/codex.js";
import { installFooter } from "./footer.js";

interface FooterBalanceSettings {
  enabled?: boolean;
  chatECNU?: { quotaTtlSeconds?: number; showSessionCredits?: boolean };
  openaiCodex?: { enabled?: boolean };
}

export default function (pi: ExtensionAPI) {
  const settings: FooterBalanceSettings = {}; // TODO M1: 从 settings.json 读 "footerBalance"
  const sources = [
    new ChatECNUBalanceSource(settings.chatECNU ?? {}),
    ...(settings.openaiCodex?.enabled === false ? [] : [new CodexBalanceSource()]),
  ];

  let installed = settings.enabled !== false;

  const apply = (ctx: any) => {
    if (installed) installFooter(pi, ctx, sources);
    else ctx.ui.setFooter(undefined);
  };

  pi.on("session_start", (_event, ctx) => apply(ctx));

  // assistant 消息落盘后：会话 credits 随之更新；quota 缓存过期则后台刷新
  pi.on("message_end", async (event: any, ctx: any) => {
    if (event.message?.role !== "assistant") return;
    for (const s of sources) await s.onMessageEnd?.();
    ctx.ui.requestRender?.();
  });

  pi.registerCommand("balance", {
    description: "刷新并显示各 provider 的余额/额度详情",
    async handler(_args, ctx) {
      const lines: string[] = [];
      for (const s of sources) {
        if (!s.matches(ctx.model)) continue;
        await s.refresh();
        lines.push(...(await s.describe?.() ?? [`${s.id}: 无详情`]));
      }
      ctx.ui.notify(lines.length ? lines.join("\n") : "当前模型没有余额源（保持 $cost 显示）", "info");
    },
  });
}

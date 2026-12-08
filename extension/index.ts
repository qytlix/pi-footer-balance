/**
 * pi-footer-balance —— 把 footer 的成本段换成按 provider 的余额展示
 *
 * 设计见 ../DESIGN.md。装配顺序：
 * 1. 读配置（settings.ts），按配置建 sources；
 * 2. session_start 时重读配置并装 footer（项目级配置要等 project trust 确定）；
 * 3. 事件：after_provider_response / provider_stream_event 喂 Codex 抓头；
 *    message_end / model_select 触发后台刷新与重绘；
 * 4. /balance 命令：强制刷新并打印详情。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { installFooter, type FooterHandle } from "./footer.ts";
import { DEFAULT_CONFIG, loadConfig, type FooterBalanceConfig } from "./settings.ts";
import { ChatECNUBalanceSource } from "./sources/chatecnu.ts";
import { CodexBalanceSource } from "./sources/codex.ts";
import type { BalanceSource, ModelAuth, SourceEnv } from "./types.ts";

export default function (pi: ExtensionAPI) {
  // 加载期不能调用 pi 的 action 方法（getSettings 会抛“runtime not initialized”），
  // 所以先用默认配置建 source，session_start 再按真实配置重建。
  let config: FooterBalanceConfig = structuredClone(DEFAULT_CONFIG);
  let sources: BalanceSource[] = buildSources(config);
  let footer: FooterHandle | null = null;
  let ctx: any = null;

  const env = (): SourceEnv => ({
    model: ctx?.model,
    now: () => Date.now(),
    getAuth: async (provider: string): Promise<ModelAuth | undefined> => {
      if (!ctx?.modelRegistry?.getProviderAuth) return undefined;
      const result = await ctx.modelRegistry.getProviderAuth(provider);
      if (!result?.auth) return undefined;
      return {
        apiKey: result.auth.apiKey,
        headers: result.auth.headers as Record<string, string> | undefined,
        baseUrl: result.auth.baseUrl,
      };
    },
  });

  const rebuild = (c: FooterBalanceConfig) => {
    for (const s of sources) s.dispose();
    config = c;
    sources = buildSources(c);
  };

  const codexSource = (): CodexBalanceSource | undefined =>
    sources.find((s): s is CodexBalanceSource => s instanceof CodexBalanceSource);

  const autoCompactEnabled = (): boolean => {
    try {
      return pi.getSettings?.()?.compaction?.enabled !== false;
    } catch {
      return true;
    }
  };

  const isSubscriptionModel = (provider: string | undefined): boolean => {
    const model = ctx?.model;
    if (!model?.provider || model.provider !== provider) return false;
    try {
      return ctx.modelRegistry?.isUsingOAuth?.(model) === true;
    } catch {
      return false;
    }
  };

  pi.on("session_start", (_event, sessionCtx) => {
    ctx = sessionCtx;
    let trusted = false;
    try {
      trusted = sessionCtx.isProjectTrusted?.() === true;
    } catch {
      trusted = false;
    }
    rebuild(loadConfig(pi as any, trusted));

    if (!config.enabled) {
      sessionCtx.ui.setFooter(undefined);
      footer = null;
      return;
    }
    footer = installFooter(sessionCtx, { sources, env: env(), autoCompactEnabled, isSubscriptionModel });
  });

  // Codex 配额只靠被动抓取：响应头（SSE 传输）或流事件
  pi.on("after_provider_response", (event: any) => {
    const codex = codexSource();
    if (!codex || event.status >= 400) return;
    codex.ingestHeaders(event.headers ?? {});
    footer?.requestRender();
  });

  pi.on("provider_stream_event", (event: any) => {
    const codex = codexSource();
    if (!codex || event?.provider !== "openai-codex") return;
    codex.ingestStreamEvent(event.data);
    footer?.requestRender();
  });

  // assistant 消息落盘后：本地用量随之变化，缓存过期的额度后台刷新
  pi.on("message_end", (event: any) => {
    if (event.message?.role !== "assistant") return;
    const source = sources.find((s) => s.matches(ctx?.model));
    if (source) source.ensureFresh(env());
    footer?.requestRender();
  });

  pi.on("model_select", () => {
    const source = sources.find((s) => s.matches(ctx?.model));
    if (source) source.ensureFresh(env());
    footer?.requestRender();
  });

  pi.registerCommand("balance", {
    description: "刷新并显示当前 provider 的余额/额度详情",
    async handler(_args, commandCtx) {
      if (commandCtx) ctx = commandCtx;
      const currentEnv = env();
      // 复用 footer 的用量快照，保证详情的"本会话消耗"与 footer 的"本回"同口径
      const usage = footer?.getUsage() ?? null;
      const matched = sources.filter((s) => s.matches(ctx?.model));
      const lines: string[] = [];
      if (matched.length === 0) {
        const model = ctx?.model;
        lines.push(
          model
            ? `${model.provider}/${model.id} 没有余额源，footer 保持 $cost 显示`
            : "当前没有激活模型，footer 保持 $cost 显示",
        );
        for (const s of sources) {
          lines.push(...s.describe(currentEnv, usage));
        }
      } else {
        for (const source of matched) {
          await source.refresh(currentEnv);
          lines.push(...source.describe(currentEnv, usage));
        }
      }
      footer?.requestRender();
      commandCtx.ui.notify(lines.join("\n"), "info");
    },
  });
}

function buildSources(config: FooterBalanceConfig): BalanceSource[] {
  const list: BalanceSource[] = [];
  if (config.enabled) list.push(new ChatECNUBalanceSource(config.chatECNU));
  if (config.enabled && config.openaiCodex.enabled) {
    list.push(new CodexBalanceSource(config.openaiCodex));
  }
  return list;
}

# Codex 额度数据源调查结论

调查日期：2026-12-08，环境：pi 1.8.0 + openai-codex（ChatGPT 订阅），本机通过 TUN 访问 chatGPT。

## 结论

**用 `provider_stream_event` 里的 `codex.rate_limits` 事件。** 它是被动数据，WebSocket 传输也会发，不额外请求、不额外碰账号。

实测方法：临时扩展只记录事件类型与结构（不记录任何 token/账号标识），跑一次 `pi -p` 的最小对话。

事件结构（`data` 字段，键名与类型已实测）：

```jsonc
{
  "type": "codex.rate_limits",
  "plan_type": "plus",
  "rate_limits": {
    "allowed": true,
    "limit_reached": false,
    "primary": {
      "used_percent": 21.5,
      "window_minutes": 300,
      "reset_after_seconds": 3600,
      "reset_at": 1796718000          // Unix 秒
    },
    "secondary": {                     // 结构同上，window_minutes = 10080（7 天）
      "used_percent": 8,
      "window_minutes": 10080,
      "reset_after_seconds": 86400,
      "reset_at": 1796804400
    }
  },
  "code_review_rate_limits": { /* 同结构，本扩展不用 */ },
  "additional_rate_limits": { /* 同结构，本扩展不用 */ },
  "credits": { "has_credits": true, "unlimited": false, "balance": "120.5" },
  "promo": { "message": "..." }
}
```

要点：

- 事件在 `response.created` 之前到达，即每个回合开头发一次，等于每次对话顺带刷新。
- `credits.balance` 是字符串。
- `reset_at` 是 Unix 秒，另有 `reset_after_seconds` 可算相对时间。
- `plan_type` 可用来区分套餐，但本扩展不展示。

## 为什么不走另外两条路

| 方案 | 结论 |
|---|---|
| `after_provider_response` 抓 `x-codex-*` 响应头 | 仅 SSE 传输触发；pi 默认 WebSocket，普通会话里拿不到。作为兜底保留（`ingestHeaders`），不依赖它。 |
| 主动 GET 未公开的 backend 用量端点 | 放弃。需要把 OAuth access token 发给非公开接口，属于额外账号风险；端点路径也无法从 pi 或 codex-rs 稳定确认。 |
| 解析 429 错误里的 `resets_at` | 只在已经撞墙时才有数据，不能用于常态显示。 |

## 已知限制

- WebSocket 连接刚建立、还没收到 `codex.rate_limits` 时没有数据，footer 显示 `5h? · 7d?`（dim）。
- 服务端给的是 `used_percent`，footer 展示的是剩余量（`100 - used_percent`），`/balance` 里两者都给。
- 百分比是服务端口径，本扩展不做本地推算。
- 若上游改了事件名或字段，source 会退回占位文本，不会崩：`parseRateWindow` 认不出结构就忽略该事件。

## 复现方法

```bash
cat > /tmp/codex-probe.ts <<'EOF'
import { appendFileSync } from "node:fs";
export default function (pi: any) {
  pi.on("provider_stream_event", (e: any) => {
    if (e?.data?.type === "codex.rate_limits") {
      appendFileSync("/tmp/codex-probe.log", JSON.stringify(e.data) + "\n");
    }
  });
}
EOF
pi -p -e /tmp/codex-probe.ts --no-session --no-tools "hi" >/dev/null
```

注意：这份输出包含账号相关字段（`credits.balance` 等），只在本机查看，不要贴进 issue 或提交。

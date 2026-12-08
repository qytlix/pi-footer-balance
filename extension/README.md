# pi-footer-balance

pi-coding-agent 扩展：把 footer 的成本段替换为按 provider 的余额/额度展示。

## 显示效果

```
chatECNU：本回 12.4cr · 余 24.8k/25k
codex：   5h 58% · 7d 82%
其他：    保持内置 $0.123 / (sub)
```

- chatECNU：本次会话消耗的 credits 与剩余额度（峰时消耗按 ×2 计）
- openai-codex：5 小时、7 天窗口的剩余百分比
- 低余额自动变色：chatECNU 剩余 ≤10% 黄、≤2% 红；Codex 剩余 ≤25% 黄、≤10% 红

## 安装

```bash
pi install pi-footer-balance
```

安装后重启 pi 生效。

## 配置

配置文件位于 `~/.pi/agent/footer-balance.json`，可选，全部有默认值：

```json
{
  "enabled": true,
  "chatECNU": {
    "quotaTtlSeconds": 60,
    "showSessionCredits": true,
    "warningPercent": 10,
    "errorPercent": 2,
    "peak": { "enabled": true, "multiplier": 2, "startHour": 8, "endHour": 22 }
  },
  "openaiCodex": { "enabled": true, "source": "headers" }
}
```

## /balance 命令

强制刷新并打印：窗口剩余、资源包、重置时间、本会话消耗、最近一次失败原因。

## 已知限制

- WebSocket 会话刚建立、尚未收到 `codex.rate_limits` 事件时显示 `5h? · 7d?`。
- 虚拟模型的路由后缀和实验特性标记暂不显示（pi 未向扩展暴露对应接口）。
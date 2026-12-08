# pi-footer-balance

这是一个pi-coding-agent插件，许愿式编程测试。希望定制pi的footer显示更好的余额。

以下均为agent讨论结果，并全部由agent撰写。

## 愿望

pi 的 footer 中，把**成本段**（`$0.123` / `(sub)`）换成**余额展示**，其余部分不变：

- 展示**本次对话消耗的额度** + **剩余额度**
- 按 provider 区分：
  - **Codex 订阅**（openai-codex）：显示 5 小时额度、7 天额度（如 `5h 42% · 7d 18%`）
  - **chatECNU**：显示本次会话消耗的 credits、剩余 credits（如 `本回 12.4cr · 余 24.9k/25k`）
  - 其他 provider（llama-local 等）：无额度概念，保持原样显示 `$cost`

## 可行性结论

| 部分 | 结论 |
|---|---|
| 替换 footer 成本段 | ✅ `ctx.ui.setFooter()` 可整体替换 footer，官方有 `custom-footer.ts` 示例；代价是要移植内置 footer 的渲染逻辑（见 DESIGN.md §2） |
| chatECNU 本次消耗 | ✅ 扫 `ctx.sessionManager.getBranch()` 累加 assistant 消息的 `usage.cost`；models.json 里 chatECNU 的 cost 单价已按 credits/1M 设置，数值上≈credits（待验证，见 DESIGN.md §4.2） |
| chatECNU 剩余额度 | ✅ `GET https://chat.ecnu.edu.cn/open/api/v1/quota`（Bearer = models.json 里的 apiKey），返回 7 天窗口 limit/used/remaining/reset_at + 资源包。EduWork 华师版插件就是这么做的（源码在 ~/Documents/github/EduWork-ECNU/edition/plugins/ecnu-account-resources/） |
| Codex 5h/7d 额度 | ⚠️ 数据源待验证。pi 的 codex provider 默认 WebSocket 传输，`after_provider_response` 头事件不触发；候选方案见 DESIGN.md §5 |

## 目录结构

```
pi-footer-balance/
├── README.md          # 本文件
├── DESIGN.md          # 详细设计框架
└── extension/         # 扩展骨架（可直接加载开发）
    ├── package.json
    ├── index.ts       # 入口：注册 /balance 命令、装 footer、挂事件
    ├── footer.ts      # 自定义 footer 渲染（M0 从内置版移植）
    ├── types.ts       # BalanceSource 接口
    └── sources/
        ├── chatecnu.ts  # chatECNU 余额源（/quota 轮询 + 会话 credits 估算）
        └── codex.ts     # Codex 额度源（占位，待调查）
```

## 开发加载方式

```bash
# 方式 A：软链到全局扩展目录（改完重启 pi 生效）
ln -s ~/Documents/Ideas/pi-footer-balance/extension ~/.pi/agent/extensions/footer-balance

# 方式 B：本地路径安装为 package
pi install ~/Documents/Ideas/pi-footer-balance/extension
```

（两种方式的精确行为以 pi docs/packages.md、docs/extensions.md 为准，M0 时验证。）

## 前身

`~/Documents/Ideas/chatECNU usage/` 里有个 2026-07 的 cookie 版脚本（ecnu-usage.sh，走 aiconsole.ecnu.edu.cn）。
新方案用 API key 直连 `/open/api/v1/quota`，更干净，旧脚本仅作参考。

## 下一步

从 DESIGN.md §7 的里程碑 M0 开始：先让自定义 footer 完整复刻内置版（只把成本段挖空），验证布局/截断/颜色一致，再接数据源。

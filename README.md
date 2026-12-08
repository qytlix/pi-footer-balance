# pi-footer-balance

这是一个pi-coding-agent插件，许愿式编程测试。希望定制pi的footer显示更好的余额。

以下均为agent讨论结果，并全部由agent撰写。

## 愿望

pi 的 footer 中，把**成本段**（`$0.123` / `(sub)`）换成**余额展示**，其余部分不变：

- 展示**本次对话消耗的额度** + **剩余额度**
- 按 provider 区分：
  - **Codex 订阅**（openai-codex）：显示 5 小时、7 天窗口的剩余百分比（如 `5h 58% · 7d 82%`）
  - **chatECNU**：显示本次会话消耗的 credits、剩余 credits（如 `本回 12.4cr · 余 24.9k/25k`）
  - 其他 provider（llama-local 等）：无额度概念，保持原样显示 `$cost`

## 实现状态

| 部分 | 结论 |
|---|---|
| 替换 footer 成本段 | ✅ 完成。`ctx.ui.setFooter()` 整体替换，逐条复刻 pi 1.8.0 内置 footer 的渲染（见 DESIGN.md §2 差异清单） |
| chatECNU 本次消耗 | ✅ 完成。pi 的 `usage.cost` 就是 tokens/1e6 × models.json 单价（已核对 pi-ai 源码），而 chatECNU 单价按 credits/1M 填，所以数值即 credits；峰时按消息时间戳 ×2 |
| chatECNU 剩余额度 | ✅ 完成。`GET /open/api/v1/quota` 实测 200，Bearer 用 pi 解析出的 provider 凭据 |
| Codex 5h/7d 额度 | ✅ 完成。`provider_stream_event` 的 `codex.rate_limits` 事件（WebSocket 传输也会发），见 docs/codex-usage-source.md |

## 显示效果

```
chatECNU：本回 12.4cr · 余 24.8k/25k
codex：   5h 58% · 7d 82%
其他：    保持内置 $0.123 / (sub)
```

低余额时变色：chatECNU 剩余 ≤10% 黄、≤2% 红；Codex 剩余 ≤25% 黄、≤10% 红。

## 配置

`~/.pi/agent/footer-balance.json`（可选，全部有默认值）：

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

`/balance` 命令：强制刷新并打印窗口、资源包、重置时间、本会话消耗与最近一次失败原因。

## 目录结构

```
pi-footer-balance/
├── README.md
├── DESIGN.md
├── docs/
│   └── codex-usage-source.md   # Codex 额度数据源的调查结论
└── extension/
    ├── package.json
    ├── index.ts        # 入口：装配 source、装 footer、事件、/balance
    ├── footer.ts       # 复刻内置 footer + 会话用量扫描
    ├── render.ts       # 纯函数：formatTokens / cwd 缩写 / 左右拼接 / 截断
    ├── settings.ts     # 配置读取与默认值
    ├── types.ts        # BalanceSource 接口
    ├── sources/
    │   ├── chatecnu.ts # /quota + 会话 credits（含峰谷修正）
    │   └── codex.ts    # codex.rate_limits 流事件 / 响应头 / 可选端点
    ├── scripts/
    │   └── link-dev.mjs # 开发用：链接 pi 自带的 pi-tui
    └── test/           # node --test 单测
```

## 开发加载方式

```bash
# 方式 A：软链到全局扩展目录（改完重启 pi 生效）
ln -s ~/Documents/Ideas/pi-footer-balance/extension ~/.pi/agent/extensions/footer-balance

# 方式 B：本地路径安装为 package
pi install ~/Documents/Ideas/pi-footer-balance/extension
```

两种方式都需要重启 pi 才会加载新扩展。

## 开发与测试

```bash
cd extension
npm run link-dev   # 链接 pi 自带的 @earendil-works/pi-tui，供 node --test 解析
npm test           # node --test test/*.test.ts
```

单测覆盖：数字缩写、home 缩写、左右拼接与截断、会话用量扫描、quota 宽容解析、峰谷判定、
余额着色、Codex 事件/响应头解析、失败降级与 TTL 节流。

## 分支与发布

`main` 是发布分支，开发在 `feat/*` 分支上进行，完成后合回 `main`。

发布流程：改 `extension/package.json` 版本号并提交，打 `v<版本>` tag 并推送，GitHub Actions 自动跑测试并发布到 npm（`.github/workflows/publish.yml`）。认证用 npm trusted publishing（OIDC），workflow 里不存 token；首次发布前需在 npmjs.com 的包设置里把本仓库和 publish.yml 配成 trusted publisher。

npm 页面的说明文字取自 `extension/README.md`，仓库首页展示根目录的这份 README，两者各自维护。

## 前身

`~/Documents/Ideas/chatECNU usage/` 里有个 2026-07 的 cookie 版脚本（ecnu-usage.sh，走 aiconsole.ecnu.edu.cn）。
新方案用 API key 直连 `/open/api/v1/quota`，更干净，旧脚本仅作参考。

## 已知限制

- WebSocket 会话刚建立、还没收到 `codex.rate_limits` 时没有额度数据，显示 `5h? · 7d?`。
- Codex 的百分比是剩余量（服务端给的是已用，扩展换算成 `100 - used`）。
- 虚拟模型的路由后缀（`→ model`）和实验特性标记 `xp` 不显示：pi 没有把对应接口暴露给扩展。
- 峰谷规则（工作日北京时间 8–22 点 ×2）写在配置里，官方改规则时需要改配置。

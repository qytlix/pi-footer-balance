# DESIGN — pi footer 余额展示扩展

## 1. 目标与非目标

**目标**：footer 第二行的成本段（`$x.xxx` / `(sub)`）按 provider 换成余额信息；其余（路径行、token 统计、上下文%、模型行、扩展状态行）保持与内置 footer 一致。

**非目标**（本期不做，可后续迭代）：
- 峰谷计价的精确重算（pi 的 `usage.cost` 是静态单价算的；本扩展先按谷价口径显示，峰时修正列为 M3 可选项）
- 配额不足时拦截请求（EduWork 也不拦，扣费在服务端网关）
- 历史会话回扫重算（只对当前会话生效）

## 2. 核心机制：替换 footer

pi 内置 footer 在 `dist/modes/interactive/components/footer.js`，三段结构：

1. **路径行**：`pwd (git分支) • 会话名`
2. **统计行**：`↑in ↓out R cacheRead W cacheWrite CH命中率% [成本段] 上下文%/窗口(auto)` …右侧 `(provider) 模型名 • thinking级别`
3. **扩展状态行**：`footerData.getExtensionStatuses()` 按 key 排序拼接

扩展 API：`ctx.ui.setFooter((tui, theme, footerData) => ({ render(width), invalidate(), dispose?() }))`，`setFooter(undefined)` 还原。
`footerData` 提供 `getGitBranch()`、`getExtensionStatuses()`、`onBranchChange()`。

**做法**：把内置 footer.js 的 render 逻辑移植到 `footer.ts`，只把成本段的生成换成调用 `BalanceSource`。

与内置版的差异（pi 没有给扩展暴露对应接口，全部集中记录在 `extension/footer.ts` 顶部）：

1. 虚拟模型的 `→ 路由模型` 后缀不显示：扩展拿不到 `session.routedModel`；而 assistant 消息的 `responseModel` 在 chatECNU 下经常与模型名不同（如 `ecnu-max` 实际回 `deepseek-flash`），不能拿来近似。
2. 实验特性标记 `xp` 不显示：`areExperimentalFeaturesEnabled` 没有导出。
3. 自动压缩标记 `(auto)` 用 `pi.getSettings().compaction.enabled` 近似。

其余（路径行、token 统计、CH 命中率、上下文 %、thinking 级别、provider 前缀、截断策略、扩展状态行）逐条对齐 1.8.0 的内置实现。

**上下文%来源**：`ctx.getContextUsage()`，压缩后 `percent` 为 null 时显示 `?`。
**token 统计来源**：`ctx.sessionManager.getEntries()`（整个会话，不是当前 branch），累加四类条目：`type === "usage"`、assistant 消息、带 `usage` 的 toolResult、带 `usage` 的 compaction/branch_summary。结果按 `(sessionId, leafId, entryCount, model)` 缓存，避免每帧全扫。
**自动压缩标记**：`pi.getSettings().compaction.enabled`。

## 3. 架构

```
index.ts                 # 入口：装配 sources、注册命令、setFooter、挂 message_end 触发刷新
├── footer.ts            # 渲染：复刻内置布局，成本段 → BalanceView
├── types.ts             # BalanceSource / BalanceView 接口
└── sources/
    ├── chatecnu.ts      # chatECNU：/quota 轮询 + 会话 credits 累加
    └── codex.ts         # openai-codex：5h/7d 窗口（数据源待验证）
```

```ts
// types.ts
interface BalanceView {
  text: string;                    // 塞进成本段位置的文本，如 "本回 12.4cr · 余 24.9k/25k"
  tone?: "normal" | "warning" | "error" | "dim";  // 低余额变黄/红
}

interface BalanceSource {
  id: string;                      // provider id，如 "chatECNU"
  /** 当前模型是否有余额视图；没有则 footer 回退到 $cost 原样显示 */
  matches(model: { provider?: string; id?: string } | undefined): boolean;
  /** 本会话消耗（同步，从 branch 累加，无需网络） */
  sessionUsage(branch: SessionEntry[]): number | null;
  /** 剩余额度（异步，带缓存；失败返回 null → 显示 "余?"） */
  remaining(): Promise<BalanceView | null>;
  /** 手动刷新（/balance 命令） */
  refresh(): Promise<void>;
}
```

## 4. chatECNU source

### 4.1 剩余额度：`GET /open/api/v1/quota`

- BaseURL `https://chat.ecnu.edu.cn/open/api/v1`，`Authorization: Bearer <apiKey>`（apiKey 从 `~/.pi/agent/models.json` 的 chatECNU provider 读，**不要**复制进扩展代码或日志）
- 响应（EduWork quota-protocol 已验证）：
  ```json
  {
    "provider_id": "...", "unit": "credits",
    "windows": [{ "type": "fixed_168h", "limit": 25000, "used": 250, "remaining": 24750, "reset_at": "..." }],
    "resource_packs": [{ "id": "...", "remaining_credits": 90, "status": "active", "expires_at": null }],
    "ops_console_url": "https://..."
  }
  ```
- 展示口径（对齐 EduWork 的规矩）：
  - 主数字取 `fixed_168h` 窗口的 `remaining/limit`；缺 limit 就只显示 remaining
  - `resource_packs` 是独立池，**不与窗口相加**；有活跃包时在 `/balance` 详情里列出，footer 不塞
  - `remaining/limit` 客户端只算百分比，不互相推算
- 缓存策略：TTL 60s；`message_end`（assistant 消息落盘）后若缓存过期则后台刷新；401/403/404/429/5xx → 标记 unavailable，footer 显示 `余?`，不清 key 不重试风暴（下次 message_end 再试）
- 颜色：剩余 ≤10% warning，≤2% error（对齐 EduWork 的 10% 红线）

### 4.2 本次会话消耗：credits 估算

两条路，M1 先走 A，B 作为 M3 修正：

- **A（直接用 pi 的 cost）**：已验证。pi-ai 的 `models.js` 里 cost 就是 `tokens/1e6 × models.json 单价`，而 chatECNU 的单价本来按 credits/1M 填（max: 300/1200/30，plus: 80/320/8），所以 `usage.cost.total` 的数值就是 credits。
- **B（峰谷修正，已实现）**：每条消息的 cost × 峰谷系数。峰时按消息时间戳判北京时间工作日 [8, 22) 点，系数 2。因为 pi 已经用同一套单价算过 cost，**不需要另存单价表**，修正只是乘法，不会和 models.json 漂移。

展示：`本回 {credits}cr`（sessionUsage 为 0 时显示 `本回 0cr` 或省略，M0 定）。

### 4.3 组合展示

```
本回 12.4cr · 余 24.9k/25k        （正常）
本回 12.4cr · 余 1.2k ▂           （≤10% 黄色）
本回 ?cr · 余?                    （quota 接口不可用，本地估算仍显示）
```

数字格式化对齐内置 footer 的 `formatTokens`（k/M 缩写）；credits 保留 1 位小数。

## 5. Codex source（数据源待验证 — 这是本设计最大的未知数）

需求：显示 ChatGPT 订阅的 5 小时窗口和 7 天窗口用量（Codex CLI 的 `/status` 就是显示这个）。

**已确认的事实**：
- pi 的 openai-codex provider 走 `https://chatgpt.com/backend-api`，默认 WebSocket 传输（`transport: auto`，SSE 兜底）
- `after_provider_response` 扩展事件能拿 HTTP 响应头，**但 WebSocket 传输不触发**（文档明说）；SSE 兜底时会触发
- pi 源码里只有 `CHATGPT_USAGE_URL="https://chatgpt.com/settings/usage"`（网页，429 时提示用）和 `rate_limit_exceeded` 错误处理，没有解析配额头
- auth.json 里有 openai-codex 的 access/refresh token + accountId（token 值不进扩展代码/日志）

**候选方案（按优先级验证）**：
1. **抓 SSE 响应头**：Codex 后端可能在 responses 响应头里带 rate-limit 信息（Codex CLI 生态里见过 `x-codex-primary-used-percent` 一类头）。做法：强制 `transport: "sse"`（若 models.json compat 可配）或等 WebSocket 失败兜底时，用 `after_provider_response` 抓头存起来。**验证步骤**：临时扩展打印每次响应的全部头，跑一轮对话看有什么。
2. **主动调 backend-api 用量端点**：Codex CLI 有专门的 usage/ratelimit 端点（查 codex-rs 源码或抓包确认路径），用 auth.json 的 access token 直接 GET。**风险**：非公开 API，可能变动；token 过期处理。
3. **WS 帧内事件**：`provider_stream_event` 能看原始流事件，若 Codex 的 WS 响应里带 rate_limit 事件则顺手抓。**验证步骤**：临时扩展 dump WS 事件类型清单。
4. **兜底**：都拿不到 → Codex 模型保持 `(sub)` 显示，本扩展只服务 chatECNU（愿望打 6 折，但 footer 框架仍然成立）。

**M2 结论（已实测，详见 `docs/codex-usage-source.md`）**：`provider_stream_event` 里有 `codex.rate_limits` 事件，WebSocket 传输也会发，字段为 `rate_limits.{primary,secondary}.{used_percent,window_minutes,reset_after_seconds,reset_at}` 加同级的 `credits.balance`、`promo`。实现走这条被动路径；响应头抓取（仅 SSE 触发）留作兜底；主动打 backend 端点因为需要把 token 发给非公开接口，放弃。

## 6. 配置与命令

配置文件 `~/.pi/agent/footer-balance.json`（项目级 `.pi/footer-balance.json` 在项目受信任时生效；`pi.getSettings().footerBalance` 如果未被 schema 丢弃也认）：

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
  "openaiCodex": { "enabled": true, "source": "headers", "usageUrl": "", "ttlSeconds": 300 }
}
```

`openaiCodex.source` 取值 `headers`（默认，被动抓 `codex.rate_limits`）、`endpoint`（主动 GET `usageUrl`，默认关闭）、`off`。

命令：
- `/balance`：立即刷新所有 source 并打印详情（窗口、资源包、reset 时间、本会话消耗明细）
- 扩展卸载/`enabled: false` 时 `setFooter(undefined)` 还原内置 footer

## 7. 里程碑

| 阶段 | 内容 | 验收 |
|---|---|---|
| **M0 骨架** | footer.ts 完整复刻内置三段，成本段换成 BalanceSource | 完成：纯函数 + 单测覆盖，与 1.8.0 内置逐条对照 |
| **M1 chatECNU** | /quota 拉取+缓存+颜色；会话 credits；`/balance` 命令 | 完成：接口实测 200，字段与 EduWork 协议一致 |
| **M2 Codex 调查** | 验证数据源并实现 | 完成：`codex.rate_limits` 流事件，见 `docs/codex-usage-source.md` |
| **M3 打磨** | 峰谷重算、资源包详情、错误态、配置项 | 完成：峰谷按消息时间戳修正；资源包/重置时间/错误原因在 `/balance` |

## 8. 风险清单

1. **内置 footer 移植的维护成本**：pi 升级可能改 footer 布局/新增段 → 移植版会漂移。缓解：footer.ts 顶部注明基于的 pi 版本；M0 时把内置 render 逐行对照。
2. **cost 单位假设**（§4.2-A）：若 pi 的 cost 不是"单价×tokens/1M"口径，credits 数值就错 → M0 必须验证。
3. **Codex 数据源不存在**：§5 方案全灭则 Codex 部分降级为 `(sub)` 原样。
4. **/quota 接口变动**：EduWork 协议标注"机构扩展"，字段可能演进 → normalize 时宽容处理（缺字段显示"?"，不崩）。
5. **apiKey 读取**：扩展读 models.json 拿 key 发请求，注意不打印、不写入日志/会话。

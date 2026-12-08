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

**做法**：把内置 footer.js 的 render 逻辑移植到 `footer.ts`（它是压缩产物，但逻辑不复杂，核心就是拼字符串+截断+着色），只把成本段的生成换成调用 `BalanceSource`。

**上下文%来源**：`ctx.getContextUsage()`（扩展 ctx 上有，返回 percent/contextWindow，压缩后为 null 时显示 `?`）。
**token 统计来源**：遍历 `ctx.sessionManager.getBranch()`，累加 assistant 消息的 `usage.{input,output,cacheRead,cacheWrite,cost}`，与内置逻辑一致（含 compaction/branch_summary 条目的 usage）。
**自动压缩标记**：内置版读 `autoCompactEnabled`；扩展侧若拿不到，可从 settings 的 `compaction.enabled` 近似，或先不显示 `(auto)`（M0 验证有什么可拿）。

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

- **A（直接用 pi 的 cost）**：models.json 里 chatECNU 的 cost 已按 credits/1M 设置（max: 300/1200/30，plus: 80/320/8），pi 算出的 `usage.cost.total` 数值上就等于 credits（谷价口径）。累加 branch 上 chatECNU 的 assistant 消息即可。
  - ⚠️ 待验证假设：pi 内部 cost = tokens/1M × 单价（M0 时用一条真实消息核对 footer 成本段数值与手算）
  - ⚠️ 峰时（工作日北京时间 8:00–22:00）官方扣 2 倍，pi 不知道 → A 口径在峰时会**低估一半**
- **B（本地重算，M3 可选）**：拿每条 assistant 消息的 usage token 数 × 单价 × 峰谷系数（按消息时间戳判北京时间工作日 8–22 点），得到更准的"官方会扣多少"。单价表放扩展配置里，注明生效日期。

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

**M2 的产出应该是一个调查结论**（哪个方案可行、头/端点长什么样），再定实现。

## 6. 配置与命令

settings.json（或扩展自己的配置文件）：

```json
{
  "footerBalance": {
    "enabled": true,
    "chatECNU": { "quotaTtlSeconds": 60, "showSessionCredits": true },
    "openaiCodex": { "enabled": false }
  }
}
```

命令：
- `/balance`：立即刷新所有 source 并打印详情（窗口、资源包、reset 时间、本会话消耗明细）
- 扩展卸载/`enabled: false` 时 `setFooter(undefined)` 还原内置 footer

## 7. 里程碑

| 阶段 | 内容 | 验收 |
|---|---|---|
| **M0 骨架** | footer.ts 完整复刻内置三段（含截断/着色/git/扩展状态行），成本段挖空调用 BalanceSource；软链加载 | 与内置 footer 肉眼无差；成本段位置显示占位文本 |
| **M1 chatECNU** | /quota 拉取+缓存+颜色；branch 累加 credits；`/balance` 命令 | chatECNU 模型下显示"本回 X cr · 余 Y/Z"，数值与 aiconsole 页面对得上 |
| **M2 Codex 调查** | 按 §5 步骤 1→3 验证数据源，产出结论文档 | 确定 5h/7d 数据拿得到拿不到、怎么拿 |
| **M3 打磨** | 峰谷重算（§4.2-B）、资源包详情、错误态、配置项 | 峰时消耗显示与官方扣费一致（±缓存误差） |

## 8. 风险清单

1. **内置 footer 移植的维护成本**：pi 升级可能改 footer 布局/新增段 → 移植版会漂移。缓解：footer.ts 顶部注明基于的 pi 版本；M0 时把内置 render 逐行对照。
2. **cost 单位假设**（§4.2-A）：若 pi 的 cost 不是"单价×tokens/1M"口径，credits 数值就错 → M0 必须验证。
3. **Codex 数据源不存在**：§5 方案全灭则 Codex 部分降级为 `(sub)` 原样。
4. **/quota 接口变动**：EduWork 协议标注"机构扩展"，字段可能演进 → normalize 时宽容处理（缺字段显示"?"，不崩）。
5. **apiKey 读取**：扩展读 models.json 拿 key 发请求，注意不打印、不写入日志/会话。

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ChatECNUBalanceSource,
  isPeakTime,
  mainWindow,
  normalizeQuota,
  peakMultiplier,
} from "../sources/chatecnu.ts";
import { loadConfig } from "../settings.ts";

const peak = { enabled: true, multiplier: 2, startHour: 8, endHour: 22 };
const opts = { ...loadConfig({ getSettings: () => ({}) }).chatECNU };

const env = (now = Date.parse("2026-12-08T06:00:00Z")) => ({
  model: { provider: "chatECNU", id: "ecnu-max" },
  now: () => now,
  getAuth: async () => ({ apiKey: "test-key", baseUrl: "https://example.test/open/api/v1" }),
});

const quotaBody = {
  provider_id: "chatECNU",
  unit: "credits",
  windows: [
    { type: "fixed_168h", limit: 25000, used: 250, remaining: 24750, reset_at: "2026-12-12T00:00:00Z" },
  ],
  resource_packs: [
    { id: "p1", name: "示例包", total_credits: 100, used_credits: 10, remaining_credits: 90, status: "active" },
    { id: "p2", name: "过期包", total_credits: 10, remaining_credits: 0, status: "expired" },
  ],
  ops_console_url: "https://example.test/usage",
};

test("normalizeQuota 宽容解析并过滤无效资源包", () => {
  const snapshot = normalizeQuota(quotaBody, 1);
  assert.equal(snapshot.unit, "credits");
  assert.equal(snapshot.windows[0].remaining, 24750);
  assert.equal(snapshot.packs.length, 1);
  assert.equal(snapshot.packs[0].name, "示例包");
  assert.equal(snapshot.consoleURL, "https://example.test/usage");
  assert.equal(snapshot.fetchedAt, 1);

  const broken = normalizeQuota({ windows: [{ type: "x", limit: "abc", remaining: -1 }] }, 2);
  assert.equal(broken.windows[0].limit, null);
  assert.equal(broken.windows[0].remaining, null);
  assert.equal(broken.unit, "credits");
});

test("mainWindow 优先 fixed_168h", () => {
  const snapshot = normalizeQuota(quotaBody, 1);
  assert.equal(mainWindow(snapshot)?.type, "fixed_168h");
  assert.equal(mainWindow(null), null);
});

test("isPeakTime 按北京时间工作日 8-22 点判定", () => {
  // 周二 10:00 北京 = 02:00Z
  assert.equal(isPeakTime(Date.parse("2026-12-08T02:00:00Z"), peak), true);
  // 周二 07:59 北京
  assert.equal(isPeakTime(Date.parse("2026-12-07T23:59:00Z"), peak), false);
  // 周二 22:00 北京（右开区间）
  assert.equal(isPeakTime(Date.parse("2026-12-08T14:00:00Z"), peak), false);
  // 周六 10:00 北京
  assert.equal(isPeakTime(Date.parse("2026-12-12T02:00:00Z"), peak), false);
  // 关闭峰谷后恒为 1
  assert.equal(peakMultiplier({ timestamp: Date.parse("2026-12-08T02:00:00Z"), input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 1 }, { ...peak, enabled: false }), 1);
});

test("sessionCredits 按消息时间戳乘峰谷系数", () => {
  const source = new ChatECNUBalanceSource(opts);
  const usage = {
    total: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 1.5 },
    byProvider: new Map(),
    calls: [
      { timestamp: Date.parse("2026-12-08T02:00:00Z"), provider: "chatECNU", model: "ecnu-max", input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 1 },
      { timestamp: Date.parse("2026-12-08T14:00:00Z"), provider: "chatECNU", model: "ecnu-max", input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0.5 },
      { timestamp: Date.parse("2026-12-08T02:00:00Z"), provider: "other", model: "x", input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 99 },
    ],
    latestCacheHitRate: undefined,
  };
  // 1 峰时 ×2 + 0.5 谷时 = 2.5
  assert.equal(source.sessionCredits(usage), 2.5);
});

test("refresh 成功后 render 给出剩余/总量与颜色", async () => {
  const calls: string[] = [];
  const fakeFetch = (async (url: string) => {
    calls.push(url);
    return new Response(JSON.stringify(quotaBody), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  const source = new ChatECNUBalanceSource(opts, fakeFetch);
  const e = env();
  source.ensureFresh(e);
  await source.refresh(e);
  assert.deepEqual(calls, ["https://example.test/open/api/v1/quota"]);
  const view = source.render(e, null);
  assert.equal(view?.text, "本回 0.0cr · 余 24.8k/25k");
  assert.equal(view?.tone, "normal");
  assert.equal(source.peek().state, "ok");
});

test("refresh 失败时保留旧快照并降级为 dim", async () => {
  let mode: "ok" | "fail" = "ok";
  const fakeFetch = (async () =>
    mode === "ok"
      ? new Response(JSON.stringify(quotaBody), { status: 200 })
      : new Response("nope", { status: 503 })) as unknown as typeof fetch;
  const source = new ChatECNUBalanceSource(opts, fakeFetch);
  const e = env();
  await source.refresh(e);
  mode = "fail";
  await source.refresh(e);
  const view = source.render(e, null);
  assert.equal(view?.tone, "dim");
  assert.match(view?.text ?? "", /余 24\.8k\/25k/);
  assert.equal(source.peek().state, "stale");
  assert.equal(source.peek().lastFailure, "HTTP 503");
});

test("拿不到凭据时不发请求", async () => {
  let called = 0;
  const fakeFetch = (async () => {
    called++;
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  const source = new ChatECNUBalanceSource(opts, fakeFetch);
  await source.refresh({ ...env(), getAuth: async () => undefined });
  assert.equal(called, 0);
  assert.equal(source.render(env(), null)?.text, "本回 0.0cr · 余?");
});

test("低余额触发 warning/error", async () => {
  const low = {
    ...quotaBody,
    windows: [{ type: "fixed_168h", limit: 1000, used: 950, remaining: 50, reset_at: null }],
  };
  const fakeFetch = (async () => new Response(JSON.stringify(low), { status: 200 })) as unknown as typeof fetch;
  const source = new ChatECNUBalanceSource(opts, fakeFetch);
  const e = env();
  await source.refresh(e);
  assert.equal(source.render(e, null)?.tone, "warning");

  const critical = {
    ...quotaBody,
    windows: [{ type: "fixed_168h", limit: 1000, used: 990, remaining: 10, reset_at: null }],
  };
  const fakeFetch2 = (async () => new Response(JSON.stringify(critical), { status: 200 })) as unknown as typeof fetch;
  const source2 = new ChatECNUBalanceSource(opts, fakeFetch2);
  await source2.refresh(e);
  assert.equal(source2.render(e, null)?.tone, "error");
});

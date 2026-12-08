import assert from "node:assert/strict";
import { test } from "node:test";
import { CodexBalanceSource } from "../sources/codex.ts";
import { loadConfig } from "../settings.ts";

const opts = { ...loadConfig({ getSettings: () => ({}) }).openaiCodex };
const env = { model: { provider: "openai-codex", id: "gpt-6.2-sol" }, now: () => 1000, getAuth: async () => undefined };

test("matches 只认 openai-codex 且 source 未关闭", () => {
  assert.equal(new CodexBalanceSource(opts).matches(env.model), true);
  assert.equal(new CodexBalanceSource({ ...opts, enabled: false }).matches(env.model), false);
  assert.equal(new CodexBalanceSource({ ...opts, source: "off" }).matches(env.model), false);
  assert.equal(new CodexBalanceSource(opts).matches({ provider: "chatECNU", id: "ecnu-max" }), false);
});

test("ingestHeaders 解析 5h/7d 百分比与重置时间", () => {
  const source = new CodexBalanceSource(opts);
  source.ingestHeaders(
    {
      "x-codex-primary-used-percent": "42.5",
      "x-codex-secondary-used-percent": "18",
      "x-codex-primary-reset-after-seconds": "600",
      "x-codex-secondary-reset-at": "2026-12-12T00:00:00Z",
      "x-codex-credits-has-credits": "true",
      "x-codex-credits-balance": "120",
    },
    1000,
  );
  const snapshot = source.peek().snapshot;
  assert.equal(snapshot?.primary?.usedPercent, 42.5);
  assert.equal(snapshot?.primary?.resetAt, 1000 + 600_000);
  assert.equal(snapshot?.secondary?.resetAt, Date.parse("2026-12-12T00:00:00Z"));
  assert.equal(snapshot?.credits?.balance, 120);
  assert.equal(source.render(env, null)?.text, "5h 58% · 7d 82%");
  assert.equal(source.render(env, null)?.tone, "normal");
});

test("没有配额头时返回占位并保持 dim", () => {
  const source = new CodexBalanceSource(opts);
  source.ingestHeaders({ "content-type": "text/event-stream" }, 1000);
  assert.equal(source.peek().snapshot, null);
  assert.deepEqual(source.render(env, null), { text: "5h? · 7d?", tone: "dim" });
});

test("高用量触发 warning/error", () => {
  const source = new CodexBalanceSource(opts);
  source.ingestHeaders({ "x-codex-primary-used-percent": "80", "x-codex-secondary-used-percent": "95" }, 1000);
  assert.equal(source.render(env, null)?.tone, "error");
});

test("ingestStreamEvent 能从流事件里认出 rate_limits", () => {
  const source = new CodexBalanceSource(opts);
  source.ingestStreamEvent(
    {
      type: "response.completed",
      response: {
        rate_limits: {
          primary: { used_percent: 12, reset_after_seconds: 60 },
          secondary: { used_percent: 3 },
        },
      },
    },
    1000,
  );
  assert.equal(source.render(env, null)?.text, "5h 88% · 7d 97%");
});

test("ingestStreamEvent 适配实测的 codex.rate_limits 结构", () => {
  const source = new CodexBalanceSource(opts);
  source.ingestStreamEvent(
    {
      type: "codex.rate_limits",
      plan_type: "plus",
      rate_limits: {
        allowed: true,
        limit_reached: false,
        primary: { used_percent: 21.5, window_minutes: 300, reset_after_seconds: 3600, reset_at: 1796718000 },
        secondary: { used_percent: 8, window_minutes: 10080, reset_after_seconds: 86400, reset_at: 1796804400 },
      },
      credits: { has_credits: true, unlimited: false, balance: "120.5" },
      promo: { message: "限时双倍" },
    },
    1000,
  );
  const snapshot = source.peek().snapshot;
  assert.equal(snapshot?.primary?.usedPercent, 21.5);
  assert.equal(snapshot?.primary?.resetAt, 1796718000 * 1000);
  assert.equal(snapshot?.credits?.balance, 120.5);
  assert.equal(snapshot?.promo, "限时双倍");
  assert.equal(source.render(env, null)?.text, "5h 79% · 7d 92%");
});

test("endpoint 模式解析响应并按 TTL 节流", async () => {
  let hits = 0;
  const fakeFetch = (async () => {
    hits++;
    return new Response(
      JSON.stringify({ rate_limits: { primary: { used_percent: 30 }, secondary: { used_percent: 7 } } }),
      { status: 200 },
    );
  }) as unknown as typeof fetch;
  const config = { ...opts, source: "endpoint" as const, usageUrl: "https://example.test/usage", ttlSeconds: 300 };
  const source = new CodexBalanceSource(config, fakeFetch);
  const e = {
    model: { provider: "openai-codex", id: "gpt-6.2-sol" },
    now: () => 1000,
    getAuth: async () => ({ apiKey: "t" }),
  };
  source.ensureFresh(e);
  await source.refresh(e);
  source.ensureFresh(e); // TTL 内不再请求
  await Promise.resolve();
  assert.equal(hits, 1);
  assert.equal(source.render(e, null)?.text, "5h 70% · 7d 93%");
});

test("headers 模式下 ensureFresh 不发请求", async () => {
  let hits = 0;
  const fakeFetch = (async () => {
    hits++;
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  const source = new CodexBalanceSource(opts, fakeFetch);
  source.ensureFresh(env);
  await source.refresh(env);
  assert.equal(hits, 0);
});

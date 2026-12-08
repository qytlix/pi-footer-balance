import assert from "node:assert/strict";
import { test } from "node:test";
import { installFooter, scanUsage } from "../footer.ts";

const usage = (input: number, output: number, cacheRead = 0, cacheWrite = 0, cost = 0) => ({
  input,
  output,
  cacheRead,
  cacheWrite,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
});

test("scanUsage 累加 assistant / usage / toolResult / compaction 四类条目", () => {
  const entries = [
    { type: "message", timestamp: "2026-12-08T06:00:00Z", message: { role: "assistant", provider: "chatECNU", model: "ecnu-max", usage: usage(100, 10, 1000, 0, 1.5) } },
    { type: "usage", timestamp: "2026-12-08T06:01:00Z", kind: "cache_warm", provider: "chatECNU", model: "ecnu-max", usage: usage(50, 0, 0, 0, 0.25) },
    { type: "message", timestamp: "2026-12-08T06:02:00Z", message: { role: "toolResult", usage: usage(5, 0) } },
    { type: "compaction", timestamp: "2026-12-08T06:03:00Z", usage: usage(7, 0) },
    { type: "branch_summary", timestamp: "2026-12-08T06:04:00Z", usage: usage(3, 0) },
    { type: "message", timestamp: "2026-12-08T06:05:00Z", message: { role: "user" } },
  ];
  const result = scanUsage(entries);
  assert.equal(result.total.input, 100 + 50 + 5 + 7 + 3);
  assert.equal(result.total.output, 10);
  assert.equal(result.total.cacheRead, 1000);
  assert.ok(Math.abs(result.total.cost - 1.75) < 1e-9);
  assert.equal(result.byProvider.get("chatECNU")?.cost, 1.75);
  assert.equal(result.calls.length, 2);
  assert.equal(result.calls[0].model, "ecnu-max");
});

test("scanUsage 给出最近一条 assistant 的缓存命中率", () => {
  const entries = [
    { type: "message", timestamp: "2026-12-08T06:00:00Z", message: { role: "assistant", provider: "chatECNU", usage: usage(100, 10, 300, 0, 1) } },
    { type: "message", timestamp: "2026-12-08T06:01:00Z", message: { role: "assistant", provider: "chatECNU", usage: usage(100, 10, 100, 0, 1) } },
  ];
  const result = scanUsage(entries);
  assert.equal(result.latestCacheHitRate, 50);
});

test("installFooter 的 handle 暴露 getUsage，供 /balance 复用同一份用量快照", () => {
  const entries = [
    { type: "message", timestamp: "2026-12-08T06:00:00Z", message: { role: "assistant", provider: "chatECNU", model: "ecnu-max", usage: usage(100, 10, 0, 0, 1.5) } },
  ];
  const ctx = {
    sessionManager: { getSessionId: () => "s1", getLeafId: () => "leaf1", getEntries: () => entries },
    model: { provider: "chatECNU", id: "ecnu-max" },
    ui: { setFooter: (_factory: any) => {} },
  };
  const handle = installFooter(ctx, {
    sources: [],
    env: { model: ctx.model, now: () => 0, getAuth: async () => undefined },
    autoCompactEnabled: () => false,
  });
  const result = handle.getUsage();
  assert.equal(result.total.cost, 1.5);
  assert.equal(result.calls.length, 1);
  // 缓存命中：再取一次是同一份引用
  assert.equal(handle.getUsage(), result);
});

test("scanUsage 对残缺条目宽容", () => {
  const result = scanUsage([
    null,
    { type: "message" },
    { type: "message", message: { role: "assistant" } },
    { type: "usage", provider: "chatECNU" },
  ]);
  assert.equal(result.total.input, 0);
  assert.equal(result.calls.length, 1);
});

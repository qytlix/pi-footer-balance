import assert from "node:assert/strict";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { formatCredits, formatCwdForFooter, formatTokens, layoutStatsLine, sanitizeStatusText } from "../render.ts";

test("formatTokens 与内置 footer 的四档阈值一致", () => {
  assert.equal(formatTokens(0), "0");
  assert.equal(formatTokens(999), "999");
  assert.equal(formatTokens(1000), "1.0k");
  assert.equal(formatTokens(9999), "10.0k");
  assert.equal(formatTokens(10000), "10k");
  assert.equal(formatTokens(999999), "1000k");
  assert.equal(formatTokens(1000000), "1.0M");
  assert.equal(formatTokens(9999999), "10.0M");
  assert.equal(formatTokens(10000000), "10M");
});

test("formatCwdForFooter 只缩写 home 之内的路径", () => {
  assert.equal(formatCwdForFooter("/home/u/proj", "/home/u"), "~/proj");
  assert.equal(formatCwdForFooter("/home/u", "/home/u"), "~");
  assert.equal(formatCwdForFooter("/home/u2/proj", "/home/u"), "/home/u2/proj");
  assert.equal(formatCwdForFooter("/etc", "/home/u"), "/etc");
  assert.equal(formatCwdForFooter("/etc", undefined), "/etc");
});

test("sanitizeStatusText 压成单行", () => {
  assert.equal(sanitizeStatusText("a\nb\tc   d"), "a b c d");
  assert.equal(sanitizeStatusText("  x  "), "x");
});

test("layoutStatsLine 右对齐、窄宽度优先截右侧", () => {
  assert.equal(layoutStatsLine("L", "R", 5), "L   R");
  // 右侧放不下时被截断，左侧保持完整
  const narrow = layoutStatsLine("LEFT", "RIGHT", 8);
  assert.ok(narrow.startsWith("LEFT"));
  assert.ok(visibleWidth(narrow) <= 8);
  // 连 minPadding 都放不下时只留左侧
  assert.equal(layoutStatsLine("LEFTOVER", "R", 8), "LEFTOVER");
});

test("formatCredits 保留有效位", () => {
  assert.equal(formatCredits(0), "0.0");
  assert.equal(formatCredits(1.234), "1.2");
  assert.equal(formatCredits(42.5), "42.5");
  assert.equal(formatCredits(999), "999");
  assert.equal(formatCredits(12345), "12.3k");
  assert.equal(formatCredits(Number.NaN), "?");
});

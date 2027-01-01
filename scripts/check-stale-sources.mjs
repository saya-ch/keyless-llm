#!/usr/bin/env node
/**
 * check-stale-sources.mjs — 对 suggestDead 的来源生成「处置 issue」清单（probe.yml 调 gh 开 issue）
 *
 * 判据：snapshots/status.json 里 provider.suggestDead === true 且 failStreak >= MIN_DAYS（默认 3 天）。
 *   failStreak 由 probe-sources.mjs 按天累计（一轮全失败 +1，任意成功归零），
 *   suggestDead 的阈值（本地 3 / CI 5）已高于 MIN_DAYS，这里再卡一道下限防手工快照误报。
 * 标题对同一来源保持稳定（不带每天变化的 failStreak 数字），工作流按「同标题 open issue」去重，
 *   保证同一个来源只开一个处置 issue，不会每天刷屏。
 *
 * 用法：node scripts/check-stale-sources.mjs [--out /tmp/stale-issues.json] [--snapshot snapshots/status.json]
 * 输出：JSON 数组 [{key,title,body}] 写到 --out（缺省只打印摘要）
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const SNAP = path.resolve(ROOT, arg("--snapshot", "snapshots/status.json"));
const OUT = arg("--out", null);
const MIN_DAYS = parseInt(process.env.KEYLESS_STALE_DAYS || "3", 10);

const snap = JSON.parse(fs.readFileSync(SNAP, "utf8"));
const items = [];
for (const p of snap.providers || []) {
  const streak = p.failStreak || 0;
  if (!p.suggestDead || streak < MIN_DAYS) continue;
  const title = `[probe] ${p.id} 连续多轮无可用模型（suggestDead），建议处置`;
  const body = [
    `探测快照（${snap.generatedAt}，环境 ${snap.env || "?"}）显示来源 \`${p.id}\`（${p.label || p.id}）已连续 **${streak}** 轮无任何可用模型，\`suggestDead = true\`。`,
    "",
    "| 指标 | 值 |",
    "| --- | --- |",
    `| base | ${p.base} |`,
    `| enabled | ${p.enabled} |`,
    `| ok / limited / blocked / failed | ${p.ok} / ${p.limited} / ${p.blocked} / ${p.failed} |`,
    `| freeModels | ${p.freeModels} |`,
    `| failStreak | ${streak} |`,
    `| modelsError | ${p.modelsError || "（无）"} |`,
    "",
    "**建议处置**（人工复核后二选一）：",
    `1. 停用：把 \`providers.json\` 里 \`${p.id}\` 的 \`enabled\` 改为 \`false\`，并在顶层 \`_dispositionLog\` 记录日期与依据（参照 2026-12-31 对 chat / opencode / aihorde 的处置）；`,
    "2. 若确认只是 CI 出口 IP 被限流（而非来源死亡）：本地/干净 IP 复测通过后直接关闭本 issue，无需改动。",
    "",
    `证据：\`snapshots/status.json\`（generatedAt ${snap.generatedAt}）；体检报告 \`MAINTENANCE-REPORT.md\` 问题 H1。`,
  ].join("\n");
  items.push({ key: p.id, title, body });
}

if (OUT) fs.writeFileSync(OUT, JSON.stringify(items, null, 2), "utf8");
if (items.length) {
  console.log(`suggestDead 待处置：${items.length} 个来源`);
  for (const it of items) console.log(`  - ${it.key}: ${it.title}`);
} else {
  console.log("没有需要处置的 suggestDead 来源");
}

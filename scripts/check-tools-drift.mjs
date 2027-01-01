#!/usr/bin/env node
/**
 * check-tools-drift.mjs — tools-check 快照 → providers.json 修订 issue 清单（tools-check.yml 调 gh 开 issue）
 *
 * 两条触发线（只开 issue 让人审，不做自动 PR）：
 *   1) tools_rejected：模型明确拒绝工具调用（HTTP 400 tool calling not supported 等）
 *      → 建议把 staticModels 条目改为 tools:false，或移出 staticModels；
 *   2) model_missing 连续 K 轮（默认 3，KEYLESS_TOOLS_MISSING_K 可调）：模型 404 已下线
 *      → 建议从 staticModels 移除。连续轮数由 probe-tools.mjs 读上一轮快照累计（missingStreak 字段）。
 * 标题对「同一模型 + 同一问题」保持稳定（不带轮数），工作流按「同标题 open issue」去重。
 *
 * 用法：node scripts/check-tools-drift.mjs [--out /tmp/tools-drift-issues.json] [--snapshot snapshots/tools.json]
 * 输出：JSON 数组 [{key,title,body}] 写到 --out（缺省只打印摘要）
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const SNAP = path.resolve(ROOT, arg("--snapshot", "snapshots/tools.json"));
const OUT = arg("--out", null);
const MISSING_K = parseInt(process.env.KEYLESS_TOOLS_MISSING_K || "3", 10);

const snap = JSON.parse(fs.readFileSync(SNAP, "utf8"));
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, "providers.json"), "utf8"));
const providerOf = (pid) => (cfg.providers || []).find((p) => p.id === pid) || null;

const items = [];
for (const m of snap.models || []) {
  const bare = m.id.startsWith(m.provider + "/") ? m.id.slice(m.provider.length + 1) : m.id;
  const p = providerOf(m.provider);
  const entry = p && (p.staticModels || []).find((s) => (typeof s === "string" ? s : s?.id) === bare);
  const entryJson = JSON.stringify(entry ?? bare);

  if (m.verdict === "tools_rejected") {
    const title = `[tools-check] ${m.id} 不支持工具调用（tools_rejected），建议修订 providers.json`;
    const body = [
      `工具能力巡检（${snap.generatedAt}，环境 ${snap.env || "?"}）确认模型 \`${m.id}\` **拒绝工具调用**：${m.detail || "（无详情）"}`,
      "",
      "**建议修订**（二选一，人工确认后提 PR）：",
      `1. 保留在 auto 池但标注不支持：把 \`providers.json\` 里 \`${m.provider}\` 的 staticModels 条目 \`${entryJson}\` 改为 \`{ "id": "${bare}", "tools": false }\`（probe-tools 会跳过已标注 tools:false 的模型，不再浪费额度）；`,
      `2. 从 \`${m.provider}\`.staticModels 中移除 \`${bare}\`。`,
      "",
      `证据：\`snapshots/tools.json\`（generatedAt ${snap.generatedAt}）；体检报告 \`MAINTENANCE-REPORT.md\` 问题 M7。`,
    ].join("\n");
    items.push({ key: `${m.id}:tools_rejected`, title, body });
  } else if (m.verdict === "model_missing" && (m.missingStreak || 0) >= MISSING_K) {
    const title = `[tools-check] ${m.id} 连续多轮 model_missing（模型已下线），建议从 staticModels 移除`;
    const body = [
      `工具能力巡检（${snap.generatedAt}，环境 ${snap.env || "?"}）显示模型 \`${m.id}\` 已连续 **${m.missingStreak}** 轮返回 404（model_missing）：${m.detail || "（无详情）"}`,
      "",
      "**建议修订**（人工确认后提 PR）：",
      `- 从 \`providers.json\` 的 \`${m.provider}\`.staticModels 中移除 \`${bare}\`（当前条目：\`${entryJson}\`）；`,
      "- 若该模型只是临时改名，可在来源 /models 里找到新 id 后替换。",
      "",
      `证据：\`snapshots/tools.json\`（generatedAt ${snap.generatedAt}）；体检报告 \`MAINTENANCE-REPORT.md\` 问题 M7。`,
    ].join("\n");
    items.push({ key: `${m.id}:model_missing`, title, body });
  }
}

if (OUT) fs.writeFileSync(OUT, JSON.stringify(items, null, 2), "utf8");
if (items.length) {
  console.log(`tools 修订待办：${items.length} 项`);
  for (const it of items) console.log(`  - ${it.key}: ${it.title}`);
} else {
  console.log("没有需要修订的 tools 漂移项");
}

#!/usr/bin/env node
/**
 * weekly-digest.mjs — 每周快照汇总（digest.yml 调用，产出一条 issue 的 markdown）
 *
 * 数据源（均可缺省，缺了就标注「缺快照」）：
 *   snapshots/status.json   来源健康度 + 探活统计
 *   snapshots/tools.json    工具能力巡检 + missingStreak
 *   candidates.json / candidates-aggregators.json / candidates-community.json   候选池
 *   snapshots/rejected.json 被拒候选（firstSeen 7 天内的算本周新增）
 *   providers.json          启用/停用状态 + _dispositionLog 处置记录
 *
 * 用法：node scripts/weekly-digest.mjs [--out /tmp/digest.md]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const OUT = arg("--out", null);

const read = (rel) => {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, rel), "utf8")); } catch { return null; }
};
const norm = (s) => String(s || "").replace(/[`"\s]/g, "").replace(/\/+$/, "").toLowerCase();
const weekAgo = Date.now() - 7 * 24 * 3600 * 1000;

const st = read("snapshots/status.json");
const tl = read("snapshots/tools.json");
const cfg = read("providers.json") || { providers: [] };
const cands = [
  ["candidates.json（agent 搜索）", read("candidates.json")],
  ["candidates-aggregators.json（聚合清单）", read("candidates-aggregators.json")],
  ["candidates-community.json（社区动态）", read("candidates-community.json")],
];
const rj = read("snapshots/rejected.json");

const provBases = new Set((cfg.providers || []).map((p) => norm(p.base)));
const L = [];
L.push(`数据截至：${st?.generatedAt || tl?.generatedAt || "（缺快照）"} · 环境：${st?.env || "?"} · 本 issue 由 \`digest.yml\` 每周一自动生成，替代逐 commit 复核。`);
L.push("");

// ── 探活统计 ──
L.push("## 探活统计");
if (st && Array.isArray(st.providers)) {
  const ps = st.providers;
  const en = ps.filter((p) => p.enabled);
  L.push(`- 来源：${ps.length} 个（启用 ${en.length}、停用 ${ps.length - en.length}）`);
  L.push(`- 免费模型合计：${ps.reduce((a, p) => a + (p.freeModels || 0), 0)} 个`);
  L.push(`- 本轮可用（ok>0）：${ps.filter((p) => (p.ok || 0) > 0).length} 个 · 限流中：${ps.filter((p) => (p.limited || 0) > 0 && !(p.ok || 0)).length} 个`);
  L.push(`- suggestDead（连续多轮无可用模型）：${ps.filter((p) => p.suggestDead).map((p) => `\`${p.id}\``).join("、") || "无"}`);
} else {
  L.push("- 缺 snapshots/status.json");
}
L.push("");

// ── 各来源健康度 ──
L.push("## 各来源健康度");
if (st && Array.isArray(st.providers)) {
  L.push("| 来源 | enabled | ok / limited / blocked / failed | freeModels | failStreak | suggestDead |");
  L.push("| --- | --- | --- | --- | --- | --- |");
  for (const p of st.providers) {
    L.push(`| \`${p.id}\` | ${p.enabled ? "✅" : "⛔"} | ${p.ok} / ${p.limited} / ${p.blocked} / ${p.failed} | ${p.freeModels} | ${p.failStreak || 0} | ${p.suggestDead ? "⚠️" : "—"} |`);
  }
} else {
  L.push("缺 snapshots/status.json");
}
L.push("");

// ── tools 巡检 ──
L.push("## 工具能力巡检");
if (tl && Array.isArray(tl.models)) {
  const verdicts = {};
  for (const m of tl.models) verdicts[m.verdict] = (verdicts[m.verdict] || 0) + 1;
  L.push(`- 判定分布：${Object.entries(verdicts).map(([k, v]) => `\`${k}\`×${v}`).join(" · ")}`);
  const bad = tl.models.filter((m) => m.verdict === "tools_rejected" || m.verdict === "model_missing");
  if (bad.length) {
    L.push("- 问题模型：");
    for (const m of bad) L.push(`  - \`${m.id}\`：${m.verdict}${m.verdict === "model_missing" ? `（连续 ${m.missingStreak || "?"} 轮）` : ""}${m.detail ? ` — ${m.detail}` : ""}`);
  } else {
    L.push("- 无 tools_rejected / model_missing 问题模型");
  }
} else {
  L.push("- 缺 snapshots/tools.json");
}
L.push("");

// ── 候选池 ──
L.push("## 候选池");
for (const [name, c] of cands) {
  const items = (c && c.candidates) || [];
  const fresh = items.filter((x) => !provBases.has(norm(x.base)));
  L.push(`- ${name}：${items.length} 条（generatedAt ${c?.generatedAt || "缺"}，其中 ${fresh.length} 条尚未收录进 providers.json）`);
}
if (rj && Array.isArray(rj.entries)) {
  const fresh = rj.entries.filter((x) => Date.parse(x.firstSeen || 0) >= weekAgo);
  L.push(`- 被拒候选累计：${rj.entries.length} 条（updatedAt ${rj.updatedAt || "?"}），本周新增 ${fresh.length} 条`);
  for (const x of fresh.slice(0, 10)) L.push(`  - \`${x.base}\` — ${x.reason}`);
} else {
  L.push("- 缺 snapshots/rejected.json");
}
L.push("");

// ── 处置与停用 ──
const disabled = (cfg.providers || []).filter((p) => p.enabled === false);
if (disabled.length) L.push(`- 停用来源：${disabled.map((p) => `\`${p.id}\``).join("、")}`);
const log_ = cfg._dispositionLog || [];
if (log_.length) {
  L.push("- 处置记录（providers.json `_dispositionLog`）：");
  for (const d of log_) L.push(`  - ${typeof d === "string" ? d : JSON.stringify(d, null, 0)}`);
}

const md = L.join("\n");
if (OUT) fs.writeFileSync(OUT, md, "utf8");
console.log(md.split("\n").slice(0, 4).join("\n"));
console.log(`（全文 ${md.length} 字符${OUT ? `，已写入 ${OUT}` : ""}）`);

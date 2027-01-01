#!/usr/bin/env node
/**
 * prune-missing-models.mjs — staticModels 自动修剪（prune.yml 调用，产出「修剪 PR」）
 *
 * 判据：snapshots/tools.json 里 verdict === "model_missing" 且 missingStreak >= K
 *   （默认 4 周，KEYLESS_PRUNE_MISSING_K 可调）。missingStreak 由 probe-tools.mjs 逐轮累计
 *   （读上一轮快照，任意成功归零），月检时 4 轮 ≈ 连续 4 周下线。
 * 动作：--apply 时把命中的模型从 providers.json 对应来源的 staticModels 摘除——
 *   **按行手术式删除**（providers.json 是小对象单行内联风格，全量重排会污染 diff），
 *   字符串与 {id,...} 对象条目都认得；删到数组尾元素时自动补平前一行逗号；
 *   同时产出带证据链接的 markdown 供 PR 正文。不加 --apply 只做 dry-run。
 * 安全边界：PR 由 CI 创建但**不自动合并**，人工确认模型确实下线后才合并。
 *
 * 用法：node scripts/prune-missing-models.mjs [--apply] [--report /tmp/prune.json] [--snapshot snapshots/tools.json]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const APPLY = argv.includes("--apply");
const SNAP = path.resolve(ROOT, arg("--snapshot", "snapshots/tools.json"));
const OUT = arg("--report", null);
const K = parseInt(process.env.KEYLESS_PRUNE_MISSING_K || "4", 10);

const snap = JSON.parse(fs.readFileSync(SNAP, "utf8"));
const cfgPath = path.join(ROOT, "providers.json");
const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** 在 providers.json 文本里按行删除 pid 的 staticModels 中 id === bare 的那个条目。
 *  返回 "removed" | "not-found" | "provider-missing"。 */
function removeEntry(lines, pid, bare) {
  const pidRe = new RegExp(`^\\s*"id"\\s*:\\s*"${esc(pid)}"\\s*,?\\s*$`);
  const start = lines.findIndex((l) => pidRe.test(l));
  if (start < 0) return "provider-missing";
  const arrStart = lines.findIndex((l, i) => i > start && /^\s*"staticModels"\s*:\s*\[\s*$/.test(l));
  if (arrStart < 0) return "not-found";
  const arrEnd = lines.findIndex((l, i) => i > arrStart && /^\s*\]\s*,?\s*$/.test(l));
  if (arrEnd < 0) return "not-found";
  const stringRe = new RegExp(`^\\s*"${esc(bare)}"\\s*,?\\s*$`);
  const objectRe = new RegExp(`^\\s*\\{[^\\n]*"id"\\s*:\\s*"${esc(bare)}"[^\\n]*\\}\\s*,?\\s*$`);
  const idx = lines.findIndex((l, i) => i > arrStart && i < arrEnd && (stringRe.test(l) || objectRe.test(l)));
  if (idx < 0) return "not-found";
  lines.splice(idx, 1);
  // 删掉的是数组最后一个元素时，前一行会留下悬挂逗号 → 补平
  for (let i = arrEnd - 2; i > arrStart; i--) {
    if (!lines[i].trim()) continue;
    if (/,\s*$/.test(lines[i])) lines[i] = lines[i].replace(/,\s*$/, "");
    break;
  }
  return "removed";
}

const hits = (snap.models || []).filter((m) => m.verdict === "model_missing" && (m.missingStreak || 0) >= K);
const removals = [];
let lines = null;
if (APPLY) {
  lines = fs.readFileSync(cfgPath, "utf8").split("\n");
}
for (const m of hits) {
  const bare = m.id.startsWith(m.provider + "/") ? m.id.slice(m.provider.length + 1) : m.id;
  const base = { model: m.id, provider: m.provider, bare, missingStreak: m.missingStreak || 0, detail: m.detail || "", snapshot: snap.generatedAt };
  if (!APPLY) {
    removals.push(base);
    continue;
  }
  const res = removeEntry(lines, m.provider, bare);
  if (res === "removed") removals.push(base);
  else console.warn(`⚠ ${m.id} 在 providers.json 里未找到对应条目（${res}），跳过`);
}
if (APPLY) {
  // JSON 有效性自检后再落盘
  JSON.parse(lines.join("\n"));
  fs.writeFileSync(cfgPath, lines.join("\n"), "utf8");
}

const repoUrl = `${process.env.GITHUB_SERVER_URL || "https://github.com"}/${process.env.GITHUB_REPOSITORY || "saya-ch/keyless-llm"}`;
const runUrl = `${repoUrl}/actions/runs/${process.env.GITHUB_RUN_ID || "?"}`;
const md = [
  `判定：连续 **${K}** 轮（周检）\`model_missing\`（HTTP 404，模型已下线）。missingStreak 由 \`probe-tools.mjs\` 逐轮累计（任意成功归零）。`,
  "",
  "| 模型 | 来源 | 连续缺失轮数 | 上游详情 |",
  "| --- | --- | --- | --- |",
  ...removals.map((r) => `| \`${r.bare}\` | \`${r.provider}\` | ${r.missingStreak} | ${r.detail || "（无）"} |`),
  "",
  `证据：[snapshots/tools.json](${repoUrl}/blob/master/snapshots/tools.json)（generatedAt ${snap.generatedAt}）· 巡检 run：${runUrl}`,
  "",
  "本 PR 由 CI 自动生成，**不会自动合并**：请人工确认模型确实下线后合并；若只是临时改名，请关掉本 PR 并在 providers.json 里替换成新 id。",
].join("\n");

if (OUT) fs.writeFileSync(OUT, JSON.stringify({ generatedAt: snap.generatedAt, threshold: K, apply: APPLY, count: removals.length, removals, markdown: md }, null, 2), "utf8");
console.log(APPLY ? `已从 providers.json 摘除 ${removals.length} 个模型` : `dry-run：命中 ${removals.length} 个模型（加 --apply 才会改 providers.json）`);
for (const r of removals) console.log(`  - ${r.model}（missingStreak=${r.missingStreak}）`);
if (!removals.length) console.log("没有需要修剪的模型");

#!/usr/bin/env node
/* 第 4 步：人工审核后，把 approve: yes 的条目转成正式答案。
 *
 *   node tools/qa_approve.mjs [--in data/qa-review.md] [--out data/qa-answers.approved.jsonl]
 */
import fs from "node:fs";

import * as core from "./lib/dispatch-core.mjs";
import { resolveFromRoot } from "./lib/env.mjs";

function arg(name, fallback = "") {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const reviewFile = resolveFromRoot(arg("--in", "data/qa-review.md"));
const outFile = resolveFromRoot(arg("--out", "data/qa-answers.approved.jsonl"));
if (!fs.existsSync(reviewFile)) {
  console.error("找不到审核文件：" + reviewFile);
  process.exit(1);
}
const text = fs.readFileSync(reviewFile, "utf8");
const sections = text.split(/^## /m).slice(1);
const approved = [];
let skipped = 0;

for (const section of sections) {
  const id = (section.match(/^(C-[\w-]+)/) || [])[1];
  if (!id) continue;
  const question = (section.match(/^- question:\s*(.*)$/m) || [])[1] || "";
  const approve = /^- approve:\s*yes\s*$/m.test(section);
  const answer = (section.match(/```answer\r?\n([\s\S]*?)```/) || [])[1] || "";
  const knowledgeBlock = (section.match(/```knowledge\r?\n([\s\S]*?)```/) || [])[1] || "";
  const knowledgePoints = knowledgeBlock
    .split(/\r?\n/)
    .map((l) => l.replace(/^-\s*/, "").trim())
    .filter(Boolean);

  if (!approve || !answer.trim()) {
    skipped += 1;
    continue;
  }
  approved.push({
    clusterId: id,
    question,
    answer: answer.trim(),
    knowledgePoints,
    approvedAt: new Date().toISOString(),
  });
}

fs.writeFileSync(outFile, approved.map((r) => JSON.stringify(r)).join("\n") + (approved.length ? "\n" : ""), "utf8");
console.log(`[OK] 已批准 ${approved.length} 条，跳过 ${skipped} 条 → ${outFile}`);

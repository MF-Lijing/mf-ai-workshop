#!/usr/bin/env node
/* 第 3 步：把答案草稿生成人工审核文件。
 *
 *   node tools/qa_review.mjs
 *
 * 输出 data/qa-review.md：把 approve: no 改成 yes 才会进入发送队列；
 * answer / knowledge 可以直接在 markdown 里修改。
 */
import fs from "node:fs";

import * as core from "./lib/dispatch-core.mjs";
import { resolveFromRoot } from "./lib/env.mjs";

function arg(name, fallback = "") {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const draftFile = resolveFromRoot(arg("--in", "data/qa-answers.draft.jsonl"));
const outFile = resolveFromRoot(arg("--out", "data/qa-review.md"));
const drafts = core.readJsonl(draftFile);
if (!drafts.length) {
  console.error("没有草稿：" + draftFile + "，先跑 tools/qa_generate.mjs");
  process.exit(1);
}

const lines = [
  "# 校准力·铭方AI · 答案审核",
  "",
  "> 规则：",
  "> 1. 只有把 `approve: no` 改成 `approve: yes` 的条目才会进入发送队列。",
  "> 2. `answer` 与 `knowledge` 代码块可以直接修改；不要改 `## C-...` 标题。",
  "> 3. 答案里不要出现姓名、电话、邮箱、公司名、项目名。",
  "> 4. 改完后运行 `node tools/qa_approve.mjs`。",
  "",
  `生成时间：${new Date().toISOString()}`,
  "",
];

for (const d of drafts) {
  lines.push(`## ${d.clusterId}`);
  lines.push("");
  lines.push(`- question: ${d.question || ""}`);
  lines.push(`- confidence: ${d.confidence === undefined ? "" : d.confidence}`);
  lines.push(`- needsHuman: ${d.needsHuman ? "true" : "false"}`);
  lines.push(`- sources: ${(d.sources || []).join("、") || "通用回答"}`);
  if (d.error) lines.push(`- error: ${d.error}`);
  lines.push("- approve: no");
  lines.push("");
  lines.push("```answer");
  lines.push(d.answer || "");
  lines.push("```");
  lines.push("");
  lines.push("```knowledge");
  for (const k of d.knowledgePoints || []) lines.push("- " + k);
  lines.push("```");
  lines.push("");
}

fs.writeFileSync(outFile, lines.join("\n"), "utf8");
console.log(`[OK] 审核文件：${outFile}（${drafts.length} 条）`);
console.log("     修改后运行：node tools/qa_approve.mjs");

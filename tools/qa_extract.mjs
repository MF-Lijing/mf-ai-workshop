#!/usr/bin/env node
/* 第 1 步：从意向明细里提取问题并聚类。
 *
 *   node tools/qa_extract.mjs [--in data/意向明细.jsonl] [--out data]
 *
 * 输出（都不含姓名、电话、邮箱）：
 *   data/qa-questions.jsonl  每条记录一行，带 clusterId / personUid
 *   data/qa-clusters.jsonl   每个问题簇一行，带同义问法与人数
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

import * as core from "./lib/dispatch-core.mjs";
import { loadEnv, resolveFromRoot } from "./lib/env.mjs";

loadEnv();

function arg(name, fallback = "") {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
function sha(text, len = 10) {
  return crypto.createHash("sha256").update(String(text)).digest("hex").slice(0, len);
}
function normalize(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "");
}
function bigrams(text) {
  const set = new Set();
  for (let i = 0; i < text.length - 1; i += 1) set.add(text.slice(i, i + 2));
  if (!set.size && text) set.add(text);
  return set;
}
function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter += 1;
  return inter / (a.size + b.size - inter);
}

const input = resolveFromRoot(arg("--in", "data/意向明细.jsonl"));
const outDir = resolveFromRoot(arg("--out", "data"));
const threshold = Number(arg("--threshold", "0.82"));

const records = core.readJsonl(input);
if (!records.length) {
  console.error("没有读到记录：" + input);
  process.exit(1);
}

const clusters = [];
const questions = [];

for (const rec of records) {
  const question = String(rec.problemSolved || "").trim();
  const want = String(rec.wantToBuild || "").trim();
  if (!question && !want) continue;

  const key = core.personKey(rec);
  const personUid = core.personUid(key);
  const text = normalize(question || want);
  const grams = bigrams(text);

  let cluster = clusters.find((c) => jaccard(c.grams, grams) >= threshold);
  if (!cluster) {
    cluster = {
      clusterId: "C-" + sha(text, 8),
      canonical: question || want,
      grams,
      variants: [],
      people: new Set(),
    };
    clusters.push(cluster);
  }
  cluster.people.add(personUid);
  if ((question || want) !== cluster.canonical) cluster.variants.push(question || want);

  questions.push({
    id: "Q-" + sha(personUid + "|" + question + "|" + want),
    clusterId: cluster.clusterId,
    personUid,
    question,
    want,
    grade: rec.grade || "",
    total: rec.total === undefined ? null : rec.total,
    status: rec.status || "",
    at: rec.at || "",
    src: rec.src || "",
  });
}

fs.mkdirSync(outDir, { recursive: true });
const questionsFile = path.join(outDir, "qa-questions.jsonl");
const clustersFile = path.join(outDir, "qa-clusters.jsonl");

fs.writeFileSync(questionsFile, questions.map((q) => JSON.stringify(q)).join("\n") + "\n", "utf8");
fs.writeFileSync(
  clustersFile,
  clusters
    .map((c) =>
      JSON.stringify({
        clusterId: c.clusterId,
        canonical: c.canonical,
        variants: [...new Set(c.variants)],
        people: c.people.size,
      })
    )
    .join("\n") + "\n",
  "utf8"
);

console.log(`[OK] ${records.length} 条记录 → ${questions.length} 个问题 → ${clusters.length} 个问题簇`);
console.log("     " + questionsFile);
console.log("     " + clustersFile);

#!/usr/bin/env node
/* 第 2 步：调用 LLM 生成答案草稿（不做任何发送）。
 *
 *   node tools/qa_generate.mjs [--limit 5] [--dry-run] [--kb "D:\...\校准力·铭方AI-题库"]
 *
 * 主模型 DeepSeek-4.1-Flash，失败时切 OpenCode free（如果配置了）。
 * 输出：data/qa-answers.draft.jsonl
 * 不会输出 API Key；问题文本在发给模型前先去掉手机号/邮箱。
 */
import fs from "node:fs";
import path from "node:path";

import * as core from "./lib/dispatch-core.mjs";
import { loadEnv, resolveFromRoot } from "./lib/env.mjs";

const env = loadEnv();

function arg(name, fallback = "") {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const dryRun = process.argv.includes("--dry-run");
const limit = Number(arg("--limit", "0")) || 0;
const kbDir = arg("--kb", "D:\\JingTools\\Lijing-Note\\MF培训\\校准力·铭方AI-题库");
const questionsFile = resolveFromRoot(arg("--questions", "data/qa-questions.jsonl"));
const clustersFile = resolveFromRoot(arg("--clusters", "data/qa-clusters.jsonl"));
const outFile = resolveFromRoot(arg("--out", "data/qa-answers.draft.jsonl"));

const questions = core.readJsonl(questionsFile);
const clusters = new Map(core.readJsonl(clustersFile).map((c) => [c.clusterId, c]));
if (!questions.length) {
  console.error("没有问题记录，先跑 tools/qa_extract.mjs");
  process.exit(1);
}

/* ---------------- 知识库检索（简单 bigram 重叠，不依赖向量库） ---------------- */
function bigrams(text) {
  const set = new Set();
  const t = String(text || "").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
  for (let i = 0; i < t.length - 1; i += 1) set.add(t.slice(i, i + 2));
  return set;
}
function overlap(a, b) {
  let n = 0;
  for (const x of a) if (b.has(x)) n += 1;
  return n;
}
function loadKb(dir) {
  if (!fs.existsSync(dir)) return [];
  const files = [];
  const walk = (d) => {
    for (const item of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, item.name);
      if (item.isDirectory()) walk(full);
      else if (item.isFile() && item.name.toLowerCase().endsWith(".md") && item.name !== "模板.md") files.push(full);
    }
  };
  walk(dir);
  return files.map((file) => ({ file, text: fs.readFileSync(file, "utf8") }));
}
const kb = loadKb(kbDir);
function retrieve(question, topN = 2) {
  const grams = bigrams(question);
  if (!grams.size) return [];
  return kb
    .map((doc) => ({ ...doc, score: overlap(grams, bigrams(doc.text.slice(0, 20000))) }))
    .filter((doc) => doc.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, topN)
    .map((doc) => ({ file: path.basename(doc.file), text: doc.text.slice(0, 1500), score: doc.score }));
}

/* ---------------- LLM ---------------- */
function provider(name) {
  if (name === "deepseek") {
    return {
      name,
      base: process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com",
      key: process.env.DEEPSEEK_API_KEY || "",
      model: process.env.DEEPSEEK_MODEL || "deepseek-4.1-flash",
    };
  }
  if (name === "opencode") {
    return {
      name,
      base: process.env.OPENCODE_BASE_URL || "",
      key: process.env.OPENCODE_API_KEY || "",
      model: process.env.OPENCODE_MODEL || "",
    };
  }
  return null;
}
const primaryName = process.env.QA_LLM_PROVIDER || "deepseek";
const fallbackName = process.env.QA_LLM_FALLBACK || "";
const providers = [provider(primaryName), provider(fallbackName)].filter((p) => p && p.base && p.model && p.key);
if (!providers.length && !dryRun) {
  console.error("没有可用的 LLM 配置：请在 .config/.env 填 DEEPSEEK_API_KEY（或 OPENCODE_*）");
  process.exit(1);
}

const SYSTEM = [
  "你是 校准力·铭方AI的答疑助手，服务对象是参加 AI 工作坊的学员和共创者。",
  "要求：",
  "1. 用中文回答，先给结论，再给 2-4 句解释；",
  "2. 不要出现任何个人信息：姓名、电话、邮箱、公司名、项目名；",
  "3. 如果给了【知识库片段】，优先依据片段回答，并在 sources 里写出来源文件名；没有片段就写“通用回答”；",
  "4. 最多给 3 条“补充知识点”，是提问者没问到但相关的点；",
  "5. confidence 是 0 到 1 的小数；不确定或涉及个人隐私时 needsHuman 设为 true；",
  "6. 只输出一个 JSON 对象，不要 Markdown 代码块，不要多余文字。",
  'JSON 格式：{"answer":"...","knowledgePoints":["..."],"confidence":0.8,"needsHuman":false}',
].join("\n");

async function chat(cfg, userPrompt) {
  const url = cfg.base.replace(/\/+$/, "") + "/chat/completions";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Number(process.env.QA_TIMEOUT_MS || 60000));
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: "Bearer " + cfg.key },
      body: JSON.stringify({
        model: cfg.model,
        messages: [
          { role: "system", content: SYSTEM },
          { role: "user", content: userPrompt },
        ],
        temperature: Number(process.env.QA_TEMPERATURE || 0.3),
        max_tokens: Number(process.env.QA_MAX_TOKENS || 1500),
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 300);
      throw new Error(`${cfg.name} HTTP ${res.status}: ${detail}`);
    }
    const body = await res.json();
    return { content: body.choices && body.choices[0] && body.choices[0].message.content || "", model: body.model || cfg.model, provider: cfg.name };
  } finally {
    clearTimeout(timer);
  }
}

function parseAnswer(text) {
  const raw = String(text || "").replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  const m = raw.match(/\{[\s\S]*\}/);
  if (m) {
    try {
      const obj = JSON.parse(m[0]);
      return {
        answer: String(obj.answer || "").trim(),
        knowledgePoints: Array.isArray(obj.knowledgePoints) ? obj.knowledgePoints.map(String).filter(Boolean).slice(0, 3) : [],
        confidence: Math.max(0, Math.min(1, Number(obj.confidence) || 0)),
        needsHuman: !!obj.needsHuman,
      };
    } catch { /* 落到下面 */ }
  }
  return { answer: raw, knowledgePoints: [], confidence: 0.3, needsHuman: true };
}

/* ---------------- 主流程 ---------------- */
const byCluster = new Map();
for (const q of questions) {
  if (!byCluster.has(q.clusterId)) byCluster.set(q.clusterId, []);
  byCluster.get(q.clusterId).push(q);
}

const out = [];
let n = 0;
for (const [clusterId, members] of byCluster) {
  if (limit && n >= limit) break;
  n += 1;
  const cluster = clusters.get(clusterId) || { canonical: members[0].question || members[0].want, variants: [] };
  const question = core.redactPII(cluster.canonical || "");
  const wants = [...new Set(members.map((m) => m.want).filter(Boolean))].map(core.redactPII);
  const snippets = retrieve(question + " " + wants.join(" "));
  const kbText = snippets.length
    ? snippets.map((s, i) => `【知识库片段 ${i + 1} · ${s.file}】\n${s.text}`).join("\n\n")
    : "（题库暂无可匹配内容）";
  const userPrompt = [
    "【问题】" + question,
    cluster.variants && cluster.variants.length ? "【同义问法】" + cluster.variants.slice(0, 3).map(core.redactPII).join("；") : "",
    wants.length ? "【想带走】" + wants.join("；") : "",
    kbText,
  ].filter(Boolean).join("\n\n");

  if (dryRun) {
    console.log(`\n--- ${clusterId} ---\n` + userPrompt.slice(0, 800));
    continue;
  }

  let result = null;
  let lastError = "";
  for (const cfg of providers) {
    try {
      result = await chat(cfg, userPrompt);
      break;
    } catch (e) {
      lastError = String(e.message || e);
      console.error(`[!] ${cfg.name} 失败：${lastError.slice(0, 160)}`);
    }
  }
  if (!result) {
    out.push({
      clusterId, question, answer: "", knowledgePoints: [], confidence: 0,
      needsHuman: true, error: lastError, sources: snippets.map((s) => s.file),
      generatedAt: new Date().toISOString(),
    });
    continue;
  }
  const parsed = parseAnswer(result.content);
  out.push({
    clusterId,
    question,
    answer: parsed.answer,
    knowledgePoints: parsed.knowledgePoints,
    confidence: parsed.confidence,
    needsHuman: parsed.needsHuman,
    sources: snippets.map((s) => s.file),
    provider: result.provider,
    model: result.model,
    generatedAt: new Date().toISOString(),
  });
  console.log(`[OK] ${clusterId} ← ${result.provider}/${result.model} (${parsed.confidence})`);
}

if (!dryRun) {
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, out.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
  console.log(`\n[OK] 草稿 ${out.length} 条 → ${outFile}`);
  console.log("     下一步：node tools/qa_review.mjs，然后人工审核");
}

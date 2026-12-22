// 知识库检索统一层：本地题库（Markdown 目录）+ MFKB HTTP（R430 规范库）
// 供 reply-compose / qa_generate / mail_reply 共用，避免两套检索逻辑各自漂移。
//
// 设计要点：
// 1. 本地题库永远可用（离线、零依赖），MFKB 是可选增强，不可用时静默降级并记录 errors。
// 2. MFKB 端点严格对齐 mf-kb 技能 kb_query.py，不臆造：
//      GET  {KB_API}/health
//      GET  {KB_API}/kb/list
//      POST {KB_API}/kb/route      {query, top_k_kbs}
//      POST {KB_API}/query/hybrid  {query, kb_ids, top_k, enable_bm25, enable_rerank}
// 3. 任何超时/网络错误都不抛出，由调用方根据 sources/errors 决定是否继续。

import fs from 'node:fs';
import path from 'node:path';

// 题库目录在 2026-12 实测只有「模板.md」，真正有内容的是课程大纲与建库方法论，
// 所以默认挂多个根目录；`铭方AI现场培训工作坊` 里绝大多数是 mf-lecture 脚本文档（噪声），不挂。
export const DEFAULT_KB_DIRS = [
  'D:/JingTools/Lijing-Note/MF培训/校准力·铭方AI-题库',
  'D:/JingTools/Lijing-Note/MF培训/铭方AI课程',
  'D:/JingTools/Lijing-Note/MF培训/1-搭建知识库',
];
export const DEFAULT_KB_DIR = DEFAULT_KB_DIRS[0];
export const DEFAULT_MFKB_URL = process.env.KB_API_URL || 'http://192.168.0.161:8080';

const EXCLUDE_FILES = new Set(['模板.md', 'Template.md', 'README.md', 'SKILL.md', 'ROADMAP.md']);

// ---------- 文本相似度（与 qa_generate.mjs 一致的 bigram 重叠） ----------

export function normalizeText(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

export function bigrams(text) {
  const t = String(text || '').toLowerCase();
  const out = new Set();
  for (let i = 0; i < t.length - 1; i += 1) {
    const g = t.slice(i, i + 2);
    if (/^[\s\p{P}\p{S}]+$/u.test(g)) continue;
    out.add(g);
  }
  return out;
}

export function overlapScore(a, b) {
  const A = a instanceof Set ? a : bigrams(a);
  const B = b instanceof Set ? b : bigrams(b);
  if (!A.size || !B.size) return 0;
  let hit = 0;
  for (const g of A) if (B.has(g)) hit += 1;
  return hit / Math.min(A.size, B.size);
}

// ---------- 本地题库 ----------

export function loadLocalKb(dirs = DEFAULT_KB_DIRS, { exclude = EXCLUDE_FILES } = {}) {
  const roots = (Array.isArray(dirs) ? dirs : [dirs]).filter(Boolean);
  const docs = [];
  const seen = new Set();
  const walk = (current, root) => {
    let entries = [];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full, root);
      else if (/\.md$/i.test(entry.name) && !exclude.has(entry.name)) {
        if (seen.has(full)) continue;
        seen.add(full);
        try {
          docs.push({
            file: full,
            // 带上根目录名，多个根目录时才分得清来源
            rel: `${path.basename(root)}/${path.relative(root, full).replace(/\\/g, '/')}`,
            text: fs.readFileSync(full, 'utf8'),
          });
        } catch { /* 单文件读失败不影响整体 */ }
      }
    }
  };
  for (const root of roots) walk(root, root);
  return docs;
}

export function rankLocal(question, docs, { topN = 2, docChars = 20000, snippetChars = 1500 } = {}) {
  if (!docs.length) return [];
  const q = bigrams(question);
  return docs
    .map((doc) => {
      const head = doc.text.slice(0, docChars);
      return {
        file: doc.file,
        rel: doc.rel,
        score: Number(overlapScore(q, head).toFixed(4)),
        text: pickSnippet(doc.text, question, snippetChars),
      };
    })
    .filter((d) => d.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, topN);
}

// 取与问题最相关的一段，而不是永远取开头——长文档开头往往是目录。
function pickSnippet(text, question, snippetChars) {
  const body = String(text || '').replace(/\r\n/g, '\n');
  if (body.length <= snippetChars) return body;
  const q = bigrams(question);
  const paragraphs = body.split(/\n{2,}/).filter((p) => p.trim().length > 0);
  let best = { idx: 0, score: -1 };
  paragraphs.forEach((p, idx) => {
    const score = overlapScore(q, p);
    if (score > best.score) best = { idx, score };
  });
  const start = Math.max(0, best.idx - 1);
  const joined = paragraphs.slice(start, start + 3).join('\n\n');
  return (joined || body).slice(0, snippetChars);
}

// ---------- MFKB HTTP ----------

class HttpError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

async function postJson(url, payload, { apiKey = '', timeoutMs = 15000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { 'x-api-key': apiKey } : {}),
      },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    if (!res.ok) throw new HttpError(`${url} → HTTP ${res.status}`, res.status);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export async function mfkbHealth({ baseUrl = DEFAULT_MFKB_URL, timeoutMs = 3000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/health`, { signal: ctrl.signal });
    if (!res.ok) return { ok: false, status: res.status };
    return { ok: true, data: await res.json() };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  } finally {
    clearTimeout(timer);
  }
}

export async function mfkbRoute(query, { baseUrl = DEFAULT_MFKB_URL, apiKey = '', timeoutMs = 15000, topKbs = 5 } = {}) {
  const raw = await postJson(
    `${baseUrl.replace(/\/+$/, '')}/kb/route`,
    { query, top_k_kbs: topKbs },
    { apiKey, timeoutMs },
  );
  // 兼容三种返回：直接数组 / {recommended_kbs} / {results}
  const list = Array.isArray(raw)
    ? raw
    : (raw.recommended_kbs || raw.results || []);
  return list
    .map((item) => ({
      kb_id: item.kb_id || item.id || item.kb,
      reason: item.match_reason || item.reason || '',
    }))
    .filter((item) => item.kb_id);
}

export async function mfkbSearch(query, {
  baseUrl = DEFAULT_MFKB_URL,
  apiKey = '',
  kbIds = [],
  topK = 5,
  rerank = false,
  timeoutMs = 20000,
} = {}) {
  const raw = await postJson(
    `${baseUrl.replace(/\/+$/, '')}/query/hybrid`,
    { query, kb_ids: kbIds, top_k: topK, enable_bm25: false, enable_rerank: rerank },
    { apiKey, timeoutMs },
  );
  const results = Array.isArray(raw.results) ? raw.results : [];
  return results.map((r) => ({
    kb_id: r.kb_id || r.kb || '',
    title: r.title || r.doc_title || r.source || '',
    score: Number(r.score || r.rerank_score || 0),
    text: String(r.text || r.content || r.chunk || r.snippet || '').trim(),
  })).filter((r) => r.text);
}

export async function mfkbQuery(query, {
  baseUrl = DEFAULT_MFKB_URL,
  apiKey = '',
  kbIds = [],
  topK = 5,
  rerank = false,
  timeoutMs = 20000,
} = {}) {
  let ids = Array.isArray(kbIds) ? kbIds.filter(Boolean) : [];
  let reasons = [];
  if (!ids.length) {
    const routed = await mfkbRoute(query, { baseUrl, apiKey, timeoutMs });
    ids = routed.map((r) => r.kb_id);
    reasons = routed.map((r) => r.reason).filter(Boolean);
  }
  if (!ids.length) return { route_kb_ids: [], route_reason: [], results: [] };
  const results = await mfkbSearch(query, { baseUrl, apiKey, kbIds: ids, topK, rerank, timeoutMs });
  return { route_kb_ids: ids, route_reason: reasons, results };
}

// ---------- 统一入口 ----------

/**
 * 取回答所需的全部上下文。
 * @returns {{local:Array, mfkb:Array, sources:string[], errors:string[], usedMfkb:boolean}}
 */
export async function retrieveContext(question, {
  kbDir = DEFAULT_KB_DIRS,
  localTopN = 2,
  snippetChars = 1500,
  mfkb = null,          // {enabled, baseUrl, apiKey, topK, rerank, timeoutMs}
  docs = null,          // 预加载的本地题库，避免循环里重复读盘
  onLog = null,
} = {}) {
  const result = { local: [], mfkb: [], sources: [], errors: [], usedMfkb: false };

  // 本地题库
  try {
    const pool = docs || loadLocalKb(kbDir);
    result.local = rankLocal(question, pool, { topN: localTopN, snippetChars });
  } catch (err) {
    result.errors.push(`local: ${String(err && err.message ? err.message : err)}`);
  }

  // MFKB（可选，失败不影响本地结果）
  const wantMfkb = mfkb === null ? process.env.MFKB_ENABLED === 'true' : Boolean(mfkb && mfkb.enabled);
  if (wantMfkb) {
    const cfg = mfkb || {};
    try {
      const out = await mfkbQuery(question, {
        baseUrl: cfg.baseUrl || DEFAULT_MFKB_URL,
        apiKey: cfg.apiKey || process.env.KB_API_KEY || '',
        kbIds: cfg.kbIds || [],
        topK: cfg.topK || 3,
        rerank: Boolean(cfg.rerank),
        timeoutMs: cfg.timeoutMs || 20000,
      });
      result.mfkb = out.results.map((r) => ({
        kb_id: r.kb_id,
        title: r.title,
        score: r.score,
        text: String(r.text || '').slice(0, 1200),
      }));
      result.usedMfkb = result.mfkb.length > 0;
    } catch (err) {
      result.errors.push(`mfkb: ${String(err && err.message ? err.message : err)}`);
    }
  }

  result.sources = [
    ...result.local.map((d) => `本地题库/${d.rel}`),
    ...result.mfkb.map((r) => `MFKB/${r.kb_id}${r.title ? ` · ${r.title}` : ''}`),
  ];

  if (typeof onLog === 'function') {
    onLog(`kb: local=${result.local.length} mfkb=${result.mfkb.length} errors=${result.errors.length}`);
  }
  return result;
}

// 把检索结果压成给 LLM 的片段文本（带来源标记，便于 LLM 在 sources 里引用）
export function buildContextBlock(ctx, { maxChars = 2400 } = {}) {
  const parts = [];
  for (const d of ctx.local || []) {
    parts.push(`[本地题库/${d.rel}]\n${d.text}`);
  }
  for (const r of ctx.mfkb || []) {
    parts.push(`[MFKB/${r.kb_id}${r.title ? ` · ${r.title}` : ''}]\n${r.text}`);
  }
  const text = parts.join('\n\n---\n\n');
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n…（已截断）` : text;
}

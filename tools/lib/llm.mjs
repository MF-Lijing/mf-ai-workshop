// LLM 调用统一层：provider 解析 + chat + JSON 解析。
// qa_generate.mjs 里有一份同类实现（历史遗留），新代码统一走这里，避免每家各写一份 fetch。
//
// 环境变量（.config/.env）：
//   QA_LLM_PROVIDER   deepseek | opencode，默认 deepseek
//   QA_LLM_FALLBACK   主 provider 失败时的备选
//   DEEPSEEK_API_KEY / DEEPSEEK_BASE_URL / DEEPSEEK_MODEL
//   OPENCODE_API_KEY / OPENCODE_BASE_URL / OPENCODE_MODEL
//   QA_TEMPERATURE / QA_MAX_TOKENS / QA_TIMEOUT_MS

import { loadEnv } from './env.mjs';

loadEnv();

const PROVIDERS = {
  deepseek: () => ({
    name: 'deepseek',
    baseUrl: process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com',
    apiKey: process.env.DEEPSEEK_API_KEY || '',
    model: process.env.DEEPSEEK_MODEL || 'deepseek-4.1-flash',
  }),
  opencode: () => ({
    name: 'opencode',
    baseUrl: process.env.OPENCODE_BASE_URL || '',
    apiKey: process.env.OPENCODE_API_KEY || '',
    model: process.env.OPENCODE_MODEL || '',
  }),
};

function buildProvider(name) {
  const factory = PROVIDERS[String(name || '').trim().toLowerCase()];
  if (!factory) return null;
  const cfg = factory();
  if (!cfg.baseUrl || !cfg.apiKey || !cfg.model) return null;
  return cfg;
}

export function resolveProviders({ primary, fallback } = {}) {
  const wanted = [
    primary || process.env.QA_LLM_PROVIDER || 'deepseek',
    fallback || process.env.QA_LLM_FALLBACK || '',
  ].filter(Boolean);
  const list = [];
  for (const name of wanted) {
    const cfg = buildProvider(name);
    if (cfg && !list.some((p) => p.name === cfg.name && p.model === cfg.model)) list.push(cfg);
  }
  return list;
}

export function llmStatus() {
  return resolveProviders().map((p) => ({ name: p.name, model: p.model, baseUrl: p.baseUrl }));
}

function stripFences(text) {
  return String(text || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```$/, '')
    .trim();
}

export function parseJsonLoose(text) {
  const raw = stripFences(text);
  try {
    return JSON.parse(raw);
  } catch { /* 继续尝试括号截取 */ }
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(raw.slice(start, end + 1));
    } catch { /* 放弃 */ }
  }
  return null;
}

async function callOnce(provider, messages, { temperature, maxTokens, timeoutMs }) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${provider.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${provider.apiKey}`,
      },
      body: JSON.stringify({
        model: provider.model,
        messages,
        temperature,
        max_tokens: maxTokens,
      }),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`${provider.name} HTTP ${res.status} ${body.slice(0, 200)}`);
    }
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    if (!content) throw new Error(`${provider.name} 返回空内容`);
    return { content, usage: data.usage || null, provider: provider.name, model: provider.model };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 依次尝试 providers，全部失败才抛错。
 * @returns {{content:string, provider:string, model:string, usage:object|null}}
 */
export async function chat(messages, {
  providers = null,
  temperature = Number(process.env.QA_TEMPERATURE || 0.3),
  maxTokens = Number(process.env.QA_MAX_TOKENS || 1500),
  timeoutMs = Number(process.env.QA_TIMEOUT_MS || 60000),
} = {}) {
  const list = providers && providers.length ? providers : resolveProviders();
  if (!list.length) {
    throw new Error('没有可用的 LLM provider：请检查 .config/.env 里的 DEEPSEEK_* 或 OPENCODE_*');
  }
  const errors = [];
  for (const provider of list) {
    try {
      return await callOnce(provider, messages, { temperature, maxTokens, timeoutMs });
    } catch (err) {
      errors.push(`${provider.name}: ${String(err && err.message ? err.message : err)}`);
    }
  }
  throw new Error(`全部 provider 失败 → ${errors.join(' | ')}`);
}

/** chat + JSON 解析，解析失败时把原文一起抛出，便于人工排查。 */
export async function chatJson(messages, opts = {}) {
  const out = await chat(messages, opts);
  const parsed = parseJsonLoose(out.content);
  if (!parsed) {
    const err = new Error('LLM 返回不是合法 JSON');
    err.raw = out.content;
    throw err;
  }
  return { ...out, data: parsed };
}

/* 主动推送核心：纯函数，便于单测。
 * 不直接发消息，也不依赖浏览器；渠道适配器在 tools/channels/ 下。 */
import fs from "node:fs";
import crypto from "node:crypto";

/** 表单里的同意文案；修改时需同步 config/Idmon_AI/form.json */
export const CONSENT_TEXT = "同意接收活动与资料推送（可随时退订）";

export function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  const out = [];
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      out.push(JSON.parse(line));
    } catch (e) {
      throw new Error(`${file}:${i + 1} 不是合法 JSON：${e.message}`);
    }
  }
  return out;
}

export function appendJsonl(file, obj) {
  fs.mkdirSync(file.split(/[\\/]/).slice(0, -1).join("/") || ".", { recursive: true });
  fs.appendFileSync(file, JSON.stringify(obj) + "\n", "utf8");
}

export function normalizePhone(value) {
  const digits = String(value || "").replace(/\D/g, "");
  // 86 前缀只在后面是 11 位大陆手机号时去掉
  return digits.replace(/^86(?=1[3-9]\d{9}$)/, "");
}

export function normalizeEmail(value) {
  return String(value || "").trim().toLowerCase().replace(/^mailto:/, "");
}

export function personKey(rec) {
  return normalizePhone(rec.phone) || normalizeEmail(rec.email) || String(rec.id || "");
}

/** 日志/队列里使用的稳定匿名 ID（不存手机号/邮箱）。 */
export function personUid(key) {
  return "U" + crypto.createHash("sha256").update(String(key)).digest("hex").slice(0, 10);
}

/** 同一人多次提交：按手机号/邮箱归并，保留分最高的一条，联系方式取最新非空值。 */
export function groupByPerson(records) {
  const map = new Map();
  for (const rec of records) {
    const key = personKey(rec);
    if (!key) continue;
    const prev = map.get(key);
    if (!prev) {
      map.set(key, { ...rec });
      continue;
    }
    const better = Number(rec.total || 0) > Number(prev.total || 0) ? rec : prev;
    const merged = { ...prev, ...better };
    merged.phone = normalizePhone(rec.phone) || normalizePhone(prev.phone) || "";
    merged.email = normalizeEmail(rec.email) || normalizeEmail(prev.email) || "";
    merged.github = String(rec.github || prev.github || "").replace(/^@/, "");
    merged.consent = mergeConsent(prev.consent, rec.consent);
    merged._submissions = (prev._submissions || 1) + 1;
    map.set(key, merged);
  }
  return [...map.entries()].map(([key, rec]) => ({ ...rec, _personKey: key }));
}

function mergeConsent(a, b) {
  const list = (v) => (Array.isArray(v) ? v : v ? [v] : []);
  return [...new Set([...list(a), ...list(b)])];
}

export function consentGiven(rec) {
  const list = Array.isArray(rec.consent) ? rec.consent : rec.consent ? [rec.consent] : [];
  return list.some((v) => String(v).includes("同意接收") || String(v) === CONSENT_TEXT);
}

/** group 是我方内部群公告，不需要数据主体同意；email/sms/wechatBot 需要。 */
export function needsConsent(channel, template) {
  if (template && template.requiresConsent === false) return false;
  return channel !== "group";
}

export function isSuppressed(rec, suppression) {
  const s = suppression || {};
  const phone = normalizePhone(rec.phone);
  const email = normalizeEmail(rec.email);
  const uid = rec.uid || rec._personKey || "";
  return (
    (Array.isArray(s.phones) && s.phones.map(normalizePhone).includes(phone)) ||
    (Array.isArray(s.emails) && s.emails.map(normalizeEmail).includes(email)) ||
    (Array.isArray(s.uids) && s.uids.includes(uid))
  );
}

export function inQuietHours(date, quiet) {
  if (!quiet) return false;
  const hour = date.getHours();
  const start = Number(quiet.start);
  const end = Number(quiet.end);
  if (Number.isNaN(start) || Number.isNaN(end) || start === end) return false;
  return start < end ? hour >= start && hour < end : hour >= start || hour < end;
}

export function renderTemplate(text, vars) {
  return String(text || "").replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, key) => {
    const value = vars[key];
    return value === undefined || value === null ? "" : String(value);
  });
}

/** 模板：--- 三行头 --- 正文。
 * 头里支持 subject / channel / requiresConsent / version。 */
export function parseTemplate(raw) {
  const m = String(raw || "").match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return { meta: {}, body: String(raw || "") };
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([\w-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    let value = kv[2].trim();
    if (/^".*"$/.test(value) || /^'.*'$/.test(value)) value = value.slice(1, -1);
    if (value === "true") value = true;
    else if (value === "false") value = false;
    meta[kv[1]] = value;
  }
  return { meta, body: m[2] };
}

export function templateVersion(template) {
  const explicit = template.meta && template.meta.version;
  if (explicit) return String(explicit);
  return crypto.createHash("sha256").update(template.body).digest("hex").slice(0, 8);
}

export function dedupeKey(uid, campaign, channel, version) {
  return crypto
    .createHash("sha256")
    .update([uid, campaign, channel, version].join("|"))
    .digest("hex")
    .slice(0, 32);
}

/** 过去 7 天内同一人同一渠道成功发送次数（频率上限）。 */
export function recentSendCount(logRows, uid, channel, now, days = 7) {
  const since = now.getTime() - days * 24 * 3600 * 1000;
  return logRows.filter((row) => {
    if (row.uid !== uid || row.channel !== channel || !row.ok) return false;
    const t = Date.parse(row.at);
    return !Number.isNaN(t) && t >= since;
  }).length;
}

export function segmentChannels(grade, segments) {
  const table = segments || {};
  return table[grade] || table.default || ["email"];
}

export function maskContact(value, kind) {
  const v = String(value || "");
  if (!v) return "";
  if (kind === "phone") return v.replace(/^(\d{3})\d{4}(\d{4})$/, "$1****$2");
  const [local, domain] = v.split("@");
  if (!domain) return v;
  return local.slice(0, 2) + "***@" + domain;
}

/** 群公告等公开场景：把自由文本里的手机号/邮箱替换掉，避免二次泄露。 */
export function redactPII(value) {
  return String(value || "")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[邮箱]")
    .replace(/(?:\+?86[-\s]?)?1[3-9]\d{9}/g, "[手机号]");
}

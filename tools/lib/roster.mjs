// tools/lib/roster.mjs
// 群友信息库：三层合并（自动层 / 人工层 / 合并视图），人工修正永不被自动同步覆盖。
//
// 存储约定（项目纪律：不调用 wxauto 的 stakeholder 目录，只读群消息导出）：
//   data/群友信息库.auto.jsonl   ← roster_sync 全量重写，禁止手改
//   data/群友信息库.manual.jsonl ← 人工维护，sync 只读不写，禁止被覆盖
//   data/群友信息库.jsonl        ← 合并结果快照，只读消费
//
// 合并优先级：manual[field] > auto[field]。人工置 null 表示「明确置空」，同样优先。

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const ROOT = process.cwd();
const P = {
  auto: "data/群友信息库.auto.jsonl",
  manual: "data/群友信息库.manual.jsonl",
  merged: "data/群友信息库.jsonl",
};

const abs = (p) => path.resolve(ROOT, p);

export function readJsonl(file) {
  const f = abs(file);
  if (!fs.existsSync(f)) return [];
  const out = [];
  for (const line of fs.readFileSync(f, "utf8").split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    try {
      out.push(JSON.parse(s));
    } catch {
      // 单行损坏不拖垮整库
    }
  }
  return out;
}

export function writeJsonl(file, rows) {
  const f = abs(file);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const body = rows.map((r) => JSON.stringify(r)).join("\n");
  fs.writeFileSync(f, body ? body + "\n" : "", "utf8");
}

// ---------- 归一化 ----------

export function normalizePhone(v) {
  if (!v) return "";
  let s = String(v).replace(/[^\d]/g, "");
  if (s.length === 13 && s.startsWith("86")) s = s.slice(2);
  if (s.length === 11 && s.startsWith("1")) return s;
  return s.length >= 7 ? s : "";
}

export function normalizeEmail(v) {
  if (!v) return "";
  const s = String(v).trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/.test(s) ? s : "";
}

// 姓名归一：去空白/标点/emoji，保留中英文数字；用于跨来源匹配（表单姓名 ↔ 微信昵称）
export function normalizeName(v) {
  if (!v) return "";
  return String(v)
    .toLowerCase()
    .replace(/[\s\u3000]+/g, "")
    .replace(/[^\p{Script=Han}a-z0-9]/gu, "");
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

export function extractEmails(text) {
  if (!text) return [];
  const hits = String(text).match(EMAIL_RE) || [];
  const seen = new Set();
  const out = [];
  for (const h of hits) {
    const e = normalizeEmail(h.replace(/[.,;:]+$/, ""));
    if (e && !seen.has(e)) {
      seen.add(e);
      out.push(e);
    }
  }
  return out;
}

export function uidOf(key) {
  return "U" + crypto.createHash("sha256").update(String(key)).digest("hex").slice(0, 10);
}

export function personKeyOf(rec) {
  const email = normalizeEmail(rec.email);
  if (email) return "email:" + email;
  const phone = normalizePhone(rec.phone);
  if (phone) return "phone:" + phone;
  if (rec.id) return "id:" + String(rec.id);
  const name = normalizeName(rec.name);
  if (name) return "name:" + name;
  return "anon:" + crypto.randomBytes(4).toString("hex");
}

// ---------- 人工层 ----------

export function loadManual() {
  return readJsonl(P.manual);
}

// ---------- 构建 ----------

/**
 * 从意向明细构建 auto 层基础记录。
 *
 * 身份归并规则（手机号优先，其次邮箱）：
 *   1. 有手机号 → 按手机号成组（同一个人多次填表、换邮箱，仍是同一人）
 *   2. 无手机号 → 邮箱若已属于某个手机组，并入该组；否则按邮箱成组
 *   3. 主档字段取总分最高的一次提交；主邮箱取最高分提交的邮箱；全部邮箱进 emails[]
 *
 * @param {Array} records data/意向明细.jsonl 的行
 */
export function fromIntentRecords(records) {
  const groups = new Map();
  const emailToKey = new Map();
  const sorted = [...records].sort((a, b) => (Number(b.total) || 0) - (Number(a.total) || 0));

  for (const r of sorted) {
    const phone = normalizePhone(r.phone);
    const email = normalizeEmail(r.email);
    let key;
    if (phone) key = "phone:" + phone;
    else if (email && emailToKey.has(email)) key = emailToKey.get(email);
    else if (email) key = "email:" + email;
    else if (r.id) key = "id:" + String(r.id);
    else key = "name:" + normalizeName(r.name);

    let rec = groups.get(key);
    if (!rec) {
      rec = {
        key,
        uid: uidOf(key),
        name: "",
        phone: "",
        email: "",
        emails: [],
        github: "",
        status: "",
        grade: "",
        total: 0,
        action: "",
        intentId: "",
        wechat: null,
        sources: ["form"],
        evidence: [],
        firstSeenAt: "",
        updatedAt: "",
      };
      groups.set(key, rec);
    }

    // sorted 按总分降序，首次写入即最高分那次提交
    if (!rec.name && r.name) rec.name = String(r.name).trim();
    if (!rec.grade && r.grade) rec.grade = r.grade;
    if (!rec.total) rec.total = Number(r.total) || 0;
    if (!rec.action && r.action) rec.action = r.action;
    if (!rec.intentId && r.id) rec.intentId = r.id;
    if (!rec.status && r.status) rec.status = r.status;
    if (!rec.phone && phone) rec.phone = phone;
    if (!rec.email && email) rec.email = email;
    if (!rec.github && r.github) rec.github = String(r.github).trim();
    if (email && !rec.emails.includes(email)) rec.emails.push(email);

    rec.evidence.push(`form:${r.id || "?"}:${r.total || 0}`);
    rec.updatedAt = maxStr(rec.updatedAt, r.at);
    if (!rec.firstSeenAt || (r.at && r.at < rec.firstSeenAt)) rec.firstSeenAt = r.at || rec.firstSeenAt;
    if (email) emailToKey.set(email, key);
  }

  return [...groups.values()];
}

function maxStr(a, b) {
  if (!a) return b || "";
  if (!b) return a;
  return a >= b ? a : b;
}

/**
 * 把微信侧信息挂到已有记录上。
 * 匹配顺序：邮箱精确 → 昵称精确 → 昵称前缀包含（长度≥2）。
 * 只在 confidence 明确时挂载；挂不上的人单独成条（grade 为空），不丢。
 */
export function attachWechat(rows, { profiles = [], messages = [] }) {
  const profByWxid = new Map();
  for (const p of profiles) {
    if (p.wxid) profByWxid.set(p.wxid, p);
  }

  // 从群消息中提取「某人给出了邮箱」的证据
  const emailByWxid = new Map();
  for (const m of messages) {
    const wxid = m.sender_username;
    if (!wxid) continue;
    for (const e of extractEmails(m.content)) {
      if (!emailByWxid.has(wxid)) emailByWxid.set(wxid, []);
      const list = emailByWxid.get(wxid);
      if (!list.find((x) => x.email === e)) {
        list.push({ email: e, at: m.create_time, snippet: String(m.content).slice(0, 200) });
      }
    }
  }

  const byEmail = new Map();
  for (const r of rows) {
    for (const e of (r.emails && r.emails.length ? r.emails : [r.email]).filter(Boolean)) {
      if (!byEmail.has(e)) byEmail.set(e, r);
    }
  }
  const byName = new Map();
  for (const r of rows) {
    const n = normalizeName(r.name);
    if (n) byName.set(n, r);
  }

  const matched = new Set();
  const orphans = [];

  for (const [wxid, p] of profByWxid) {
    const nick = p.nick || "";
    const alias = p["别名"] || "";
    const wxEmails = emailByWxid.get(wxid) || [];
    const wxEmail = wxEmails.length ? wxEmails[wxEmails.length - 1].email : "";

    let target = null;
    let how = "";
    if (wxEmail && byEmail.has(wxEmail)) {
      target = byEmail.get(wxEmail);
      how = "email";
    } else {
      for (const cand of [nick, alias]) {
        const n = normalizeName(cand);
        if (!n) continue;
        if (byName.has(n)) {
          target = byName.get(n);
          how = "nick-exact";
          break;
        }
        // 前缀包含：齐喆 ↔ 齐喆AQ
        if (n.length >= 2) {
          for (const [rn, r] of byName) {
            if (rn.length >= 2 && (rn.startsWith(n) || n.startsWith(rn))) {
              target = r;
              how = "nick-prefix";
              break;
            }
          }
        }
        if (target) break;
      }
    }

    const wxInfo = {
      wxid,
      nick,
      alias,
      matchedBy: how || "none",
      emailFromGroup: wxEmail,
      emailEvidence: wxEmails.length ? wxEmails[wxEmails.length - 1].snippet : "",
    };

    if (target) {
      target.wechat = wxInfo;
      if (!target.sources.includes("wx")) target.sources.push("wx");
      if (!target.email && wxEmail) {
        target.email = wxEmail;
        target.evidence.push("wx-email:" + wxEmail);
      }
      target.evidence.push("wx:" + (how || "profile-only"));
      matched.add(wxid);
    } else {
      orphans.push({
        key: "wx:" + wxid,
        uid: uidOf("wx:" + wxid),
        name: nick,
        phone: "",
        email: wxEmail,
        github: "",
        status: "",
        grade: "",
        total: 0,
        action: "",
        intentId: "",
        wechat: wxInfo,
        sources: ["wx"],
        evidence: ["wx:orphan"],
        firstSeenAt: "",
        updatedAt: "",
      });
    }
  }

  return { rows: [...rows, ...orphans], orphans };
}

/**
 * 应用人工层：manual 记录按 key 或 uid 匹配，字段逐个覆盖；未匹配的人工记录原样追加。
 * 人工层可含 { key | uid | email | phone, name?, grade?, note?, email?, phone?, github?, action? }
 */
export function applyManual(rows, manualRows) {
  const byKey = new Map(rows.map((r) => [r.key, r]));
  const byUid = new Map(rows.map((r) => [r.uid, r]));
  const out = [...rows];
  const applied = [];

  for (const m of manualRows) {
    let target = null;
    if (m.uid && byUid.has(m.uid)) target = byUid.get(m.uid);
    else if (m.key && byKey.has(m.key)) target = byKey.get(m.key);
    else if (m.key && byUid.has(m.key)) target = byUid.get(m.key);
    else if (m.key) {
      const matches = out.filter(r => m.key.includes('@')
        ? [r.email, ...(r.emails || [])].includes(normalizeEmail(m.key))
        : r.phone && r.phone === normalizePhone(m.key));
      if (matches.length !== 1) throw new Error('人工层 key 未唯一匹配，请使用导出的 uid');
      target = matches[0];
    }
    else if (m.email && byKey.has("email:" + normalizeEmail(m.email))) target = byKey.get("email:" + normalizeEmail(m.email));
    else if (m.phone && byKey.has("phone:" + normalizePhone(m.phone))) target = byKey.get("phone:" + normalizePhone(m.phone));

    if (!target) {
      // 人工新增的人（例如群里补录、无表单记录）
      const key = m.key || personKeyOf(m);
      const rec = {
        key,
        uid: uidOf(key),
        name: m.name || "",
        phone: normalizePhone(m.phone),
        email: normalizeEmail(m.email),
        github: m.github || "",
        status: m.status || "",
        grade: m.grade || "",
        total: Number(m.total) || 0,
        action: m.action || "",
        intentId: "",
        wechat: null,
        sources: ["manual"],
        evidence: ["manual:create"],
        manualNote: m.note || "",
        firstSeenAt: m.at || "",
        updatedAt: m.at || "",
      };
      out.push(rec);
      byKey.set(key, rec);
      byUid.set(rec.uid, rec);
      applied.push({ key, uid: rec.uid, created: true });
      continue;
    }

    const manualFields = {};
    for (const f of ["name", "phone", "email", "github", "status", "grade", "total", "action"]) {
      if (!(f in m)) continue;
      const v = m[f];
      manualFields[f] = v;
      if (v === null || v === "") {
        // 明确置空
        if (f === "total") target.total = 0;
        else target[f] = "";
      } else if (f === "phone") target.phone = normalizePhone(v);
      else if (f === "email") target.email = normalizeEmail(v);
      else if (f === "total") target.total = Number(v) || 0;
      else target[f] = v;
    }
    if (m.note) target.manualNote = m.note;
    if (!target.sources.includes("manual")) target.sources.push("manual");
    target.manualFields = { ...(target.manualFields || {}), ...manualFields };
    target.evidence.push("manual:patch");
    applied.push({ key: target.key, uid: target.uid, fields: Object.keys(manualFields) });
  }

  return { rows: out, applied };
}

// ---------- 就绪判定 ----------

/**
 * 是否可发邮件：有邮箱 + 分级达标 + 未在抑制名单
 * @param {object} rec roster 记录
 * @param {{replyGrades?: string[], suppressed?: {emails?: string[], uids?: string[]}}} opts
 */
export function isReplyReady(rec, opts = {}) {
  const grades = opts.replyGrades || ["S", "A"];
  if (!rec || !rec.email) return { ok: false, reason: "no_email" };
  if (!rec.wechat?.wxid || !/^[\w.%+-]+@[\w.-]+\.[A-Za-z]{2,}$/.test(rec.email)) return {ok:false, reason:'unverified_contact'};
  if (rec.wechat.matchedBy === 'nick-prefix' && !rec.manualFields?.email) return {ok:false, reason:'verify_identity'};
  if (!grades.includes(rec.grade)) return { ok: false, reason: "grade:" + (rec.grade || "none") };
  const sup = opts.suppressed || {};
  if ((sup.emails || []).includes(rec.email)) return { ok: false, reason: "suppressed_email" };
  if ((sup.uids || []).includes(rec.uid)) return { ok: false, reason: "suppressed_uid" };
  return { ok: true, reason: "ok" };
}

// ---------- 主入口 ----------

export function loadRoster(opts = {}) {
  const merged = readJsonl(opts.mergedFile || P.merged);
  if (merged.length) return merged;
  return buildRoster(opts).rows;
}

export function buildRoster({ intentRecords = [], wxProfiles = [], wxMessages = [], manual = null } = {}) {
  const base = fromIntentRecords(intentRecords);
  const withWx = attachWechat(base, { profiles: wxProfiles, messages: wxMessages });
  const manualRows = manual === null ? loadManual() : manual;
  const withManual = applyManual(withWx.rows, manualRows);
  return { rows: withManual.rows, orphans: withWx.orphans, manualApplied: withManual.applied };
}

export const PATHS = P;

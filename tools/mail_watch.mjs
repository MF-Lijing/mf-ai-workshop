#!/usr/bin/env node
/**
 * mail_watch.mjs — IMAP 增量收件
 *
 * 只做一件事：把邮箱里的邮件增量拉下来，落成本地 JSONL。
 * 不分类、不回复、不删邮件 —— 那些是 mail_classify / mail_reply / mail_manage 的事。
 *
 * 用法：
 *   node tools/mail_watch.mjs                 # 增量拉取 INBOX
 *   node tools/mail_watch.mjs --all           # 增量拉取所有可选信箱
 *   node tools/mail_watch.mjs --full          # 忽略游标，重扫整个信箱
 *   node tools/mail_watch.mjs --limit 20      # 只拉最近 20 封（调试用）
 *   node tools/mail_watch.mjs --show          # 只打印状态，不拉取
 *
 * 产物：
 *   data/mail-inbox.jsonl   每封一行（按 mailbox+uid 去重）
 *   data/mail-cursor.json   每个信箱的 uidValidity + lastUid
 */
import fs from "node:fs";
import path from "node:path";
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { resolveFromRoot, loadEnv } from "./lib/env.mjs";

loadEnv();

const arg = (name, dflt = "") => {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return dflt;
  const eq = hit.indexOf("=");
  return eq === -1 ? true : hit.slice(eq + 1);
};
const has = (name) => process.argv.includes(`--${name}`);

const STORE = resolveFromRoot("data/mail-inbox.jsonl");
const CURSOR = resolveFromRoot("data/mail-cursor.json");
const LOCK = resolveFromRoot("data/mail-watch.lock");
const SECRETS = resolveFromRoot("secrets.local.json");
const BODY_CHARS = Number(arg("body-chars", 20000));

const jsonBig = (v) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));

function readJson(file, dflt) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return dflt;
  }
}
function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, 2), "utf8");
}
function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}
function appendJsonl(file, rows) {
  if (!rows.length) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
}

/** 邮箱地址规范化，用于判断「这封是不是自己发的」。 */
const normAddr = (a) => String(a || "").trim().toLowerCase();

/** 单实例锁：两个进程抢同一个 UID 游标会重复落库。 */
function acquireLock() {
  if (fs.existsSync(LOCK)) {
    const prev = readJson(LOCK, {});
    const pid = Number(prev.pid || 0);
    let alive = false;
    if (pid) {
      try {
        process.kill(pid, 0);
        alive = true;
      } catch {
        alive = false;
      }
    }
    if (alive) {
      throw new Error(`已有 mail_watch 在跑（pid=${pid}），本次退出`);
    }
  }
  writeJson(LOCK, { pid: process.pid, at: new Date().toISOString() });
}
function releaseLock() {
  try {
    if (fs.existsSync(LOCK)) fs.unlinkSync(LOCK);
  } catch {
    /* 忽略 */
  }
}

function buildClient(secrets) {
  const mail = secrets.mail || {};
  const host = mail.imapHost || String(mail.host || "smtp.qq.com").replace(/^smtp\./i, "imap.");
  const port = Number(mail.imapPort || 993);
  return new ImapFlow({
    host,
    port,
    secure: true,
    auth: { user: mail.user, pass: mail.pass },
    logger: false,
    // QQ 邮箱对并发连接敏感，且这里只做只读同步
    maxIdleTime: 0,
  });
}

/** 把 imapflow 的 envelope 压成我们要的形状。 */
function shapeAddress(list) {
  return (list || []).map((a) => ({ name: a.name || "", address: normAddr(a.address) }));
}

async function syncMailbox(client, mailboxPath, { cursor, full, limit, self, seen } = {}) {
  const lock = await client.getMailboxLock(mailboxPath);
  try {
    const mb = client.mailbox;
    const uidNext = Number(mb.uidNext || 0);
    const uidValidity = String(mb.uidValidity || "");
    const prev = cursor[mailboxPath] || {};
    const sameEpoch = prev.uidValidity && String(prev.uidValidity) === uidValidity;
    const fromUid = full || !sameEpoch ? 1 : Number(prev.lastUid || 0) + 1;

    const exists = Number(mb.exists || 0);
    if (!exists || (uidNext && fromUid >= uidNext)) {
      return { mailbox: mailboxPath, added: 0, scanned: 0, uidNext, uidValidity, fromUid, total: exists };
    }

    let range = fromUid > 1 ? `${fromUid}:*` : "1:*";
    if (limit && fromUid <= 1) {
      range = `${Math.max(1, exists - Number(limit) + 1)}:*`;
    }

    const rows = [];
    let maxUid = sameEpoch ? Number(prev.lastUid || 0) : 0;
    let kept = 0;
    let skippedDup = 0;
    for await (const msg of client.fetch(range, {
      uid: true,
      envelope: true,
      flags: true,
      internalDate: true,
      size: true,
      bodyStructure: true,
      source: true,
    }, {uid: !(limit && fromUid <= 1)})) {
      const uid = Number(msg.uid);
      if (uid < fromUid) continue;
      const key = `${mailboxPath}|${uidValidity}|${uid}`;
      maxUid = Math.max(maxUid, uid);
      if (seen.has(key)) {
        skippedDup += 1;
        continue;
      }
      seen.add(key);
      kept += 1;
      let parsed = null;
      try {
        parsed = await simpleParser(msg.source);
      } catch {
        parsed = null;
      }
      const env = msg.envelope || {};
      const from = shapeAddress(env.from);
      const fromAddr = from[0]?.address || "";
      const to = shapeAddress(parsed ? parsed.to?.value : env.to);
      const cc = shapeAddress(parsed ? parsed.cc?.value : env.cc);
      const text = String(parsed?.text || "").trim();
      const html = String(parsed?.html || "");
      const subject = String(env.subject || parsed?.subject || "").trim();
      const messageId = String(env.messageId || parsed?.messageId || "");
      const inReplyTo = String((parsed?.inReplyTo || env.inReplyTo || "").split(/\s+/)[0] || "");
      const referencesRaw = parsed?.references || env.references || "";
      const references = Array.isArray(referencesRaw)
        ? referencesRaw
        : String(referencesRaw || "").split(/\s+/).filter(Boolean);
      const attachments = (parsed?.attachments || []).map((a) => ({
        filename: a.filename || "",
        size: a.size || 0,
        contentType: a.contentType || "",
      }));

      rows.push({
        mailbox: mailboxPath,
        uid,
        uidValidity,
        messageId,
        inReplyTo,
        references,
        subject,
        automated: !/^no$/i.test(String(parsed?.headers.get('auto-submitted') || 'no')) || !!parsed?.headers.has('list-id'),
        from,
        fromAddr,
        to,
        cc,
        date: (msg.internalDate || env.date || new Date()).toISOString(),
        flags: Array.from(msg.flags || []),
        unseen: !(msg.flags || new Set()).has("\\Seen"),
        size: Number(msg.size || 0),
        hasAttachments: attachments.length > 0,
        attachments,
        // 只留纯文本正文；HTML 单独存长度指示，避免 JSONL 爆量
        text: text.slice(0, BODY_CHARS),
        textLen: text.length,
        htmlLen: html.length,
        direction: normAddr(fromAddr) === normAddr(self) ? "outgoing" : "incoming",
        // 保存 messageId 供 mail_reply 写 In-Reply-To
        fetchedAt: new Date().toISOString(),
      });
      if (rows.length >= 25) appendJsonl(STORE, rows.splice(0));
    }

    while (rows.length) {
      const batch = rows.splice(0, 200);
      appendJsonl(STORE, batch);
    }

    cursor[mailboxPath] = { uidValidity, lastUid: maxUid, updatedAt: new Date().toISOString() };
    return {
      mailbox: mailboxPath,
      added: kept,
      skippedDup,
      scanned: exists,
      uidNext,
      uidValidity,
      fromUid,
      total: exists,
      maxUid,
    };
  } finally {
    lock.release();
  }
}

async function main() {
  const secrets = readJson(SECRETS, null);
  if (!secrets?.mail?.user || !secrets?.mail?.pass) {
    console.error("secrets.local.json 缺 mail.user / mail.pass");
    process.exit(1);
  }
  const self = secrets.mail.user;
  const cursor = readJson(CURSOR, {});
  const seen = new Set(readJsonl(STORE).map((r) => `${r.mailbox}|${r.uidValidity}|${r.uid}`));

  const client = buildClient(secrets);
  await client.connect();
  const report = [];
  try {
    const list = await client.list();
    const usable = list.filter(m => ![...m.flags].some(flag => /^\\(?:noselect|nonexistent)$/i.test(flag)));
    const wantAll = has("all");
    const only = arg("mailbox", "");
    let targets = usable.map((m) => m.path);
    if (only) targets = [String(only)];
    else if (!wantAll) {
      const inbox = usable.find((m) => m.specialUse === "\\Inbox" || /^INBOX$/i.test(m.path));
      targets = [inbox ? inbox.path : "INBOX"];
    }

    if (has("show")) {
      for (const t of targets) {
        const st = await client.status(t, { messages: true, unseen: true, uidNext: true, uidValidity: true });
        report.push({ mailbox: t, status: JSON.parse(jsonBig(st)), cursor: cursor[t] || null });
      }
    } else {
      for (const t of targets) {
        try {
          const r = await syncMailbox(client, t, {
            cursor,
            full: has("full"),
            limit: Number(arg("limit", 0)) || 0,
            self,
            seen,
          });
          report.push(r);
        } catch (err) {
          report.push({ mailbox: t, error: String(err && err.message ? err.message : err) });
          process.exitCode = 1;
        }
      }
      writeJson(CURSOR, cursor);
    }
  } finally {
    try {
      await client.logout();
    } catch {
      /* 忽略 */
    }
  }

  const stored = readJsonl(STORE);
  const uniq = new Set(stored.map((r) => `${r.mailbox}|${r.uidValidity}|${r.uid}`));
  const summary = {
    at: new Date().toISOString(),
    mailboxes: report,
    stored: stored.length,
    unique: uniq.size,
    duplicated: stored.length - uniq.size,
    incoming: stored.filter((r) => r.direction === "incoming").length,
    outgoing: stored.filter((r) => r.direction === "outgoing").length,
    unseen: stored.filter((r) => r.unseen).length,
  };
  writeJson(resolveFromRoot("data/mail-watch.last.json"), summary);
  console.log(JSON.stringify(summary, null, 2));
}

acquireLock();
try {
  await main();
} catch (err) {
  console.error("mail_watch 失败:", err && err.stack ? err.stack : err);
  process.exitCode = 1;
} finally {
  releaseLock();
}

#!/usr/bin/env node
/**
 * mail_manage.mjs — 邮箱清理 / 归档 / 标记
 *
 * 只基于 mail_classify 的分类结果做「管理动作」，本身不做判断。
 * 默认 dry-run：不加 --apply 一律不动邮箱。
 *
 * 规则（保守）：
 *   1. flag_seen    自家通知 / 系统通知 / 订阅 → 标记已读（未读堆到 121 封是主要痛点）
 *   2. move_spam    垃圾（发票/贷款/中奖…）→ 移到 Junk
 *   3. move_archive 自家旧通知（默认 30 天前）→ 移到归档目录
 *   4. 一律不碰 category=reply / needsReply=true 的邮件（那是真人在回话）
 *
 * 用法：
 *   node tools/mail_manage.mjs                  # dry-run 出计划
 *   node tools/mail_manage.mjs --apply          # 真的执行
 *   node tools/mail_manage.mjs --only flag_seen # 只做某一类动作
 *   node tools/mail_manage.mjs --days 60        # 归档阈值改成 60 天
 *   node tools/mail_manage.mjs --max 100        # 单次最多处理 100 封
 *   node tools/mail_manage.mjs --archive 归档    # 指定归档目录名
 *
 * 产物：
 *   data/mail-manage.log.jsonl  每次动作一行
 *   data/mail-manage.last.txt   人读报告
 *   data/mail-manage.last.json  机器读报告
 */
import fs from "node:fs";
import path from "node:path";
import { ImapFlow } from "imapflow";
import { resolveFromRoot, loadEnv } from "./lib/env.mjs";

loadEnv();

const arg = (name, dflt = "") => {
  const i = process.argv.findIndex((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (i === -1) return dflt;
  const hit = process.argv[i];
  const eq = hit.indexOf("=");
  if (eq !== -1) return hit.slice(eq + 1);
  // 支持 `--x v` 形式：下一个不是 flag 才算值，否则当布尔 true
  const next = process.argv[i + 1];
  if (next && !next.startsWith("--")) return next;
  return true;
};
const has = (name) => process.argv.includes(`--${name}`);

const P = {
  secrets: resolveFromRoot("secrets.local.json"),
  inbox: resolveFromRoot("data/mail-inbox.jsonl"),
  classified: resolveFromRoot("data/mail-classified.jsonl"),
  log: resolveFromRoot("data/mail-manage.log.jsonl"),
  report: resolveFromRoot("data/mail-manage.last.txt"),
  last: resolveFromRoot("data/mail-manage.last.json"),
};

const APPLY = has("apply");
const ONLY = String(arg("only", "") || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const DAYS = Number(arg("days", 30)) || 30;
const MAX = Number(arg("max", 500)) || 500;
const ARCHIVE = String(arg("archive", "归档") || "归档");
const SPAM_BOX = String(arg("spam-box", "Junk") || "Junk");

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
function maskAddr(addr) {
  const s = String(addr || "");
  const at = s.indexOf("@");
  if (at < 1) return s ? s.slice(0, 1) + "***" : "(空)";
  return s.slice(0, 2) + "***" + s.slice(at);
}
const ageDays = (iso) => {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return 0;
  return (Date.now() - t) / 86400000;
};

/** 读出分类结果，和 inbox 里的未读/时间信息对齐。 */
function loadRows() {
  const inbox = readJsonl(P.inbox);
  const byKey = new Map();
  for (const m of inbox) byKey.set(`${m.mailbox}|${m.uid}`, m);

  const out = [];
  for (const c of readJsonl(P.classified)) {
    const src = byKey.get(`${c.mailbox}|${c.uid}`) || {};
    out.push({
      mailbox: c.mailbox,
      uid: c.uid,
      messageId: c.messageId || "",
      subject: c.subject || "",
      date: c.date || src.date || "",
      fromAddr: c.fromAddr || "",
      fromName: c.fromName || "",
      category: c.category || "other",
      needsReply: !!c.needsReply,
      unseen: src.unseen === true || (Array.isArray(src.flags) && !src.flags.includes("\\Seen")),
    });
  }
  return out;
}

/** 规划动作：只产出「要做什么」，不做任何 IMAP 调用。 */
function plan(rows) {
  const ops = [];
  const skipped = [];
  const seenHandled = new Set();

  for (const m of rows) {
    const id = `${m.mailbox}|${m.uid}`;
    if (seenHandled.has(id)) continue;

    // 真人在回话的不动
    if (m.category === "reply" || m.needsReply) {
      skipped.push({ ...m, reason: "is_reply" });
      continue;
    }

    if (m.category === "spam") {
      ops.push({ op: "move_spam", mailbox: m.mailbox, uid: m.uid, row: m });
      seenHandled.add(id);
      continue;
    }

    if (m.category === "self" && ageDays(m.date) > DAYS && m.mailbox !== ARCHIVE) {
      ops.push({ op: "move_archive", mailbox: m.mailbox, uid: m.uid, row: m });
      seenHandled.add(id);
      continue;
    }

    if (m.unseen && ["self", "notification", "newsletter"].includes(m.category)) {
      ops.push({ op: "flag_seen", mailbox: m.mailbox, uid: m.uid, row: m });
      seenHandled.add(id);
      continue;
    }

    skipped.push({ ...m, reason: "no_rule" });
  }

  const filtered = ONLY.length ? ops.filter((o) => ONLY.includes(o.op)) : ops;

  // 同一 mailbox + 同一动作合并成一次 IMAP 调用，但要保留原始记录做日志
  const groups = new Map();
  for (const o of filtered.slice(0, MAX)) {
    const k = `${o.mailbox}|${o.op}`;
    if (!groups.has(k)) groups.set(k, { mailbox: o.mailbox, op: o.op, items: [] });
    groups.get(k).items.push(o);
  }
  return { ops: filtered, groups: [...groups.values()], skipped };
}

function describeOp(op) {
  if (op === "flag_seen") return "标记已读";
  if (op === "move_spam") return `移到 ${SPAM_BOX}`;
  if (op === "move_archive") return `移到 ${ARCHIVE}`;
  return op;
}

async function ensureFolder(client, name) {
  const boxes = await client.list();
  if (boxes.some((b) => b.path === name)) return true;
  try {
    await client.mailboxCreate(name);
    return true;
  } catch (e) {
    return false;
  }
}

function connect(secrets) {
  const mail = secrets.mail || {};
  const host = mail.imapHost || String(mail.host || "smtp.qq.com").replace(/^smtp\./, "imap.");
  const client = new ImapFlow({
    host,
    port: Number(mail.imapPort || 993),
    secure: true,
    auth: { user: mail.user, pass: mail.pass },
    logger: false,
    maxIdleTime: 0,
  });
  return client;
}

/** 拉一次邮箱真实状态：哪些 uid 还在、是否已读。
 *  本地 jsonl 是快照，移走/已读后不会自动刷新，所以 plan 必须问邮箱而不是问文件。 */
async function liveState(secrets, mailboxes) {
  const client = connect(secrets);
  const out = new Map();
  await client.connect();
  try {
    for (const box of mailboxes) {
      const m = new Map();
      try {
        const lock = await client.getMailboxLock(box);
        try {
          for await (const msg of client.fetch("1:*", { uid: true, flags: true }, { uid: true })) {
            const seen = msg.flags instanceof Set ? msg.flags.has("\\Seen") : String(msg.flags || "").includes("\\Seen");
            m.set(msg.uid, { unseen: !seen });
          }
        } finally {
          lock.release();
        }
      } catch (e) {
        // 信箱不存在或打不开：当作空表，相关计划自然被丢弃
      }
      out.set(box, m);
    }
  } finally {
    await client.logout().catch(() => {});
  }
  return out;
}

async function applyGroups(groups, secrets) {
  const client = connect(secrets);
  await client.connect();
  const results = [];
  try {
    const needsArchive = groups.some((g) => g.op === "move_archive");
    if (needsArchive) await ensureFolder(client, ARCHIVE);

    for (const g of groups) {
      const uids = g.items.map((i) => i.uid);
      const range = uids.join(",");
      let ok = true;
      let err = "";
      const lock = await client.getMailboxLock(g.mailbox);
      try {
        if (g.op === "flag_seen") {
          await client.messageFlagsAdd(range, ["\\Seen"], { uid: true });
        } else if (g.op === "move_spam") {
          await client.messageMove(range, SPAM_BOX, { uid: true });
        } else if (g.op === "move_archive") {
          await client.messageMove(range, ARCHIVE, { uid: true });
        }
      } catch (e) {
        ok = false;
        err = e && e.message ? e.message : String(e);
      } finally {
        lock.release();
      }
      for (const item of g.items) {
        results.push({
          at: new Date().toISOString(),
          op: g.op,
          mailbox: g.mailbox,
          uid: item.uid,
          ok,
          error: err,
          category: item.row.category,
          toMasked: maskAddr(item.row.fromAddr),
          subject: String(item.row.subject || "").slice(0, 120),
        });
      }
    }
  } finally {
    await client.logout().catch(() => {});
  }
  return results;
}

async function main() {
  const secrets = readJson(P.secrets, {});
  if (!secrets.mail || !secrets.mail.user || !secrets.mail.pass) {
    console.error("缺少 secrets.local.json 的 mail.user / mail.pass");
    process.exit(1);
  }
  if (!fs.existsSync(P.classified)) {
    console.error("找不到 data/mail-classified.jsonl，先跑 node tools/mail_classify.mjs");
    process.exit(1);
  }

  let rows = loadRows().filter(r => r.mailbox === 'INBOX');
  // 以邮箱真实状态为准：已移走的 uid 丢弃、已读状态刷新（本地快照不会自己更新）
  let stale = 0;
  if (!has("no-live")) {
    const boxes = [...new Set(rows.map((r) => r.mailbox))];
    const live = await liveState(secrets, boxes);
    rows = rows.filter((r) => {
      const st = live.get(r.mailbox) && live.get(r.mailbox).get(r.uid);
      if (!st) {
        stale++;
        return false;
      }
      r.unseen = st.unseen;
      return true;
    });
  }
  const { ops, groups, skipped } = plan(rows);

  const lines = [];
  lines.push(`mail_manage · ${APPLY ? "APPLY（真动邮箱）" : "dry-run（只看计划）"}`);
  lines.push(`规则：已读标记（self/notification/newsletter）· 垃圾→${SPAM_BOX} · 自家邮件 >${DAYS} 天→${ARCHIVE}`);
  if (ONLY.length) lines.push(`仅动作：${ONLY.join(", ")}`);
  lines.push(
    `扫描 ${rows.length} 封（本地快照已失效 ${stale} 条已丢弃），计划 ${ops.length} 个动作（上限 ${MAX}），分 ${groups.length} 批`
  );
  lines.push(`不碰：reply/needsReply，共 ${skipped.filter((s) => s.reason === "is_reply").length} 封`);

  const byOp = ops.reduce((a, o) => ((a[o.op] = (a[o.op] || 0) + 1), a), {});
  if (Object.keys(byOp).length) {
    lines.push("");
    lines.push("--- 计划 ---");
    for (const [op, n] of Object.entries(byOp)) lines.push(`  ${describeOp(op)}：${n} 封`);
    const preview = ops.slice(0, 12);
    for (const o of preview) {
      lines.push(
        `  - ${describeOp(o.op)} | ${o.row.category} | ${maskAddr(o.row.fromAddr)} | ${String(
          o.row.subject || ""
        ).slice(0, 48)}`
      );
    }
    if (ops.length > preview.length) lines.push(`  … 另有 ${ops.length - preview.length} 封`);
  } else {
    lines.push("");
    lines.push("--- 计划 ---");
    lines.push("  无事可做（邮件已经很干净）");
  }

  let results = [];
  if (APPLY && groups.length) {
    results = await applyGroups(groups, secrets);
    appendJsonl(P.log, results);
    const okCount = results.filter((r) => r.ok).length;
    lines.push("");
    lines.push("--- 执行结果 ---");
    lines.push(`成功 ${okCount} / 失败 ${results.length - okCount}`);
    for (const r of results.filter((x) => !x.ok).slice(0, 10)) {
      lines.push(`  ! ${r.op} uid=${r.uid} ${r.error}`);
    }
  }

  const report = lines.join("\n");
  fs.mkdirSync(path.dirname(P.report), { recursive: true });
  fs.writeFileSync(P.report, report, "utf8");
  writeJson(P.last, {
    at: new Date().toISOString(),
    mode: APPLY ? "apply" : "dry-run",
    rows: rows.length,
    planned: ops.length,
    byOp,
    skippedIsReply: skipped.filter((s) => s.reason === "is_reply").length,
    applied: results.length,
    appliedOk: results.filter((r) => r.ok).length,
  });
  console.log(report);
}

main().catch((e) => {
  console.error("mail_manage 失败：", e && e.message ? e.message : e);
  process.exit(1);
});

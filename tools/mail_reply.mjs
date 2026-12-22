#!/usr/bin/env node
/**
 * mail_reply.mjs —— 对「来信」自动回信（第 7 步）
 *
 * 依赖前置：mail_watch.mjs → data/mail-inbox.jsonl
 *           mail_classify.mjs → data/mail-classified.jsonl（category=reply / needsReply=true）
 *           roster_sync.mjs → data/群友信息库.jsonl
 *
 * 门禁（全部复用 dispatch 既有机制，不另造）：
 *   1. 发件人必须在群友信息库中（陌生人一律不自动回，进人工队列）
 *   2. grade ∈ config.replyGrades（默认 S/A）
 *   3. 不在抑制名单（suppression）
 *   4. 安静时段不发（改为待发，下次运行再说）
 *   5. 每人 7 天频率上限（frequencyCap.perWeek）
 *   6. 同一封来信只回一次（按 incoming messageId 判重）
 *   7. LLM 撰写失败不回（宁可不回，也不发通用话术）
 *
 * 默认 dry-run，--send 才真发。
 *
 * 用法：
 *   node tools/mail_reply.mjs                 # 预览
 *   node tools/mail_reply.mjs --show          # 只看状态
 *   node tools/mail_reply.mjs --send          # 真发
 *   node tools/mail_reply.mjs --no-llm        # 不调 LLM（仅用于调试渲染）
 *   node tools/mail_reply.mjs --all-grades    # 忽略分级闸（调试用）
 */
import fs from "node:fs";
import path from "node:path";
import { resolveFromRoot, loadEnv } from "./lib/env.mjs";
import * as core from "./lib/dispatch-core.mjs";
import { composeReply } from "./lib/reply-compose.mjs";
import {newText,historyFor,reconcile,followup} from './lib/mail-thread.mjs';
import emailChannel from "./channels/email.mjs";

loadEnv();

const argv = process.argv.slice(2);
const has = (k) => argv.includes(k);
const arg = (k, d = "") => {
  const i = argv.indexOf(k);
  if (i < 0) return d;
  const v = argv[i + 1];
  return v && !v.startsWith("--") ? v : true;
};

const P = {
  config: resolveFromRoot("tools/dispatch.config.json"),
  secrets: resolveFromRoot("secrets.local.json"),
  classified: resolveFromRoot(arg("--classified", "data/mail-classified.jsonl")),
  roster: resolveFromRoot(arg("--roster", "data/群友信息库.jsonl")),
  template: resolveFromRoot("tools/templates/reply.email.md"),
  log: resolveFromRoot(arg("--log", "data/mail-reply.log.jsonl")),
  report: resolveFromRoot("data/mail-reply.last.txt"),
  last: resolveFromRoot("data/mail-reply.last.json"),
};

import { isReplyReady } from './lib/roster.mjs';
const send = has("--send");
if (send && (has('--no-llm') || has('--all-grades'))) throw new Error('调试模式禁止真发');
const showOnly = has("--show");
const useLlm = !has("--no-llm");
const allGrades = has("--all-grades");

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

const config = readJson(P.config, {});
const secrets = readJson(P.secrets, {});
const suppression = readJson(resolveFromRoot(config.ledger?.suppression || "data/suppression.json"), {
  phones: [],
  emails: [],
  uids: [],
});

const replyGrades = new Set(
  String(
    allGrades ? "S,A,B,C" : ((config.replyGrades || ["S", "A"]).join(","))
  )
    .split(",")
    .map((g) => g.trim().toUpperCase())
    .filter(Boolean)
);

const now = new Date();
const logRows = core.readJsonl(P.log);
const dispatchLog = core.readJsonl(resolveFromRoot(config.ledger?.log || "data/dispatch-log.jsonl"));

/* ---------- 群友索引：email(lower) → roster row ---------- */
function buildEmailIndex(rows) {
  const idx = new Map();
  for (const r of rows) {
    const list = new Set();
    if (r.email) list.add(core.normalizeEmail(r.email));
    for (const e of r.emails || []) if (e) list.add(core.normalizeEmail(e));
    for (const e of list) if (e && !idx.has(e)) idx.set(e, r);
  }
  return idx;
}


/* ---------- 主题：统一 Re: 前缀，避免层层 Re: ---------- */
function replySubject(subject) {
  const base = String(subject || "").replace(/^\s*((re|回复|答复)\s*[:：]\s*)+/gi, "").trim();
  return `Re: ${base || "校准力·铭方AI"}`;
}

/* ---------- 引用链 ---------- */
function buildReferences(incoming) {
  const prev = Array.isArray(incoming.references)
    ? incoming.references
    : incoming.references
    ? [incoming.references]
    : [];
  const list = prev.filter(Boolean);
  if (incoming.messageId && !list.includes(incoming.messageId)) list.push(incoming.messageId);
  return list.slice(-10);
}

async function main() {
  const classified = core.readJsonl(P.classified);
  if (!classified.length) {
    console.log("没有分类结果，先跑 node tools/mail_classify.mjs");
    return;
  }
  const roster = core.readJsonl(P.roster);
  if (!roster.length) {
    console.log("群友信息库为空，先跑 node tools/roster_sync.mjs");
    return;
  }

  const emailIdx = buildEmailIndex(roster);
  const syncIds = () => reconcile(secrets.mail,resolveFromRoot(config.ledger.outbox),roster);
  await syncIds();
  const uidsSent = new Set();
  const inbox = new Map(core.readJsonl(resolveFromRoot('data/mail-inbox.jsonl')).filter(m=>m.mailbox==='INBOX').map(m=>[m.messageId,m]));
  const repliedMessageIds = new Set(
    logRows.filter((r) => r.ok && r.incomingMessageId).map((r) => r.incomingMessageId)
  );

  const candidates = classified.filter(
    (m) => m.category === "reply" && m.direction === "incoming" && m.needsReply !== false
  );

  const planned = [];
  const skipped = [];

  for (const m of candidates) {
    if (has('--only-inbox-uid') && (m.mailbox!=='INBOX' || String(m.uid)!==arg('--only-inbox-uid') || m.fromAddr!==arg('--expect-email'))) continue;
    const from = core.normalizeEmail(m.fromAddr);
    const person = emailIdx.get(from);
    if (!person) {
      skipped.push({ who: core.maskContact(from, "email"), subject: m.subject, reason: "unknown_sender" });
      continue;
    }
    const source = inbox.get(m.messageId);
    if (!m.messageId || m.mailbox !== 'INBOX' || !source?.text || source.fromAddr !== from || source.automated || !isReplyReady(person).ok || person.email !== from || roster.filter(r=>r.email===from).length!==1) {
      skipped.push({who:core.maskContact(from,'email'),reason:'unverified'});
      continue;
    }
    if (repliedMessageIds.has(m.messageId) || uidsSent.has(person.uid)) {
      skipped.push({
        who: core.maskContact(from, "email"),
        uid: person.uid,
        grade: person.grade || "-",
        subject: m.subject,
        reason: "already_replied",
      });
      continue;
    }
    const grade = String(person.grade || "").toUpperCase();
    if (!replyGrades.has(grade)) {
      skipped.push({
        who: core.maskContact(from, "email"),
        uid: person.uid,
        grade: grade || "-",
        subject: m.subject,
        reason: `grade:${grade || "-"}`,
      });
      continue;
    }
    if (core.isSuppressed(person, suppression)) {
      skipped.push({
        who: core.maskContact(from, "email"),
        uid: person.uid,
        grade,
        subject: m.subject,
        reason: "suppressed",
      });
      continue;
    }
    if (core.inQuietHours(now, config.quietHours || {})) {
      skipped.push({
        who: core.maskContact(from, "email"),
        uid: person.uid,
        grade,
        subject: m.subject,
        reason: "quiet_hours",
      });
      continue;
    }
    const cap = Number(config.frequencyCap?.perWeek || 0);
    if (cap > 0) {
      const sent = core.recentSendCount([...dispatchLog,...logRows], person.uid, "email", now, 7);
      if (sent >= cap) {
        skipped.push({
          who: core.maskContact(from, "email"),
          uid: person.uid,
          grade,
          subject: m.subject,
          reason: `freq_cap(${sent}/${cap})`,
        });
        continue;
      }
    }

    const question = newText(source.text);
    if (!question || /^(退订|取消订阅|unsubscribe)/i.test(question)) continue;
    const history = historyFor(source,from);
    const continued = history.length || source.inReplyTo || /^\s*(re|回复|答复)[:：]/i.test(m.subject);
    const composed = continued && useLlm ? await followup(question,history) : await composeReply({
      person,
      question,
      answer: "",
      knowledgePoints: [],
      templatePath: "tools/templates/reply.email.md",
      useLlm,
      log: (s) => console.log("  ·", s),
    });

    // LLM 撰写失败 → 不发通用话术，转人工
    if (useLlm && !composed.llm?.used) {
      skipped.push({
        who: core.maskContact(from, "email"),
        uid: person.uid,
        grade,
        subject: m.subject,
        reason: "llm_failed",
      });
      continue;
    }

    uidsSent.add(person.uid);
    const message = {
      to: from,
      subject: replySubject(m.subject),
      text: composed.text,
      html: composed.html,
      inReplyTo: m.messageId || undefined,
      references: buildReferences(m),
    };
    planned.push({
      uid: person.uid,
      name: person.name,
      threadRoot:history.at(-1)?.root || source.messageId,
      question:core.redactPII(question),
      grade,
      toAddr: from,
      toMasked: core.maskContact(from, "email"),
      incomingMessageId: m.messageId,
      inReplyTo: m.messageId || undefined,
      references: buildReferences(m),
      subject: message.subject,
      text: message.text,
      html: message.html,
      llm: composed.llm,
      templateVersion: composed.version,
    });
  }

  // 报告
  const lines = [];
  lines.push(`mail_reply · ${send ? "发送" : "dry-run"}`);
  lines.push(`分级闸 ${[...replyGrades].join("/")}（--all-grades 可绕过）`);
  lines.push(`待回 ${planned.length} 封，跳过 ${skipped.length} 封`);
  if (planned.length) {
    lines.push("");
    lines.push("--- 将发送 ---");
    for (const p of planned) {
      lines.push(`${p.grade} ${p.toMasked} → ${p.subject}`);
      lines.push(`  LLM: ${p.llm?.used ? `${p.llm.provider}/${p.llm.model}` : "未使用"}  知识库: ${p.llm?.sources?.length || 0} 篇`);
    }
  }
  if (skipped.length) {
    const by = {};
    for (const s of skipped) by[s.reason] = (by[s.reason] || 0) + 1;
    lines.push("");
    lines.push("--- 跳过 ---");
    lines.push(Object.entries(by).map(([k, v]) => `${k}=${v}`).join("  "));
    for (const s of skipped) {
      lines.push(`  - ${s.grade || "-"} ${s.who} → ${s.reason}`);
    }
  }
  if (planned.length && !send) {
    lines.push("");
    lines.push("--- 第一封全文 ---");
    lines.push(`To: ${planned[0].toMasked}`);
    lines.push(`Subject: ${planned[0].subject}`);
    lines.push("");
    lines.push(planned[0].text);
  }

  const report = lines.join("\n");
  fs.writeFileSync(P.report, report, "utf8");

  // 真正发送
  const results = [];
  if (send && planned.length) {
    const ctx = { config, secrets, dryRun: false };
    const outboxPath = resolveFromRoot(config.ledger?.outbox || "data/outbox.jsonl");
    for (const p of planned) {
      const message = {
        to: p.toAddr,
        subject: p.subject,
        text: p.text,
        html: p.html,
        inReplyTo: p.inReplyTo,
        references: p.references,
      };
      const res = await emailChannel.send(message, ctx);
      const row = {
        at: new Date().toISOString(),
        ok: !!res.ok,
        campaign: "mail_reply",
        channel: "email",
        uid: p.uid,
        toMasked: p.toMasked,
        subject: p.subject,
        incomingMessageId: p.incomingMessageId,
        threadRoot:p.threadRoot,
        question:p.question,
        providerId: res.providerId,
        reason: res.reason,
        templateVersion: p.templateVersion,
        llm: p.llm,
      };
      results.push(row);
      core.appendJsonl(P.log, row);
      if (row.ok) core.appendJsonl(outboxPath, row);
      else process.exitCode = 1;
    }
    await syncIds();
  }

  // 发送结果回写报告：report 之前是「将发送」快照，发完必须补上真实结果，
  // 否则日志里只有 plan、没有 outcome，出问题无法回溯。
  if (results.length) {
    const tail = ["", "--- 发送结果 ---"];
    for (const r of results) {
      tail.push(
        `- ${r.ok ? "OK" : "FAIL"} ${r.toMasked} → ${r.subject}` +
          (r.reason ? `（${r.reason}）` : "") +
          (r.providerId ? ` mid=${r.providerId}` : "")
      );
    }
    const okCount = results.filter((r) => r.ok).length;
    tail.push(`成功 ${okCount} / 失败 ${results.length - okCount}`);
    const merged = report + "\n" + tail.join("\n");
    fs.writeFileSync(P.report, merged, "utf8");
    console.log(tail.join("\n"));
  }

  console.log(report);
  fs.writeFileSync(
    P.last,
    JSON.stringify(
      {
        at: new Date().toISOString(),
        mode: send ? "send" : "dry-run",
        grades: [...replyGrades],
        planned: planned.length,
        skipped: skipped.length,
        sent: results.length,
        sentOk: results.filter((r) => r.ok).length,
        skipBy: skipped.reduce((a, s) => ((a[s.reason] = (a[s.reason] || 0) + 1), a), {}),
      },
      null,
      2
    ),
    "utf8"
  );
}

main().catch((e) => {
  console.error("mail_reply 失败：", e && e.message ? e.message : e);
  process.exit(1);
});

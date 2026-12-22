#!/usr/bin/env node
/* 第 5 步：分发个人回复与群汇总（默认 dry-run）。
 *
 *   node tools/dispatch_digest.mjs --show          # 预览
 *   node tools/dispatch_digest.mjs --send          # 真发（邮件 + 群）
 *   node tools/dispatch_digest.mjs --channel group --send
 *
 * 数据流：
 *   意向明细.jsonl（联系方式） + qa-questions.jsonl（人→问题簇）
 *   + qa-answers.approved.jsonl（人工批准） → 个人邮件 + 群摘要
 *
 * 群摘要只含【问题】【答案】【补充】和“想带走”主题汇总；
 * 人名/公司/项目名按 tools/sensitive-words.json 与每条记录自动派生词替换。
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

import * as core from "./lib/dispatch-core.mjs";
import { loadEnv, resolveFromRoot } from "./lib/env.mjs";
import { composeReply } from "./lib/reply-compose.mjs";
import emailChannel from "./channels/email.mjs";
import groupChannel from "./channels/group.mjs";
import wechatBotChannel from "./channels/wechat-bot.mjs";

import {isReplyReady, loadRoster} from './lib/roster.mjs';
loadEnv();

function arg(name, fallback = "") {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
function has(name) { return process.argv.includes(name); }
function loadJson(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return fallback; }
}
function sha(text) {
  return crypto.createHash("sha256").update(String(text)).digest("hex").slice(0, 32);
}
function normalize(text) {
  return String(text || "").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}
function bigrams(text) {
  const set = new Set();
  const t = normalize(text);
  for (let i = 0; i < t.length - 1; i += 1) set.add(t.slice(i, i + 2));
  return set;
}
function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter += 1;
  return inter / (a.size + b.size - inter);
}

const dryRun = !has("--send");
const show = has("--show");
const onlyChannel = arg("--channel", "");
const now = arg("--now") ? new Date(arg("--now")) : new Date();
const gradesArg = arg("--grades", "");

const config = loadJson(resolveFromRoot("tools/dispatch.config.json"), {});
const words = loadJson(resolveFromRoot("tools/sensitive-words.json"), {});
const secrets = loadJson(resolveFromRoot("secrets.local.json"), {});
const records = core.readJsonl(resolveFromRoot(arg("--records", "data/意向明细.jsonl")));
const questions = core.readJsonl(resolveFromRoot(arg("--questions", "data/qa-questions.jsonl")));
const approved = core.readJsonl(resolveFromRoot(arg("--approved", "data/qa-answers.approved.jsonl")));
const replyTemplate = core.parseTemplate(fs.readFileSync(resolveFromRoot("tools/templates/reply.email.md"), "utf8"));
const digestTemplate = core.parseTemplate(fs.readFileSync(resolveFromRoot("tools/templates/digest.group.md"), "utf8"));

/* ---- 分级闸 + 抑制名单：决定“哪些人真的可以收到个人邮件” ---- */
const replyGrades = new Set(
  String(gradesArg || (config.replyGrades || ["S", "A"]).join(","))
    .split(",")
    .map((g) => g.trim().toUpperCase())
    .filter(Boolean)
);
const suppression = loadJson(resolveFromRoot(config.ledger.suppression || "data/suppression.json"), {
  phones: [],
  emails: [],
  uids: [],
});
const gradeOf = (p) => String(p.grade || "").toUpperCase();

if (!approved.length) {
  console.error("没有已批准的答案：先审核 data/qa-review.md 并运行 tools/qa_approve.mjs");
  process.exit(1);
}

const people = core.groupByPerson(records).map((p) => {
  const key = p._personKey;
  return { ...p, uid: core.personUid(key) };
});
const clusterByPerson = new Map(questions.map((q) => [q.personUid, q.clusterId]));
const approvedMap = new Map(approved.map((a) => [a.clusterId, a]));

/* ---------------- 脱敏 ---------------- */
const auto = { person: new Set(), org: new Set(), project: new Set() };
for (const p of people) {
  if (p.name && String(p.name).length >= 2) auto.person.add(String(p.name));
  if (p.github) auto.person.add(String(p.github));
  const local = core.normalizeEmail(p.email).split("@")[0];
  if (local.length >= 3) auto.person.add(local);
}
const never = new Set(words.never || []);
const pairs = [];
for (const [cat, repl] of [["person", "某同事"], ["org", "某公司"], ["project", "某项目"]]) {
  for (const w of [...(words[cat] || []), ...auto[cat]]) {
    const word = String(w).trim();
    if (word.length < 2 || never.has(word)) continue;
    pairs.push({ word, repl });
  }
}
pairs.sort((a, b) => b.word.length - a.word.length);
function redact(text) {
  let out = core.redactPII(text);
  for (const { word, repl } of pairs) {
    const esc = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(esc, "gi"), repl);
  }
  return out;
}

/* ---------------- 群摘要 ---------------- */
const membersByCluster = new Map();
for (const p of people) {
  const cid = clusterByPerson.get(p.uid);
  if (!cid) continue;
  if (!membersByCluster.has(cid)) membersByCluster.set(cid, new Set());
  membersByCluster.get(cid).add(p.uid);
}

const digestItems = [...approvedMap.values()]
  .map((a) => ({
    clusterId: a.clusterId,
    count: (membersByCluster.get(a.clusterId) || new Set()).size,
    question: redact(a.question || ""),
    answer: redact(a.answer || ""),
    knowledge: (a.knowledgePoints || []).map(redact).filter(Boolean),
  }))
  .sort((a, b) => b.count - a.count);

const itemsText = digestItems
  .map((it) => {
    let text = `【问题】${it.question}\n【答案】${it.answer}`;
    if (it.knowledge.length) text += `\n【补充】\n${it.knowledge.map((k) => "- " + k).join("\n")}`;
    return text;
  })
  .join("\n\n");

function clusterWants() {
  const groups = [];
  for (const p of people) {
    const want = String(p.wantToBuild || "").trim();
    if (!want) continue;
    const grams = bigrams(want);
    let grp = groups.find((g) => jaccard(g.grams, grams) >= 0.6);
    if (!grp) {
      grp = { label: want, grams, people: new Set() };
      groups.push(grp);
    }
    grp.people.add(p.uid);
  }
  return groups.sort((a, b) => b.people.size - a.people.size).map((g) => ({ label: g.label, count: g.people.size }));
}
const wants = clusterWants();
const wantsSection = wants.length
  ? "\n【本期想带走】\n" + wants.slice(0, 10).map((w) => `- ${redact(w.label)}（${w.count} 人）`).join("\n") + "\n"
  : "";

const digestText = core.renderTemplate(digestTemplate.body, { items: itemsText, wants_section: wantsSection }).trim();
const digestVersion = core.templateVersion(digestTemplate);
const target = arg('--only-uid');
if (has('--only-uid') && (!target || onlyChannel !== 'email')) throw new Error('定向测试必须指定 UID 和 --channel email');
const members = loadRoster();

/* ---------------- 个人邮件 ---------------- */
const logRows = core.readJsonl(resolveFromRoot(config.ledger.log));
const priorReplyUids = new Set(
  logRows.filter((r) => r.ok && r.campaign === "reply").map((r) => r.uid)
);
const personal = [];
const skipped = [];
for (const original of people) {
  if (target && original.uid !== target) continue;
  const member = members.find(r => r.intentId && r.intentId === original.id);
  if (!member || !isReplyReady(member).ok || members.filter(r=>r.email===member.email).length !== 1) continue;
  const p = {...original, ...member, uid:original.uid};
  const cid = clusterByPerson.get(p.uid) || original.id;
  const a = approvedMap.get(cid) || (onlyChannel === 'email' && (p.problemSolved || p.wantToBuild) ? {} : null);
  const idOf = core.maskContact(p.email || p.phone || p.uid, p.email ? "email" : "phone");
  if (!a) {
    skipped.push({ uid: p.uid, who: idOf, grade: gradeOf(p) || "-", reason: "no_answer" });
    continue;
  }
  if (!p.email) {
    skipped.push({ uid: p.uid, who: idOf, grade: gradeOf(p) || "-", reason: "no_email" });
    continue;
  }
  if (!replyGrades.has(gradeOf(p))) {
    skipped.push({ uid: p.uid, who: idOf, grade: gradeOf(p) || "-", reason: `grade:${gradeOf(p) || "-"}` });
    continue;
  }
  if (core.isSuppressed(member, suppression) || core.isSuppressed(p, suppression)) {
    skipped.push({ uid: p.uid, who: idOf, grade: gradeOf(p), reason: "suppressed" });
    continue;
  }
  if (priorReplyUids.has(p.uid) && !has("--resend")) {
    skipped.push({ uid: p.uid, who: idOf, grade: gradeOf(p), reason: "already_replied" });
    continue;
  }
  let composed;
  try {
    composed = await composeReply({
      person: p,
      question: p.problemSolved || p.wantToBuild || a.question || "",
      answer: a.answer || "",
      knowledgePoints: a.knowledgePoints || [],
      sources: a.sources || [],
      templatePath: "tools/templates/reply.email.md",
      useLlm: !has("--no-llm"),
      log: (m) => console.log(`  · 撰写 ${idOf}：${m}`),
    });
  } catch (e) {
    skipped.push({ uid: p.uid, who: idOf, grade: gradeOf(p), reason: `compose_fail` });
    continue;
  }
  if (!composed.llm?.used && (!a.answer || target)) throw new Error('无有效个性化答复，暂停发送');
  personal.push({
    uid: p.uid,
    to: p.email,
    subject: composed.subject,
    text: composed.text,
    html: composed.html,
    dedupeKey: sha([p.uid, cid, composed.version].join("|")),
    llm: composed.llm,
  });
}

/* ---------------- 发送 ---------------- */
const channels = { email: emailChannel, group: groupChannel, wechatBot: wechatBotChannel };
const ctx = { config, secrets, dryRun };
const logPath = resolveFromRoot(config.ledger.log);
const outboxPath = resolveFromRoot(config.ledger.outbox);
const tally = {};

async function deliver(channel, message, campaign) {
  const adapter = channels[channel];
  if (!adapter) return { ok: false, error: "unknown_channel" };
  if (logRows.some((r) => r.dedupeKey === message.dedupeKey && r.ok)) {
    tally[channel] = tally[channel] || { ok: 0, fail: 0, skip: 0 };
    tally[channel].skip += 1;
    return { ok: false, skipped: "already_sent" };
  }
  let result;
  try {
    result = await adapter.send(message, ctx);
  } catch (e) {
    result = { ok: false, error: String(e.message || e) };
  }
  const entry = {
    at: now.toISOString(),
    uid: message.uid || "GROUP",
    channel,
    campaign,
    dedupeKey: message.dedupeKey,
    ok: !!result.ok,
    providerId: result.providerId || '',
    error: result.error || "",
    dryRun,
  };
  if (!dryRun) {
    core.appendJsonl(logPath, entry);
    core.appendJsonl(outboxPath, {
      ...entry,
      toMasked: core.maskContact(message.to, channel === "email" ? "email" : "phone"),
      subject: message.subject || "",
    });
  }
  tally[channel] = tally[channel] || { ok: 0, fail: 0, skip: 0 };
  if (result.ok) tally[channel].ok += 1;
  else tally[channel].fail += 1;
  return result;
}

const doEmail = !onlyChannel || onlyChannel === "email";
const doGroup = !onlyChannel || onlyChannel === "group";
const doWechat = !onlyChannel || onlyChannel === "wechatBot";

const skipBy = {};
for (const s of skipped) skipBy[s.reason] = (skipBy[s.reason] || 0) + 1;

if (doEmail) {
  if (target && (personal.length !== 1 || personal[0].to !== arg('--expect-email'))) throw new Error('定向收件人核验失败');
  tally.email = tally.email || { ok: 0, fail: 0, skip: 0 };
  tally.email.skip += skipped.filter((s) => s.reason !== "no_answer").length;
  for (const message of personal) {
    const result = await deliver("email", message, "reply");
    if (!result.ok && !result.skipped) process.exitCode = 1;
  }
}

const digestMessage = (channel) => ({
  uid: "GROUP",
  to: channel === "wechatBot" ? config.channels.wechatBot.target || "" : "",
  subject: "",
  text: digestText,
  dedupeKey: sha(["digest", channel, digestVersion, digestText].join("|")),
});
if (doGroup) await deliver("group", digestMessage("group"), "digest");
if (doWechat) await deliver("wechatBot", digestMessage("wechatBot"), "digest");

/* ---------------- 输出 ---------------- */
if (dryRun) {
  fs.writeFileSync(
    resolveFromRoot("data/digest-preview.jsonl"),
    JSON.stringify({
      at: now.toISOString(),
      replyGrades: [...replyGrades],
      digest: digestText,
      personal: personal.map((m) => ({
        toMasked: core.maskContact(m.to, "email"),
        subject: m.subject,
        text: m.text,
        html: m.html ? "present" : "missing",
        llm: m.llm || null,
      })),
      skipped,
    }) + "\n",
    "utf8"
  );
}

console.log(`=== digest · ${dryRun ? "dry-run（不发送）" : "SEND"} ===`);
console.log(`分级闸 ${[...replyGrades].join("/")}（--grades 可覆盖）`);
console.log(`问题簇 ${digestItems.length} 个，个人邮件 ${personal.length} 封，群摘要 1 条`);
for (const [channel, c] of Object.entries(tally)) {
  console.log(`  ${channel.padEnd(10)} ok=${c.ok} fail=${c.fail} skip=${c.skip}`);
}
if (skipped.length) {
  const detail = Object.entries(skipBy)
    .map(([reason, n]) => `${reason}=${n}`)
    .join(" ");
  console.log(`跳过明细：${detail}`);
  if (show) {
    for (const s of skipped) console.log(`  - ${s.grade} ${s.who} → ${s.reason}`);
  }
}
if (dryRun) console.log("预览：data/digest-preview.jsonl");
if (show) {
  console.log("\n--- 群摘要 ---\n" + digestText);
  if (personal[0]) console.log("\n--- 个人邮件示例 ---\nTo: " + core.maskContact(personal[0].to, "email") + "\nSubject: " + personal[0].subject + "\n\n" + personal[0].text);
}

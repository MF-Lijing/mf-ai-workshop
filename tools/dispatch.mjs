#!/usr/bin/env node
/* 主动推送 P0：从评分后的 JSONL 生成并发送欢迎/活动/资料消息。
 *
 * 默认 dry-run（只预览，不发送、不写正式账本）：
 *   node tools/dispatch.mjs --campaign welcome
 * 真正发送：
 *   node tools/dispatch.mjs --campaign welcome --send
 * 指定渠道 / 条数 / 时间（测试用）：
 *   node tools/dispatch.mjs --campaign welcome --channel email --limit 5 --send --now 2026-12-06T10:00:00+08:00
 *
 * 发送前统一检查：同意、抑制名单、安静时段、频率上限、幂等键、联系方式是否齐全。
 * 群公告必须使用 <campaign>.group.md 专用模板，避免把私人邮件内容发进群。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as core from "./lib/dispatch-core.mjs";
import emailChannel from "./channels/email.mjs";
import smsChannel from "./channels/sms.mjs";
import groupChannel from "./channels/group.mjs";
import wechatBotChannel from "./channels/wechat-bot.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CHANNELS = { email: emailChannel, sms: smsChannel, group: groupChannel, wechatBot: wechatBotChannel };

function arg(name, fallback = "") {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
function has(name) { return process.argv.includes(name); }
function abs(p) { return path.isAbsolute(p) ? p : path.join(ROOT, p); }
function loadJson(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return fallback; }
}
function shanghaiDate(date) {
  return new Date(date.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

const configPath = abs(arg("--config", "tools/dispatch.config.json"));
const config = loadJson(configPath, null);
if (!config) {
  console.error("找不到配置：" + configPath);
  process.exit(1);
}

const campaign = arg("--campaign", "welcome");
const input = abs(arg("--in", config.input));
const send = has("--send");
const dryRun = !send;
const force = has("--force");
const show = has("--show");
const limit = Number(arg("--limit", "0")) || 0;
const onlyChannel = arg("--channel", "");
const now = arg("--now") ? new Date(arg("--now")) : new Date();
if (Number.isNaN(now.getTime())) {
  console.error("--now 不是合法时间");
  process.exit(1);
}

const templatesDir = abs(config.templatesDir);
const baseTemplatePath = path.join(templatesDir, campaign + ".md");
if (!fs.existsSync(baseTemplatePath)) {
  console.error("找不到模板：" + baseTemplatePath);
  process.exit(1);
}
const baseTemplate = core.parseTemplate(fs.readFileSync(baseTemplatePath, "utf8"));

/** 渠道专用模板优先；群公告没有专用模板就不发。 */
function templateFor(channel) {
  const specific = path.join(templatesDir, `${campaign}.${channel}.md`);
  if (fs.existsSync(specific)) return core.parseTemplate(fs.readFileSync(specific, "utf8"));
  if (channel === "group" || channel === "wechatBot") return null;
  return baseTemplate;
}

const records = core.readJsonl(input);
const people = core.groupByPerson(records).sort((a, b) => Number(b.total || 0) - Number(a.total || 0));
const suppression = loadJson(abs(config.ledger.suppression), {});
const logRows = core.readJsonl(abs(config.ledger.log));
const secrets = loadJson(abs("secrets.local.json"), {});
const ctx = { config, secrets, dryRun };

function buildVars(person) {
  return {
    name: person.name || "",
    grade: person.grade || "",
    total: person.total === undefined ? "" : person.total,
    status: person.status || "",
    problem: person.problemSolved || "",
    want: person.wantToBuild || "",
    offer: Array.isArray(person.contribution) ? person.contribution.join("、") : person.contribution || "",
    detail: person.contributionDetail || "",
    next_action: person.action || "",
    workshop_url: config.workshopUrl || "",
    materials_url: config.materialsUrl || "",
    unsubscribe_url: config.unsubscribeUrl || "",
    date: shanghaiDate(now),
    event_time: (config.event && config.event.time) || "待定",
    event_place: (config.event && config.event.place) || "待定",
    event_topic: (config.event && config.event.topic) || "AI 落地与共创",
  };
}

const tally = {};
function bump(channel, kind, reason) {
  tally[channel] = tally[channel] || { ok: 0, fail: 0, skip: 0, reasons: {} };
  if (kind === "skip") {
    tally[channel].skip += 1;
    tally[channel].reasons[reason] = (tally[channel].reasons[reason] || 0) + 1;
  } else {
    tally[channel][kind] += 1;
  }
}

const preview = [];
let processed = 0;

for (const person of people) {
  if (limit && processed >= limit) break;
  const uid = core.personUid(person._personKey);
  const channels = onlyChannel ? [onlyChannel] : core.segmentChannels(person.grade, config.segments);

  for (const channel of channels) {
    const adapter = CHANNELS[channel];
    if (!adapter) { bump(channel, "skip", "unknown_channel"); continue; }
    const template = templateFor(channel);
    if (!template) { bump(channel, "skip", "no_channel_template"); continue; }

    if (core.needsConsent(channel, template) && !core.consentGiven(person)) {
      bump(channel, "skip", "no_consent"); continue;
    }
    if (core.isSuppressed(person, suppression)) { bump(channel, "skip", "suppressed"); continue; }
    if (core.inQuietHours(now, config.quietHours) && !force) { bump(channel, "skip", "quiet_hours"); continue; }
    if (core.recentSendCount(logRows, uid, channel, now, 7) >= Number(config.frequencyCap.perWeek || 99)) {
      bump(channel, "skip", "frequency_cap"); continue;
    }

    const version = core.templateVersion(template);
    const dk = core.dedupeKey(uid, campaign, channel, version);
    if (logRows.some((row) => row.dedupeKey === dk && row.ok)) { bump(channel, "skip", "already_sent"); continue; }

    const to = channel === "email" ? person.email : channel === "sms" ? person.phone : "";
    if ((channel === "email" || channel === "sms") && !to) { bump(channel, "skip", "missing_contact"); continue; }

    const vars = buildVars(person);
    if (channel === "group" || channel === "wechatBot") {
      // 群里有外部人员：隐去姓名，自由文本里的手机号/邮箱也脱敏；
      // 只公布「问题 + 回复」，完整信息走本人邮箱。
      vars.name = "匿名提问者";
      for (const key of ["problem", "want", "detail", "offer"]) {
        vars[key] = core.redactPII(vars[key]);
      }
    }
    const message = {
      uid,
      to,
      subject: core.renderTemplate(template.meta.subject || "", vars),
      text: core.renderTemplate(template.body, vars).trim(),
      vars,
      campaign,
      channel,
      dedupeKey: dk,
    };

    let result;
    try {
      result = await adapter.send(message, ctx);
    } catch (e) {
      result = { ok: false, error: String(e.message || e), retryable: true };
    }

    const entry = {
      at: now.toISOString(),
      uid,
      channel,
      campaign,
      templateVersion: version,
      dedupeKey: dk,
      ok: !!result.ok,
      error: result.error || "",
      dryRun,
    };
    if (dryRun) {
      preview.push({
        ...entry,
        toMasked: core.maskContact(to, channel === "sms" ? "phone" : "email"),
        subject: message.subject,
        text: message.text,
      });
    } else {
      core.appendJsonl(abs(config.ledger.log), entry);
      core.appendJsonl(abs(config.ledger.outbox), {
        ...entry,
        toMasked: core.maskContact(to, channel === "sms" ? "phone" : "email"),
        subject: message.subject,
      });
    }
    bump(channel, result.ok ? "ok" : "fail", result.error);
  }
  processed += 1;
}

if (dryRun && preview.length) {
  core.appendJsonl(abs(config.ledger.preview), { at: now.toISOString(), campaign, items: preview });
}

console.log(`=== dispatch · ${campaign} · ${dryRun ? "dry-run（不发送）" : "SEND"} ===`);
console.log(`输入 ${records.length} 条 → ${people.length} 人，本次处理 ${processed} 人`);
for (const [channel, c] of Object.entries(tally)) {
  const reasons = Object.entries(c.reasons || {}).map(([k, v]) => `${k}:${v}`).join(" ");
  console.log(`  ${channel.padEnd(10)} ok=${c.ok} fail=${c.fail} skip=${c.skip}${reasons ? "  (" + reasons + ")" : ""}`);
}
if (dryRun) {
  console.log(`预览写入：${abs(config.ledger.preview)}`);
  if (show) {
    for (const item of preview.slice(0, 5)) {
      console.log(`\n--- ${item.channel} → ${item.toMasked || "(群)"} ---`);
      if (item.subject) console.log("Subject: " + item.subject);
      console.log(item.text);
    }
  }
}

#!/usr/bin/env node
/**
 * mail_digest.mjs — 往来邮件监控摘要（每日一封）
 *
 * 读 mail_watch 落库的 data/mail-inbox.jsonl + mail_classify 的 data/mail-classified.jsonl，
 * 汇总成一段人读文本：待回信、陌生人来信、退信、垃圾、未读余量。
 * 默认只打印，不推送；--send 才发到飞书内部群（走 channels/group.mjs）。
 *
 * 用法：
 *   node tools/mail_digest.mjs                 # 打印摘要到终端 + 写报告文件
 *   node tools/mail_digest.mjs --send          # 同时推到飞书群
 *   node tools/mail_digest.mjs --days 3        # 统计最近 3 天（默认 1）
 *   node tools/mail_digest.mjs --out data/x.txt
 *
 * 产物：data/mail-digest.last.txt / data/mail-digest.last.json
 *      发送留痕：data/mail-digest.log.jsonl
 */
import fs from "node:fs";
import path from "node:path";
import { resolveFromRoot, loadEnv } from "./lib/env.mjs";

loadEnv();

const arg = (name, dflt = "") => {
  const i = process.argv.findIndex((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (i === -1) return dflt;
  const hit = process.argv[i];
  const eq = hit.indexOf("=");
  if (eq !== -1) return hit.slice(eq + 1);
  const next = process.argv[i + 1];
  if (next && !next.startsWith("--")) return next;
  return true;
};
const has = (name) => process.argv.includes(`--${name}`);

const P = {
  secrets: resolveFromRoot("secrets.local.json"),
  inbox: resolveFromRoot("data/mail-inbox.jsonl"),
  classified: resolveFromRoot("data/mail-classified.jsonl"),
  report: resolveFromRoot(String(arg("out", "data/mail-digest.last.txt"))),
  last: resolveFromRoot("data/mail-digest.last.json"),
  log: resolveFromRoot("data/mail-digest.log.jsonl"),
};

const DAYS = Number(arg("days", 1)) || 1;
const SEND = has("send");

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
const mask = (a) => {
  const s = String(a || "");
  const at = s.indexOf("@");
  if (at < 1) return s ? s.slice(0, 1) + "***" : "(空)";
  return s.slice(0, 2) + "***" + s.slice(at);
};
const fmtDate = (iso) => String(iso || "").replace("T", " ").slice(5, 16);

async function main() {
  const classified = readJsonl(P.classified);
  const inbox = readJsonl(P.inbox);
  const since = Date.now() - DAYS * 86400000;

  const inWindow = (m) => {
    const t = Date.parse(m.date || "");
    return Number.isFinite(t) ? t >= since : false;
  };

  const fresh = classified.filter(inWindow);
  const byCat = (cat) => fresh.filter((m) => m.category === cat);

  const replies = byCat("reply");
  const known = replies.filter((m) => m.isKnown);
  const strangers = replies.filter((m) => !m.isKnown);
  const bounces = byCat("bounce");
  const spam = byCat("spam");
  const unsubs = byCat("unsubscribe");
  const notes = byCat("notification");
  const letters = byCat("newsletter");
  const self = byCat("self");
  const other = byCat("other");

  const unseenLeft = inbox.filter((m) => {
    if (m.direction === "outgoing") return false;
    const t = Date.parse(m.date || "");
    return (m.unseen === true || (Array.isArray(m.flags) && !m.flags.includes("\\Seen"))) && (!Number.isFinite(t) || t >= since);
  }).length;

  const incoming = fresh.filter((m) => m.direction !== "outgoing");

  const lines = [];
  lines.push(`【往来邮件】${DAYS === 1 ? "今日" : `近 ${DAYS} 天`} · 共 ${fresh.length} 封（来信 ${incoming.length} / 我方发出 ${fresh.length - incoming.length}）`);
  lines.push(
    `待回信 ${replies.length}（熟人 ${known.length} / 陌生人 ${strangers.length}）· 系统通知 ${notes.length} · 订阅 ${letters.length} · 退信 ${bounces.length} · 垃圾 ${spam.length} · 退订请求 ${unsubs.length} · 其他 ${other.length}`
  );
  if (unseenLeft) lines.push(`窗口内未读来信 ${unseenLeft} 封`);
  if (!incoming.length) lines.push("（这段时间没有新的来信，以上统计含我们自己发出的邮件）");

  // 「其他」是分类器不敢下结论的那一堆，往往就是真正需要人看的新邮件
  const otherIn = other.filter((m) => m.direction !== "outgoing").slice(0, 5);
  if (otherIn.length) {
    lines.push("");
    lines.push("--- 其他来信（未归类，请扫一眼） ---");
    for (const m of otherIn) {
      lines.push(`· ${fmtDate(m.date)} ${mask(m.fromAddr)}「${String(m.subject || "").slice(0, 40)}」`);
    }
    if (other.length > otherIn.length) lines.push(`… 另有 ${other.length - otherIn.length} 封`);
  }

  if (replies.length) {
    lines.push("");
    lines.push("--- 需要你看一眼的回信 ---");
    for (const m of replies.slice(0, 10)) {
      const who = m.isKnown ? `${m.personName || "?"}（${m.grade || "-"}）` : "陌生人";
      lines.push(`· ${fmtDate(m.date)} ${who} ${mask(m.fromAddr)}「${String(m.subject || "").slice(0, 40)}」`);
    }
    if (replies.length > 10) lines.push(`… 另有 ${replies.length - 10} 封`);
  }

  const alerts = [...bounces, ...unsubs].slice(0, 6);
  if (alerts.length) {
    lines.push("");
    lines.push("--- 需要处理 ---");
    for (const m of alerts) lines.push(`· ${m.category} ${mask(m.fromAddr)}「${String(m.subject || "").slice(0, 40)}」`);
  }

  if (!fresh.length) lines.push("（这个时间段没有新邮件）");

  const text = lines.join("\n");
  fs.mkdirSync(path.dirname(P.report), { recursive: true });
  fs.writeFileSync(P.report, text, "utf8");

  const stats = {
    at: new Date().toISOString(),
    days: DAYS,
    total: fresh.length,
    replies: replies.length,
    repliesKnown: known.length,
    repliesStranger: strangers.length,
    bounces: bounces.length,
    spam: spam.length,
    unsubscribes: unsubs.length,
    notifications: notes.length,
    newsletters: letters.length,
    self: self.length,
    other: other.length,
    unseenLeft,
  };
  writeJson(P.last, stats);

  let sent = null;
  if (SEND && fresh.length) {
    const secrets = readJson(P.secrets, {});
    const config = readJson(resolveFromRoot("tools/dispatch.config.json"), {});
    const channel = (await import("./channels/group.mjs")).default;
    const res = await channel.send({ text:lines.slice(0,2).join('\n') }, { config, secrets, dryRun: false });
    sent = res;
    if (!res.ok) process.exitCode = 1;
    fs.appendFileSync(
      P.log,
      JSON.stringify({ at: new Date().toISOString(), ok: !!res.ok, error: res.error || "", chars: text.length }) + "\n",
      "utf8"
    );
  }

  console.log(text);
  if (SEND) console.log(`\n推送飞书：${sent && sent.ok ? "成功" : "失败 " + (sent && sent.error ? sent.error : "")}`);
}

main().catch((e) => {
  console.error("mail_digest 失败：", e && e.message ? e.message : e);
  process.exit(1);
});

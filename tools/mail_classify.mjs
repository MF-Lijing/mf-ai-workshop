#!/usr/bin/env node
/**
 * mail_classify.mjs —— 给 data/mail-inbox.jsonl 里的每封信打分类标签，并挂到「群友信息库」上。
 *
 * 这一步只读本地落盘数据，不连 IMAP、不发信。目的是回答三个问题：
 *   1. 这封信是谁发的？是我们认识的人（S/A 级群友）还是陌生人？
 *   2. 这封信要不要回？（reply / 退订 / 退信 / 广告 / 系统通知）
 *   3. 后续 mail_reply 该处理哪几封？
 *
 * 用法：
 *   node tools/mail_classify.mjs                # 分类并写 data/mail-classified.jsonl
 *   node tools/mail_classify.mjs --show         # 只打印汇总
 *   node tools/mail_classify.mjs --only reply   # 只看某一类
 *   node tools/mail_classify.mjs --in data/mail-inbox.jsonl --out data/mail-classified.jsonl
 */
import fs from 'node:fs';
import path from 'node:path';
import { resolveFromRoot } from './lib/env.mjs';
import { loadRoster, readJsonl, writeJsonl, normalizeEmail } from './lib/roster.mjs';

const args = process.argv.slice(2);
const has = (flag) => args.includes(flag);
const arg = (flag, dflt = '') => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};

const inPath = resolveFromRoot(arg('--in', 'data/mail-inbox.jsonl'));
const outPath = resolveFromRoot(arg('--out', 'data/mail-classified.jsonl'));
const only = arg('--only', '');
const show = has('--show');

/** 常见噪音：命中即归类，顺序即优先级。 */
const RULES = [
  {
    category: 'bounce',
    test: (m) =>
      /^(mailer-daemon|postmaster)@/i.test(m.fromAddr) ||
      /退信|投递失败|发送失败|undeliver|delivery (failed|status)|mail delivery subsystem|returned mail/i.test(
        `${m.subject} ${m.text.slice(0, 800)}`
      ),
  },
  {
    category: 'unsubscribe',
    // 只看主题 + 「短正文」：营销邮件页脚几乎都有「退订」字样，扫正文会把通知类误判。
    // 真正的退订来信，要么主题就是「退订/unsubscribe」（我们 mailto 链接自带 subject=unsubscribe），
    // 要么正文很短、只有一句「退订」。
    test: (m) => {
      if (/退订|取消订阅|unsubscribe|opt[- ]?out|remove me/i.test(m.subject || '')) return true;
      const body = (m.text || '').replace(/\s+/g, '');
      return body.length > 0 && body.length <= 120 && /^(退订|取消订阅|unsubscribe|退订。|退订！)$/i.test(body);
    },
  },
  {
    category: 'spam',
    test: (m) =>
      /发票|代开|贷款|中奖|博彩|棋牌|刷单|返利|加微信.*(兼职|课程)|低息|pos机/i.test(
        `${m.subject} ${m.text.slice(0, 800)}`
      ),
  },
  {
    category: 'newsletter',
    test: (m) =>
      /newsletter|weekly digest|周报|订阅|digest@|no-?reply@(substack|medium)/i.test(
        `${m.fromAddr} ${m.subject}`
      ) || /noreply@(github|vercel|cloudflare)\./i.test(m.fromAddr),
  },
  {
    category: 'notification',
    test: (m) =>
      /no-?reply|do-?not-?reply|notification|notice|service@|support@|account@/i.test(m.fromAddr) ||
      /验证码|登录提醒|安全提醒|账单|receipt|invoice|授权|verif/i.test(`${m.subject}`),
  },
];

function classify(mail, selfAddr, knownEmails) {
  const dir = mail.direction || (mail.fromAddr === selfAddr ? 'outgoing' : 'incoming');
  const isKnown = knownEmails.has(normalizeEmail(mail.fromAddr));

  // 1. 我们自己发的
  if (mail.fromAddr === selfAddr) {
    return { category: 'self', reason: '发件人是我们自己', needsReply: false };
  }
  // 2. 是回信：有 In-Reply-To 或主题带 Re:
  const first = String(mail.text || '').trim().split(/\r?\n/)[0];
  if (/^(?:请)?(?:退订|取消订阅|unsubscribe|remove me|opt out)[。！!\s]*$/i.test(first) || RULES.find(r=>r.category==='unsubscribe').test(mail)) {
    return {category:'unsubscribe', reason:'退订请求', needsReply:false};
  }
  if (mail.automated || /自动回复|automatic reply|out of office/i.test(mail.subject || '')) return {category:'notification',reason:'自动邮件',needsReply:false};
  const isReply =
    Boolean(mail.inReplyTo) || /^\s*(re|回复|答复)\s*[:：]/i.test(mail.subject || '');
  if (isReply && dir === 'incoming') {
    // 回信优先于所有噪音规则（哪怕正文里带「退订」字样，也是人在回话）
    const reason = mail.inReplyTo ? 'In-Reply-To 指向我们的信' : '主题为 Re: 形式';
    return { category: 'reply', reason, needsReply: true };
  }
  // 3. 噪音
  for (const r of RULES) {
    try {
      if (r.test(mail)) return { category: r.category, reason: `命中规则 ${r.category}`, needsReply: false };
    } catch {
      /* 规则不应抛，抛了跳过 */
    }
  }
  // 4. 认识的人直接来信（没有 Re: 前缀，可能是新话题）
  if (isKnown && dir === 'incoming') {
    return { category: 'reply', reason: '来信人是群友信息库里的人', needsReply: true };
  }
  return { category: 'other', reason: '未命中任何规则', needsReply: false };
}

function main() {
  if (!fs.existsSync(inPath)) {
    console.error(`找不到 ${inPath}，先跑 node tools/mail_watch.mjs`);
    process.exit(1);
  }
  const mails = readJsonl(inPath);
  const secrets = JSON.parse(fs.readFileSync(resolveFromRoot('secrets.local.json'), 'utf8'));
  const selfAddr = normalizeEmail(secrets.mail?.user || '');

  const roster = loadRoster();
  const byEmail = new Map();
  for (const r of roster) {
    for (const e of [r.email, ...(r.emails || [])].filter(Boolean)) {
      const k = normalizeEmail(e);
      if (k && !byEmail.has(k)) byEmail.set(k, r);
    }
  }
  const knownEmails = new Set(byEmail.keys());

  const rows = [];
  const tally = {};
  for (const m of mails) {
    const c = classify(m, selfAddr, knownEmails);
    const person = byEmail.get(normalizeEmail(m.fromAddr)) || null;
    tally[c.category] = (tally[c.category] || 0) + 1;
    rows.push({
      mailbox: m.mailbox,
      uidValidity: m.uidValidity,
      references: m.references || [],
      uid: m.uid,
      key: `${m.mailbox}|${m.uid}`,
      messageId: m.messageId || '',
      inReplyTo: m.inReplyTo || '',
      date: m.date || '',
      direction: m.direction || (m.fromAddr === selfAddr ? 'outgoing' : 'incoming'),
      fromAddr: m.fromAddr,
      fromName: (m.from && m.from[0] && m.from[0].name) || '',
      subject: (m.subject || '').slice(0, 200),
      category: c.category,
      reason: c.reason,
      needsReply: m.mailbox==='INBOX' && Boolean(c.needsReply),
      personUid: person ? person.uid : '',
      personName: person ? person.name || '' : '',
      grade: person ? person.grade || '' : '',
      isKnown: Boolean(person),
    });
  }

  if (!show) writeJsonl(outPath, rows);
  if (!show && process.argv.includes('--apply-unsubscribes')) {
    const file = resolveFromRoot('data/suppression.json');
    const sup = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file,'utf8')) : {phones:[],uids:[],emails:[]};
    const emails = new Set(sup.emails || []);
    for (const r of rows) if (r.category==='unsubscribe' && r.mailbox==='INBOX' && r.direction==='incoming' && r.fromAddr) emails.add(normalizeEmail(r.fromAddr));
    if (emails.size > (sup.emails || []).length) {
      fs.writeFileSync(file+'.tmp', JSON.stringify({...sup,emails:[...emails]},null,2));
      fs.renameSync(file+'.tmp',file);
    }
  }

  const replyMails = rows.filter((r) => r.needsReply && !r.personUid);
  const knownReplies = rows.filter((r) => r.needsReply && r.personUid);
  const summary = {
    at: new Date().toISOString(),
    source: inPath,
    total: rows.length,
    tally,
    needsReply: rows.filter((r) => r.needsReply).length,
    knownReplies: knownReplies.length,
    strangerReplies: replyMails.length,
  };
  if (!show) fs.writeFileSync(resolveFromRoot('data/mail-classify.last.json'), JSON.stringify(summary, null, 2), 'utf8');

  const lines = [];
  lines.push(`=== mail_classify（${show ? '仅汇总' : '已写盘'}）===`);
  lines.push(`源：${inPath}`);
  lines.push(`共 ${rows.length} 封，分类：${Object.entries(tally).map(([k, v]) => `${k}=${v}`).join('  ')}`);
  lines.push(`需要回信：${summary.needsReply} 封（认识的人 ${knownReplies.length} / 陌生人 ${replyMails.length}）`);
  const list = only ? rows.filter((r) => r.category === only) : rows.filter((r) => r.needsReply || ['bounce', 'unsubscribe'].includes(r.category));
  if (list.length) {
    lines.push('');
    lines.push(only ? `--- ${only}（${list.length}）---` : `--- 需要关注（${list.length}）---`);
    for (const r of list.slice(0, 60)) {
      const who = r.personName ? `${r.personName}(${r.grade || '-'})` : r.fromAddr;
      lines.push(`• [${r.category}] ${r.date.slice(0, 16)} ${who} | ${r.subject.slice(0, 60)} | ${r.reason}`);
    }
  }
  fs.writeFileSync(resolveFromRoot('data/mail-classify.last.txt'), lines.join('\n'), 'utf8');
  console.log(lines.join('\n'));
  console.log(`\n分类结果：${outPath}`);
}

main();

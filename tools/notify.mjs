/* 校准力·铭方AI 推送：飞书文本 + QQ 邮箱附件
 * 用法：node tools/notify.mjs --md data/意向小结.md
 * 凭证读 secrets.local.json；只发摘要文字与小结附件，不额外打探明文 PII。
 * 最后一行输出 RESULT {"feishu":true/false,"mail":true/false} 供 pull_report.mjs 判断是否记为已推送。
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, "..");
const DATA = path.join(ROOT, "data");
const LOG = path.join(DATA, "notify-run.log");

const ok = (m) => console.log("OK  " + m);
const fail = (m) => console.error("FAIL  " + m);
const log = (m) => {
  try { fs.appendFileSync(LOG, `${new Date().toISOString()} ${m}\n`); } catch { /* 日志失败不阻断发送 */ }
};

function argValue(name, fallback = "") {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function buildText(markdown) {
  const lines = markdown.split(/\r?\n/);
  const title = (lines.find((l) => l.startsWith("# ")) || "# 校准力·铭方AI 意向小结").slice(2).trim();
  const summary = lines.find((l) => l.includes("本次评分")) || "";
  const tiers = lines.find((l) => l.includes("分档")) || "";
  const top = [];
  for (const line of lines) {
    const m = line.match(/^\|\s*([SABC])\s*\|\s*(\d+)\s*\|\s*([^|]+?)\s*\|/);
    if (m) top.push(`${m[1]} ${m[3].trim()}（${m[2]}）`);
    if (top.length >= 3) break;
  }
  return [
    `【校准力·铭方AI】${title}`,
    summary.replace(/^-\s*/, "").replace(/\*\*/g, ""),
    tiers.replace(/^-\s*/, "").replace(/\*\*/g, ""),
    top.length ? `优先跟进：${top.join("、")}` : "",
    "完整明细见邮件附件。",
  ].filter(Boolean).join("\n");
}

/* ---------- 飞书 ---------- */
async function feishuSend(cfg, text) {
  const tokenRes = await fetch("https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ app_id: cfg.app_id, app_secret: cfg.app_secret }),
  }).then((r) => r.json());
  if (tokenRes.code !== 0) throw new Error("feishu token: " + tokenRes.msg);
  const receiveId = cfg.chat_id || cfg.open_id;
  const idType = cfg.chat_id ? "chat_id" : "open_id";
  const msg = await fetch("https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=" + idType, {
    method: "POST",
    headers: { "content-type": "application/json", Authorization: "Bearer " + tokenRes.tenant_access_token },
    body: JSON.stringify({ receive_id: receiveId, msg_type: "text", content: JSON.stringify({ text }) }),
  }).then((r) => r.json());
  if (msg.code !== 0) throw new Error("feishu msg: " + msg.msg);
}

/* ---------- 邮件 ---------- */
async function mailSend(cfg, subject, body, mdPath) {
  const nodemailer = require("nodemailer");
  const transporter = nodemailer.createTransport({
    host: cfg.host, port: cfg.port, secure: true,
    auth: { user: cfg.user, pass: cfg.pass },
  });
  const attachments = fs.existsSync(mdPath)
    ? [{ filename: path.basename(mdPath), path: mdPath }]
    : [];
  await transporter.sendMail({
    from: cfg.user,
    to: cfg.to.join(","),
    subject,
    text: body + `\n\n附件：${path.basename(mdPath)}`,
    attachments,
  });
}

/* ---------- main ---------- */
const mdPath = path.resolve(argValue("--md", path.join(DATA, "意向小结.md")));
if (!fs.existsSync(mdPath)) {
  fail(`${mdPath} 不存在，先跑 tools/pull_report.mjs`);
  console.log('RESULT {"feishu":false,"mail":false}');
  process.exit(0);
}
const md = fs.readFileSync(mdPath, "utf8");
const text = buildText(md);
const stamp = path.basename(mdPath, ".md").replace(/^意向小结$/, new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10));
const subject = `【校准力·铭方AI】意向小结 ${stamp}`;

const secrets = JSON.parse(fs.readFileSync(path.join(ROOT, "secrets.local.json"), "utf8"));
const result = { feishu: false, mail: false };

try {
  await feishuSend(secrets.feishu, text);
  result.feishu = true;
  ok("feishu"); log(`OK feishu ${stamp}`);
} catch (e) {
  fail("feishu " + e.message); log(`FAIL feishu ${stamp} ${String(e.message).slice(0, 160)}`);
}

try {
  await mailSend(secrets.mail, subject, text, mdPath);
  result.mail = true;
  ok("mail"); log(`OK mail ${stamp}`);
} catch (e) {
  fail("mail " + e.message); log(`FAIL mail ${stamp} ${String(e.message).slice(0, 160)}`);
}

console.log("RESULT " + JSON.stringify(result));

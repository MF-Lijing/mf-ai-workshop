#!/usr/bin/env node
/* 校准力·铭方AI 一键拉取统计（本机）
 * 1) npx wrangler d1 拉云端 submissions（只有密文）
 * 2) keys/private.pem 解密（RSA-OAEP-256 包裹 AES-256-GCM）
 * 3) 写 data/意向记录.jsonl（明文，仅本机）
 * 4) 调 tools/score_intake.py 按 v1.0 规则评分 → 意向小结.md/.html + 意向明细.csv/.jsonl
 * 5) 生成 data/意向明细.xlsx
 * 6) 只有出现「新提交」时才推飞书/邮件；推送成功才把记录 ID 写进 data/notified_ids.json
 * 7) 追加一行 data/pull-run.log
 *
 * 没有新提交时仍然重新生成报告，但不推送。手动入口：校准力·铭方AI一键拉取统计.bat
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execSync, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ExcelJS = require("exceljs");

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA = path.join(ROOT, "data");
const LOG = path.join(DATA, "pull-run.log");
const KEY_PATH = path.join(ROOT, "keys", "private.pem");
const RAW_JSONL = path.join(DATA, "意向记录.jsonl");
const STATE_PATH = path.join(DATA, "notified_ids.json");
const TZ_OFFSET_MS = 8 * 60 * 60 * 1000;
/* 本地联调用：--local 读本地 D1，--no-push 只生成报告不推送、不记已推送状态 */
const ARGS = process.argv.slice(2);
const USE_LOCAL = ARGS.includes("--local");
const NO_PUSH = ARGS.includes("--no-push");

function safeLog(line) {
  try {
    fs.appendFileSync(LOG, line + "\n");
  } catch (e) {
    if (e.code === "EBUSY" || e.code === "EPERM") {
      try { fs.appendFileSync(path.join(DATA, "pull-run-busy.log"), line + "\n"); } catch { /* 放弃这行日志 */ }
    } else {
      throw e;
    }
  }
}

function localDateTime(iso) {
  return new Date(new Date(iso).getTime() + TZ_OFFSET_MS).toISOString().replace("T", " ").slice(0, 16);
}

/* ---------- 1) 拉数据 ---------- */
function pullRemote() {
  const sql = "SELECT id, created_at, src, ua, dup_key, tap_key, envelope FROM submissions";
  const cmd = `npx wrangler d1 execute mf-ai-workshop ${USE_LOCAL ? "--local" : "--remote"} --json --command ` + JSON.stringify(sql);
  const opts = { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, windowsHide: true };
  let out;
  try {
    out = execSync(cmd, opts);
  } catch (first) {
    execSync("ping -n 6 127.0.0.1 >nul", { windowsHide: true });
    try {
      out = execSync(cmd, opts);
    } catch (second) {
      const msg = (second.stderr || second.message || String(second)).slice(0, 400);
      throw new Error("拉取云端 D1 失败（重试后仍失败）：" + msg);
    }
  }
  const parsed = JSON.parse(out);
  const chunks = Array.isArray(parsed) ? parsed : [parsed];
  const rows = [];
  for (const chunk of chunks) for (const r of chunk.results || []) rows.push(r);
  return rows;
}

/* ---------- 2) 解密 ---------- */
let _key = null;
function privateKey() {
  if (!_key) _key = crypto.createPrivateKey(fs.readFileSync(KEY_PATH));
  return _key;
}
function decryptEnvelope(env) {
  const aesKey = crypto.privateDecrypt(
    { key: privateKey(), padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
    Buffer.from(env.key, "base64")
  );
  const iv = Buffer.from(env.iv, "base64");
  const raw = Buffer.from(env.data, "base64");
  const tag = raw.subarray(raw.length - 16);
  const ct = raw.subarray(0, raw.length - 16);
  const d = crypto.createDecipheriv("aes-256-gcm", aesKey, iv);
  d.setAuthTag(tag);
  const plain = Buffer.concat([d.update(ct), d.final()]).toString("utf8");
  return JSON.parse(plain);
}

/* ---------- 3) 推送状态 ---------- */
function readState() {
  try {
    const arr = JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}
function saveState(ids) {
  fs.writeFileSync(STATE_PATH, JSON.stringify([...new Set(ids)], null, 2), "utf8");
}

function readJsonl(file) {
  return fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
}

/* ---------- 4) Excel ---------- */
const FONT = { name: "微软雅黑", size: 10 };
const BORDER = {
  top: { style: "thin", color: { argb: "FFD9D9D9" } },
  left: { style: "thin", color: { argb: "FFD9D9D9" } },
  bottom: { style: "thin", color: { argb: "FFD9D9D9" } },
  right: { style: "thin", color: { argb: "FFD9D9D9" } },
};
const HEADER_FILL = { type: "pattern", pattern: "solid", fgColor: { argb: "FF000066" } };
const GRADE_FILL = { S: "FFFDE2E1", A: "FFFFF2CC", B: "FFE8F1FB", C: "FFFFFFFF" };

function styleHeader(row) {
  row.height = 32;
  row.eachCell((c) => {
    c.font = { ...FONT, bold: true, color: { argb: "FFFFFFFF" } };
    c.fill = HEADER_FILL;
    c.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
    c.border = BORDER;
  });
}
function styleBody(row) {
  row.height = 28;
  row.eachCell((c) => {
    c.font = { ...FONT };
    c.border = BORDER;
    c.alignment = { vertical: "middle", wrapText: true };
  });
}

async function writeWorkbook(scored, meta, file) {
  const wb = new ExcelJS.Workbook();
  const counts = { S: 0, A: 0, B: 0, C: 0 };
  for (const r of scored) counts[r.grade] = (counts[r.grade] || 0) + 1;

  const s1 = wb.addWorksheet("汇总");
  s1.columns = [{ width: 24 }, { width: 12 }];
  const title = s1.addRow([`校准力·铭方AI · 共创邀请汇总（${meta.stamp}）`]);
  s1.mergeCells("A1:B1");
  title.getCell(1).font = { name: "微软雅黑", size: 13, bold: true, color: { argb: "FF000066" } };
  s1.addRow([]);
  const kpis = [
    ["本次评分(条)", scored.length],
    ["本次新增(条)", meta.newCount],
    ["S 级", counts.S],
    ["A 级", counts.A],
    ["B 级", counts.B],
    ["C 级", counts.C],
    ["解密失败(条)", meta.failed.length],
  ];
  for (const [k, v] of kpis) {
    const row = s1.addRow([k, v]);
    row.eachCell((c, col) => {
      c.font = { ...FONT, bold: col === 2 };
      c.border = BORDER;
      c.alignment = { vertical: "middle", horizontal: col === 1 ? "left" : "center" };
    });
  }

  const s2 = wb.addWorksheet("明细", { views: [{ state: "frozen", ySplit: 1 }] });
  const headers = ["等级", "总分", "姓名", "手机号", "邮箱", "GitHub", "当前状态",
    "最近用AI解决的实际问题", "最想带走的可运行东西", "共创意向", "具体说明", "评分依据", "渠道", "提交时间"];
  s2.columns = headers.map((h, i) => ({ header: h, width: [8, 8, 10, 14, 24, 14, 20, 36, 36, 24, 24, 50, 8, 18][i] }));
  styleHeader(s2.getRow(1));
  const ranked = [...scored].sort((a, b) => b.total - a.total);
  for (const r of ranked) {
    const row = s2.addRow([r.grade, r.total, r.name, r.phone, r.email, r.github, r.status,
      r.problemSolved, r.wantToBuild, (r.contribution || []).join("、"), r.contributionDetail,
      r.evidence.join(" | "), r.src, r.at]);
    styleBody(row);
    row.getCell(1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: GRADE_FILL[r.grade] || "FFFFFFFF" } };
    row.getCell(1).font = { ...FONT, bold: true };
    row.getCell(4).numFmt = "@";
  }
  if (!ranked.length) s2.addRow(["（暂无数据）"]);
  s2.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: headers.length } };

  await wb.xlsx.writeFile(file);
}

async function writeOrBump(fileName, writer) {
  const p = path.join(DATA, fileName);
  try {
    await writer(p);
    return p;
  } catch (e) {
    if (e.code !== "EBUSY" && e.code !== "EPERM") throw e;
    const alt = fileName.replace(/\.xlsx$/i, `（自动另存${new Date(Date.now() + TZ_OFFSET_MS).toTimeString().slice(0, 5).replace(":", "")}）.xlsx`);
    const p2 = path.join(DATA, alt);
    await writer(p2);
    safeLog(`${new Date().toISOString()} WARN busy: ${fileName} 被占用，已另存 ${alt}`);
    return p2;
  }
}

/* ---------- main ---------- */
async function main() {
  fs.mkdirSync(DATA, { recursive: true });
  if (!fs.existsSync(KEY_PATH)) {
    console.error("缺少解密私钥 keys/private.pem，无法拉取。");
    return 1;
  }

  let rows;
  try {
    rows = pullRemote();
  } catch (e) {
    safeLog(`${new Date().toISOString()} ERROR pull: ${String(e.message || e).slice(0, 200)}`);
    console.error("拉取云端 D1 失败：", e.message);
    return 1;
  }

  const records = [];
  const failed = [];
  for (const r of rows) {
    try {
      const env = JSON.parse(r.envelope);
      const rec = decryptEnvelope(env);
      records.push({ id: r.id, at: localDateTime(r.created_at), src: r.src || "qr", rec });
    } catch (e) {
      failed.push({ id: r.id, reason: String(e.message || e).slice(0, 100) });
    }
  }
  records.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  fs.writeFileSync(RAW_JSONL, records.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");

  const state = readState();
  const notified = new Set(state);
  const newRecords = records.filter((r) => !notified.has(r.id));
  const newCount = newRecords.length;

  execFileSync("python", [
    "-X", "utf8", path.join(ROOT, "tools", "score_intake.py"),
    "--in", RAW_JSONL, "--out", DATA, "--new-count", String(newCount),
  ], { cwd: ROOT, stdio: "inherit" });

  const scored = readJsonl(path.join(DATA, "意向明细.jsonl"));
  const stamp = new Date(Date.now() + TZ_OFFSET_MS).toISOString().replace("T", " ").slice(0, 16);
  const xlsx = await writeOrBump("意向明细.xlsx", (p) => writeWorkbook(scored, { stamp, newCount, failed }, p));

  execFileSync(process.execPath, [path.join(ROOT, 'tools', 'roster_sync.mjs')], {cwd:ROOT, stdio:'inherit'});
  let push = { attempted: false, ok: false, result: null };
  if (newCount > 0 && !NO_PUSH) {
    push.attempted = true;
    try {
      const out = execFileSync(process.execPath, [
        path.join(ROOT, "tools", "notify.mjs"), "--md", path.join(DATA, "意向小结.md"),
      ], { cwd: ROOT, encoding: "utf8" });
      const m = out.match(/RESULT (\{.*\})/);
      push.result = m ? JSON.parse(m[1]) : { feishu: false, mail: false };
      if (push.result.feishu || push.result.mail) {
        saveState([...state, ...newRecords.map((r) => r.id)]);
        push.ok = true;
      }
    } catch (e) {
      push.result = { feishu: false, mail: false, error: String(e.message || e).slice(0, 200) };
    }
  } else if (NO_PUSH) {
    console.log("--no-push：跳过飞书/邮件推送。");
  } else {
    console.log("没有新提交，跳过飞书/邮件推送。");
  }

  const counts = { S: 0, A: 0, B: 0, C: 0 };
  for (const r of scored) counts[r.grade] = (counts[r.grade] || 0) + 1;
  safeLog(`${new Date().toISOString()} OK rows=${rows.length} new=${newCount} S=${counts.S} A=${counts.A} B=${counts.B} C=${counts.C} push=${push.attempted ? (push.ok ? "ok" : "fail") : "skip"}`);
  console.log(`✅ 拉取完成：云端 ${rows.length} 条，解密 ${records.length} 条，新增 ${newCount} 条；S=${counts.S} A=${counts.A} B=${counts.B} C=${counts.C}`);
  console.log(`   报告：data/意向小结.md / .html；明细：data/意向明细.csv / ${path.basename(xlsx)}`);
  console.log(`   推送：${NO_PUSH ? "已跳过（--no-push）" : push.attempted ? (push.ok ? "已发送飞书/邮件" : "失败（下次有新数据时会重试）") : "无新提交，未推送"}`);
  if (failed.length) console.warn(`   ⚠ 解密失败 ${failed.length} 条：${failed.map((f) => f.id).join(", ")}`);
  return 0;
}

main().then((code) => process.exit(code)).catch((e) => {
  console.error("未处理的错误：", e);
  process.exit(1);
});

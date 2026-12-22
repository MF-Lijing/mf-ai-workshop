#!/usr/bin/env node
/* 每日小结生成器（第 4 步）
 * 1) wrangler d1 拉云端 submissions（只有密文）
 * 2) keys/private.pem 解密（RSA-OAEP-256 包裹 AES-256-GCM）
 * 3) 按 00-项目决策.md §3 口径聚合
 * 4) 输出 data/{YYYYMMDD}小结.md + .html + 明细.csv + 统计.xlsx（同日重跑覆盖）
 * 5) 追加一行 data/report-run.log（自证活着）
 *
 * 小结 md/html 只含统计数字，无明文 PII；
 * 明细.csv 与 统计.xlsx 含解密后的明文个人信息，仅存本地 data/（data/ 已在 .gitignore，不进 GitHub）。
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url); // 定位项目根 node_modules 里的 exceljs
const ExcelJS = require("exceljs");

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA_DIR = path.join(ROOT, "data");

/* 日志兜底：report-run.log 若被外部进程锁住（如 cmd 重定向/Excel 类占用），
 * 改写 report-run-busy.log，保证审计链不断、也不让整次日报因此失败。 */
function safeLog(line) {
  try {
    fs.appendFileSync(path.join(DATA_DIR, "report-run.log"), line + "\n");
  } catch (e) {
    if (e.code === "EBUSY" || e.code === "EPERM") {
      try {
        fs.appendFileSync(path.join(DATA_DIR, "report-run-busy.log"), line + "\n");
      } catch {
        /* 连兜底文件都写不进（磁盘级故障）时只能放弃这行日志 */
      }
    } else {
      throw e;
    }
  }
}
const KEY_PATH = path.join(ROOT, "keys", "private.pem");
const TZ_OFFSET_MS = 8 * 60 * 60 * 1000; // Asia/Shanghai

function localDay(iso) {
  // created_at 是 UTC ISO；转成上海日界的 YYYY-MM-DD
  return new Date(new Date(iso).getTime() + TZ_OFFSET_MS).toISOString().slice(0, 10);
}
function localDateTime(iso) {
  // 上海时区的 "YYYY-MM-DD HH:mm"
  return new Date(new Date(iso).getTime() + TZ_OFFSET_MS).toISOString().replace("T", " ").slice(0, 16);
}
function sha(...parts) {
  return crypto.createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 40);
}

/* ---------- 1) 拉数据（失败自动重试 1 次，抵御瞬时网络抖动） ---------- */
function pullRemote() {
  const cmd =
    "wrangler d1 execute anko-njnu --remote --json --command " +
    JSON.stringify("SELECT id, created_at, src, ua, dup_key, tap_key, envelope FROM submissions");
  const opts = { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, windowsHide: true };
  let out;
  try {
    out = execSync(cmd, opts);
  } catch (first) {
    execSync("ping -n 6 127.0.0.1 >nul", { windowsHide: true }); // 等 ~5 秒再试
    try {
      out = execSync(cmd, opts);
    } catch (second) {
      const msg = (second.stderr || second.message || String(second)).slice(0, 400);
      throw new Error("拉取云端 D1 失败（重试后仍失败）：" + msg);
    }
  }
  const parsed = JSON.parse(out);
  const arr = Array.isArray(parsed) ? parsed : [parsed];
  const rows = [];
  for (const chunk of arr) for (const r of chunk.results || []) rows.push(r);
  return rows;
}

/* ---------- 2) 解密 ---------- */
function decryptEnvelope(env) {
  const privateKey = createKeyOnce();
  const aesKey = crypto.privateDecrypt(
    { key: privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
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
let _key = null;
function createKeyOnce() {
  if (!_key) _key = crypto.createPrivateKey(fs.readFileSync(KEY_PATH));
  return _key;
}

/* ---------- 3) 聚合 ---------- */
function aggregate(rows, today) {
  const colleges = new Map(); // 学院 -> {records, samples}
  const sources = new Map();
  let todayRecords = 0;
  let todaySamples = 0;
  let allSamples = 0;
  let decrypted = 0;
  let failed = [];
  const roster = []; // 明细表用：解密成功的原始记录（含明文 PII，只落本地 data/）

  for (const r of rows) {
    const day = localDay(r.created_at);
    if (day > today) continue; // 只累计到今天（口径：全期累计到当天）
    sources.set(r.src, (sources.get(r.src) || 0) + 1);
    if (day === today) todayRecords += 1;
    try {
      const rec = decryptEnvelope(JSON.parse(r.envelope));
      decrypted += 1;
      roster.push({
        at: localDateTime(r.created_at),
        src: r.src || "direct",
        id: r.id,
        rec,
      });
      const n = parseInt(rec.sampleCount, 10) || 0;
      allSamples += n;
      if (day === today) todaySamples += n;
      const college = String(rec.college || "（未填学院）");
      const c = colleges.get(college) || { records: 0, samples: 0 };
      c.records += 1;
      c.samples += n;
      colleges.set(college, c);
    } catch (e) {
      failed.push({ id: r.id, reason: String(e.message || e).slice(0, 80) });
    }
  }

  const stars = (n) => (n >= 50 ? "★★★" : n >= 30 ? "★★" : "★");
  const collegeRows = [...colleges.entries()]
    .sort((a, b) => b[1].samples - a[1].samples)
    .map(([name, c]) => ({ name, records: c.records, samples: c.samples, stars: stars(c.samples) }));

  return {
    today,
    todayRecords,
    todaySamples,
    allSamples,
    totalRecords: rows.length,
    decrypted,
    failed,
    collegeRows,
    sources: [...sources.entries()].sort((a, b) => b[1] - a[1]),
    roster: roster.sort((a, b) => (a.at < b.at ? -1 : 1)),
  };
}

/* ---------- 4) 渲染 ---------- */
function renderMarkdown(a) {
  const L = [];
  L.push(`# 安科慧生 · 南师大校园行 样品收集小结（${a.today}）`);
  L.push("");
  L.push(`- **今日新增登记**：${a.todayRecords} 份（样品 ${a.todaySamples} 个）`);
  L.push(`- **全校样品累计（热度口径）**：${a.allSamples} 个`);
  L.push(`- 数据库总行数 ${a.totalRecords}，成功解密 ${a.decrypted} 份` + (a.failed.length ? `，解密失败 ${a.failed.length} 份` : ""));
  if (a.failed.length) {
    L.push("");
    L.push("### 解密失败明细");
    a.failed.forEach((f) => L.push(`- ${f.id}: ${f.reason}`));
  }
  L.push("");
  L.push("### 学院热度（学院自己累计）");
  if (!a.collegeRows.length) L.push("- 今日暂无登记");
  else {
    L.push("");
    L.push("| 学院 | 登记份数 | 样品累计 | 星级 |");
    L.push("|---|---:|---:|---|");
    for (const c of a.collegeRows) L.push(`| ${c.name} | ${c.records} | ${c.samples} | ${c.stars} |`);
  }
  L.push("");
  L.push("<sub>口径：热度 = 全校样品数量全期累计到当天；学院自己累计 ≥50 = ★★★，30–49 = ★★，<30 = ★。数据全部来自云端密文解密，本报告不含任何明文个人信息。</sub>");
  return L.join("\n") + "\n";
}
function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}
function renderHtml(a) {
  const rows = a.collegeRows.length
    ? a.collegeRows.map((c, i) =>
        `<tr${i === 0 ? ' class="top"' : ""}><td>${esc(c.name)}</td><td>${c.records}</td><td>${c.samples}</td><td class="star">${c.stars}</td></tr>`
      ).join("\n")
    : `<tr><td colspan="4" class="empty">今日暂无登记</td></tr>`;
  const failed = a.failed.length
    ? `<p class="warn">⚠ 解密失败 ${a.failed.length} 份（明细见同名 .md）</p>`
    : "";
  const src = a.sources.length
    ? `<p class="src">渠道分布：${a.sources.map(([k, v]) => `${esc(k)}×${v}`).join("，")}</p>`
    : "";
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(a.today)} 小结</title><style>
body{font-family:"Microsoft YaHei",system-ui,sans-serif;margin:24px auto;max-width:640px;color:#26313A}
h1{font-size:19px;color:#0F4C81;border-bottom:2px solid #0F4C81;padding-bottom:8px}
.kpis{display:flex;gap:12px;margin:14px 0}
.kpi{flex:1;background:#EEF2F6;border:1px solid #D6DEE6;border-radius:10px;padding:12px;text-align:center}
.kpi b{display:block;font-size:26px;color:#0F4C81}
.kpi span{font-size:12px;color:#7B8794}
table{width:100%;border-collapse:collapse;font-size:14px}
th,td{border-bottom:1px solid #E3E9EF;padding:8px 6px;text-align:left}
th{background:#F5F8FB}
tr.top td{background:#FDF6E3;font-weight:700}
.star{color:#0F4C81;letter-spacing:2px}
.empty{color:#7B8794;text-align:center}
.warn{color:#B42318;font-size:13px}
.src{font-size:12px;color:#7B8794;margin-top:10px}
.foot{font-size:11px;color:#98A3AD;margin-top:18px;line-height:1.7}
</style></head><body>
<h1>安科慧生 · 南师大校园行 小结（${esc(a.today)}）</h1>
<div class="kpis">
  <div class="kpi"><b>${a.todayRecords}</b><span>今日新增登记</span></div>
  <div class="kpi"><b>${a.todaySamples}</b><span>今日样品数</span></div>
  <div class="kpi"><b>${a.allSamples}</b><span>全校样品累计</span></div>
</div>
${failed}
<table><thead><tr><th>学院</th><th>登记份数</th><th>样品累计</th><th>星级</th></tr></thead>
<tbody>${rows}</tbody></table>
${src}
<p class="foot">口径：热度 = 全校样品数量全期累计到当天；学院自己累计 ≥50 = ★★★，30–49 = ★★，&lt;30 = ★。<br>
数据来自云端密文解密，本报告不含任何明文个人信息。生成时间：${esc(new Date(Date.now() + TZ_OFFSET_MS).toISOString().replace("T", " ").slice(0, 16))}（北京时间）</p>
</body></html>`;
}

/* ---------- 4b) 明细 CSV（含明文 PII，只落本地 data/，data/ 已在 .gitignore） ---------- */
function sampleTypeText(v) {
  return Array.isArray(v) ? v.join("、") : String(v == null ? "" : v);
}
function csvCell(v) {
  const s = String(v == null ? "" : v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function writeDetailCsv(a, file) {
  const head = ["序号", "登记时间(北京)", "二级学院", "职业", "姓名", "手机号码", "邮箱", "课题组",
    "样品种类", "样品数量", "送样时间", "关注元素", "渠道", "记录ID"];
  const lines = [head.map(csvCell).join(",")];
  a.roster.forEach((r, i) => {
    const t = r.rec;
    lines.push([i + 1, r.at, t.college, t.role, t.visitorName, t.phone, t.email, t.groupName,
      sampleTypeText(t.sampleType), t.sampleCount, t.sampleDate, t.elements, r.src, r.id]
      .map(csvCell).join(","));
  });
  fs.writeFileSync(file, "\uFEFF" + lines.join("\r\n") + "\r\n", "utf8"); // BOM 让 Excel 正确识别 UTF-8
}

/* ---------- 4c) 统计 Excel（两个工作表：统计 + 明细；样式对齐表2 roster 风格） ---------- */
const XLSX_FONT = { name: "微软雅黑", size: 10 };
const XLSX_BORDER = {
  top: { style: "thin", color: { argb: "FFD9D9D9" } },
  left: { style: "thin", color: { argb: "FFD9D9D9" } },
  bottom: { style: "thin", color: { argb: "FFD9D9D9" } },
  right: { style: "thin", color: { argb: "FFD9D9D9" } },
};
const HEADER_FILL = { type: "pattern", pattern: "solid", fgColor: { argb: "FF2F5597" } };
const BRAND_BLUE = "FF0F4C81";
/* 明细表列号（1 起）：长文本列换行、短列居中 */
const WRAP_COLS = new Set([3, 7, 8, 9, 12]);
const CENTER_COLS = new Set([1, 2, 4, 5, 6, 10, 11, 13]);

function styleHeaderRow(row) {
  row.height = 32;
  row.eachCell((c) => {
    c.font = { ...XLSX_FONT, bold: true, color: { argb: "FFFFFFFF" } };
    c.fill = HEADER_FILL;
    c.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
    c.border = XLSX_BORDER;
  });
}

function styleBodyRow(row) {
  row.height = 30;
  row.eachCell((c, col) => {
    c.font = { ...XLSX_FONT };
    c.border = XLSX_BORDER;
    c.alignment = {
      vertical: "middle",
      wrapText: WRAP_COLS.has(col),
      horizontal: CENTER_COLS.has(col) ? "center" : undefined,
    };
    if (col === 6) c.numFmt = "@"; // 手机号码按文本存，避免科学计数
  });
}

async function writeWorkbook(a, file) {
  const wb = new ExcelJS.Workbook();

  /* --- 统计表 --- */
  const s1 = wb.addWorksheet("统计");
  s1.columns = [{ width: 30 }, { width: 16 }, { width: 14 }, { width: 10 }];
  const title = s1.addRow([`安科慧生 · 南师大校园行 统计（${a.today}）`]);
  s1.mergeCells("A1:D1");
  title.height = 30;
  title.getCell(1).font = { name: "微软雅黑", size: 13, bold: true, color: { argb: BRAND_BLUE } };
  title.getCell(1).alignment = { vertical: "middle" };
  s1.addRow([]);

  const kpis = [
    ["今日新增登记(份)", a.todayRecords],
    ["今日样品数(个)", a.todaySamples],
    ["全校样品累计(热度)", a.allSamples],
    ["数据库总行数", a.totalRecords],
    ["成功解密(份)", a.decrypted],
  ];
  if (a.failed.length) kpis.push(["解密失败(份)", a.failed.length]);
  for (const [label, value] of kpis) {
    const row = s1.addRow([label, value]);
    row.height = 24;
    row.eachCell((c, col) => {
      c.font = { ...XLSX_FONT, bold: col === 2 };
      c.border = XLSX_BORDER;
      c.alignment = { vertical: "middle", horizontal: col === 1 ? "left" : "center" };
    });
  }
  s1.addRow([]);

  const head1 = s1.addRow(["学院", "登记份数", "样品累计", "星级"]);
  styleHeaderRow(head1);
  a.collegeRows.forEach((c, idx) => {
    const row = s1.addRow([c.name, c.records, c.samples, c.stars]);
    styleBodyRow(row);
    if (idx === 0) {
      row.eachCell((cell) => {
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFDF6E3" } };
      });
    }
    row.getCell(4).font = { ...XLSX_FONT, bold: true, color: { argb: BRAND_BLUE } };
  });
  if (!a.collegeRows.length) s1.addRow(["今日暂无登记", "", "", ""]);
  s1.addRow([]);
  const note = s1.addRow(["口径：热度 = 全校样品数量全期累计到当天；学院自己累计 ≥50 = ★★★，30–49 = ★★，<30 = ★"]);
  note.getCell(1).font = { ...XLSX_FONT, size: 9, italic: true, color: { argb: "FF98A3AD" } };

  /* --- 明细表（13 列，不含记录ID；记录ID 只保留在 CSV 末列供机器排查） --- */
  const s2 = wb.addWorksheet("明细", { views: [{ state: "frozen", ySplit: 1 }] });
  s2.columns = [
    { header: "序号", width: 6 },
    { header: "登记时间(北京)", width: 18 },
    { header: "二级学院", width: 24 },
    { header: "职业", width: 8 },
    { header: "姓名", width: 10 },
    { header: "手机号码", width: 14 },
    { header: "邮箱", width: 26 },
    { header: "课题组", width: 20 },
    { header: "样品种类", width: 24 },
    { header: "样品数量", width: 10 },
    { header: "送样时间", width: 14 },
    { header: "关注元素", width: 24 },
    { header: "渠道", width: 14 },
  ];
  styleHeaderRow(s2.getRow(1));
  a.roster.forEach((r, i) => {
    const t = r.rec;
    const row = s2.addRow([i + 1, r.at, t.college, t.role, t.visitorName, String(t.phone || ""), t.email,
      t.groupName, sampleTypeText(t.sampleType), t.sampleCount, t.sampleDate, t.elements, r.src]);
    styleBodyRow(row);
  });
  if (!a.roster.length) s2.addRow(["（暂无数据）"]);
  s2.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: 13 } };

  await wb.xlsx.writeFile(file);
}

/* ---------- main ---------- */
const today = new Date(Date.now() + TZ_OFFSET_MS).toISOString().slice(0, 10);
const stamp = today.replace(/-/g, "");
fs.mkdirSync(DATA_DIR, { recursive: true });

let rows;
try {
  rows = pullRemote();
} catch (e) {
  safeLog(`${new Date().toISOString()} ERROR pull: ${String(e.message || e).slice(0, 200)}`);
  console.error("拉取云端 D1 失败：", e.message);
  process.exit(1);
}

const agg = aggregate(rows, today);
fs.writeFileSync(path.join(DATA_DIR, `${stamp}小结.md`), renderMarkdown(agg), "utf8");
fs.writeFileSync(path.join(DATA_DIR, `${stamp}小结.html`), renderHtml(agg), "utf8");

/* Excel 占用保护：若用户正开着 xlsx/csv，写到「自动另存HHmm」副本，保证日报链路不断 */
async function writeOrBump(fileName, writer) {
  const p = path.join(DATA_DIR, fileName);
  try {
    await writer(p);
    return p;
  } catch (e) {
    if (e.code !== "EBUSY" && e.code !== "EPERM") throw e;
    const alt = fileName.replace(/(\.(xlsx|csv))$/i,
      (m) => `（自动另存${new Date(Date.now() + TZ_OFFSET_MS).toTimeString().slice(0, 5).replace(":", "")}${m}`);
    const p2 = path.join(DATA_DIR, alt);
    await writer(p2);
    safeLog(`${new Date().toISOString()} WARN busy: ${fileName} 被占用，已另存 ${alt}`);
    console.warn(`⚠️ ${fileName} 正被打开，已另存为 ${alt}`);
    return p2;
  }
}

const csvFile = await writeOrBump(`${stamp}明细.csv`, (p) => {
  writeDetailCsv(agg, p);
  return Promise.resolve();
});
const xlsxFile = await writeOrBump(`${stamp}统计.xlsx`, (p) => writeWorkbook(agg, p));
safeLog(`${new Date().toISOString()} OK rows=${rows.length} today=${agg.todayRecords} samples=${agg.allSamples}`);
console.log(`✅ ${stamp} 已生成：小结.md/.html + ${path.basename(csvFile)} + ${path.basename(xlsxFile)}；今日 ${agg.todayRecords} 份 / 样品累计 ${agg.allSamples}；学院 ${agg.collegeRows.length} 个`);

#!/usr/bin/env node
// tools/roster_sync.mjs
// 群友信息库同步：意向明细 + wxauto 群消息导出 → data/群友信息库.auto.jsonl
//
// 三层存储：
//   data/群友信息库.auto.jsonl    本次自动抓取（每次重写，别手改）
//   data/群友信息库.manual.*      人工层（只读不写，永不被覆盖）
//       支持三种格式，任选其一或混用：.jsonl / .csv / .xlsx
//       优先级：manual.xlsx > manual.csv > manual.jsonl（后者可被前者覆盖同一字段）
//   data/群友信息库.jsonl         合并后的快照（其他工具只读这个）
//
// 每次同步会顺带导出人读格式：.csv / .xlsx / .md，方便直接在 Excel 里看。
// 注意：要改数据请改 manual 文件，不要改导出文件（下次同步会覆盖）。
//
// 用法：
//   node tools/roster_sync.mjs              # 同步并写盘
//   node tools/roster_sync.mjs --dry-run    # 只看结果不写
//   node tools/roster_sync.mjs --show       # 打印全表

import fs from "node:fs";
import path from "node:path";
import ExcelJS from "exceljs";
import {
  readJsonl,
  writeJsonl,
  buildRoster,
  loadManual,
  isReplyReady,
  PATHS,
} from "./lib/roster.mjs";

const argv = process.argv.slice(2);
const DRY = argv.includes("--dry-run");
const SHOW = argv.includes("--show");

const ROOT = process.cwd();
const INTENT = "data/意向明细.jsonl";
const WX_DIR = path.join(ROOT, "wxauto", "群消息导出", "校准力·铭方AI");
const WX_PROFILES = path.join(WX_DIR, "profiles.jsonl");
const WX_MESSAGES = path.join(WX_DIR, "messages.jsonl");

const MANUAL_CSV = "data/群友信息库.manual.csv";
const MANUAL_XLSX = "data/群友信息库.manual.xlsx";
const OUT_CSV = "data/群友信息库.csv";
const OUT_XLSX = "data/群友信息库.xlsx";
const OUT_MD = "data/群友信息库.md";

// 人工层可编辑列。key 用来定位人（可填 key / uid / 手机号 / 邮箱任一）。
const MANUAL_COLUMNS = [
  "key",
  "name",
  "phone",
  "email",
  "github",
  "status",
  "grade",
  "total",
  "action",
  "note",
];

function loadJsonlSafe(file) {
  if (!fs.existsSync(file)) return { rows: [], missing: true };
  const rows = [];
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    try {
      rows.push(JSON.parse(s));
    } catch {
      /* 单行损坏跳过 */
    }
  }
  return { rows, missing: false };
}

/** 极简 CSV 解析：支持双引号包裹、"" 转义、字段内换行。 */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      quoted = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(cell);
      if (row.some((c) => c.trim() !== "")) rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  if (cell !== "" || row.length) {
    row.push(cell);
    if (row.some((c) => c.trim() !== "")) rows.push(row);
  }
  return rows;
}

function csvToObjects(rows) {
  if (!rows.length) return [];
  const header = rows[0].map((h) => String(h || "").trim().toLowerCase());
  const out = [];
  for (const r of rows.slice(1)) {
    const obj = {};
    header.forEach((h, i) => {
      const v = r[i] == null ? "" : String(r[i]).trim();
      if (v !== "") obj[h] = v;
    });
    if (obj.key || obj.uid || obj.email || obj.phone) out.push(obj);
  }
  return out;
}

function ensureManualCsvTemplate() {
  if (fs.existsSync(MANUAL_CSV)) return false;
  fs.mkdirSync(path.dirname(MANUAL_CSV), { recursive: true });
  const head =
    "# 人工层：改这个文件，下次 roster_sync 自动并进去。key 列填 key/uid/手机号/邮箱任一定位人；空行会被忽略。\n" +
    MANUAL_COLUMNS.join(",") +
    "\n";
  fs.writeFileSync(MANUAL_CSV, head, "utf8");
  return true;
}

async function loadManualAll() {
  const rows = [];
  // 1) jsonl（原有格式）
  for (const r of loadManual()) rows.push(r);
  // 2) csv
  if (fs.existsSync(MANUAL_CSV)) {
    const text = fs
      .readFileSync(MANUAL_CSV, "utf8")
      .split(/\r?\n/)
      .filter((l) => !l.trim().startsWith("#"))
      .join("\n");
    for (const r of csvToObjects(parseCsv(text))) rows.push(r);
  }
  // 3) xlsx（优先级最高，放在最后 → 同字段覆盖前面的）
  if (fs.existsSync(MANUAL_XLSX)) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(path.resolve(MANUAL_XLSX));
    const ws = wb.worksheets[0];
    if (ws) {
      const header = [];
      ws.getRow(1).eachCell((cell, col) => {
        header[col] = String(cell.value == null ? "" : cell.value).trim().toLowerCase();
      });
      ws.eachRow((row, rowNumber) => {
        if (rowNumber === 1) return;
        const obj = {};
        row.eachCell((cell, col) => {
          const h = header[col];
          if (!h) return;
          let v = cell.value;
          if (v && typeof v === "object" && "text" in v) v = v.text;
          if (v == null) return;
          const s = String(v).trim();
          if (s !== "") obj[h] = s;
        });
        if (obj.key || obj.uid || obj.email || obj.phone) rows.push(obj);
      });
    }
  }
  return rows;
}

function csvCell(v) {
  const s = v == null ? "" : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function exportCsv(rows) {
  const head = [
    "grade",
    "total",
    "name",
    "email",
    "phone",
    "github",
    "wechat",
    "status",
    "action",
    "sources",
    "manualFields",
    "uid",
    "key",
  ];
  const lines = [head.join(",")];
  for (const r of rows) {
    lines.push(
      [
        r.grade || "",
        r.total || "",
        r.name || "",
        r.email || "",
        r.phone || "",
        r.github || "",
        r.wechat ? r.wechat.nick || "" : "",
        r.status || "",
        r.action || "",
        (r.sources || []).join("+"),
      Object.keys(r.manualFields || {}).join("+"),
        r.uid || "",
        r.key || "",
      ]
        .map(csvCell)
        .join(",")
    );
  }
  fs.writeFileSync(path.resolve(OUT_CSV), lines.join("\n") + "\n", "utf8");
}

async function exportXlsx(rows) {
  const wb = new ExcelJS.Workbook();
  wb.creator = "校准力·铭方AI";
  wb.created = new Date();
  const ws = wb.addWorksheet("群友信息库", { views: [{ state: "frozen", ySplit: 1 }] });
  ws.columns = [
    { header: "分级", key: "grade", width: 6 },
    { header: "总分", key: "total", width: 7 },
    { header: "姓名", key: "name", width: 12 },
    { header: "邮箱", key: "email", width: 30 },
    { header: "手机", key: "phone", width: 14 },
    { header: "GitHub", key: "github", width: 18 },
    { header: "微信昵称", key: "wechat", width: 16 },
    { header: "状态", key: "status", width: 22 },
    { header: "跟进动作", key: "action", width: 40 },
    { header: "来源", key: "sources", width: 12 },
    { header: "人工改过", key: "manualFields", width: 18 },
  ];
  for (const r of rows) {
    ws.addRow({
      grade: r.grade || "",
      total: r.total || 0,
      name: r.name || "",
      email: r.email || "",
      phone: r.phone || "",
      github: r.github || "",
      wechat: r.wechat ? r.wechat.nick || "" : "",
      status: r.status || "",
      action: r.action || "",
      sources: (r.sources || []).join("+"),
      manualFields: Object.keys(r.manualFields || {}).join("+"),
    });
  }
  ws.getRow(1).font = { bold: true };
  ws.getRow(1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF3F0E8" } };
  await wb.xlsx.writeFile(path.resolve(OUT_XLSX));
}

function exportMd(rows, meta) {
  const lines = [];
  lines.push("# 校准力·铭方AI · 群友信息库");
  lines.push("");
  lines.push(`> 生成时间：${new Date().toLocaleString("zh-CN", { hour12: false })}　共 ${rows.length} 人`);
  lines.push(`> 可发邮件（S/A 且有邮箱）：${meta.replyReady} 人　S/A 缺邮箱：${meta.needEmail} 人　仅微信：${meta.orphans} 人`);
  lines.push("");
  lines.push("| 分级 | 总分 | 姓名 | 邮箱 | 手机 | 微信 | 状态 | 跟进动作 | 来源 |");
  lines.push("|---|---:|---|---|---|---|---|---|---|");
  for (const r of rows) {
    lines.push(
      `| ${r.grade || "-"} | ${r.total || 0} | ${r.name || "-"} | ${r.email || "-"} | ${r.phone || "-"} | ${
        r.wechat ? r.wechat.nick || "-" : "-"
      } | ${r.status || "-"} | ${r.action || "-"} | ${(r.sources || []).join("+")} |`
    );
  }
  lines.push("");
  lines.push("---");
  lines.push(
    "<sub>数据来源：意向明细（表单）+ wxauto 群消息导出 + 人工层。要修改请编辑 `data/群友信息库.manual.csv` 或 `.manual.xlsx`，再跑 `node tools/roster_sync.mjs`。</sub>"
  );
  fs.writeFileSync(path.resolve(OUT_MD), lines.join("\n") + "\n", "utf8");
}

async function main() {
  const intent = readJsonl(INTENT);
  if (!intent.length) {
    console.error(`[roster] 找不到或为空：${INTENT}`);
    process.exit(1);
  }

  const created = !DRY && ensureManualCsvTemplate();
  if (!DRY && !fs.existsSync(MANUAL_XLSX)) {
    const wb = new ExcelJS.Workbook();
    const sheet = wb.addWorksheet('人工补录');
    sheet.columns = MANUAL_COLUMNS.map(header => ({header, key:header, width:24, style:{numFmt:'@'}}));
    await wb.xlsx.writeFile(MANUAL_XLSX);
  }
  if (created) console.log(`已创建人工层模板：${MANUAL_CSV}（可直接用 Excel 编辑）`);

  const prof = loadJsonlSafe(WX_PROFILES);
  const msgs = loadJsonlSafe(WX_MESSAGES);
  const manual = await loadManualAll();

  const { rows, orphans, manualApplied } = buildRoster({
    intentRecords: intent,
    wxProfiles: prof.rows,
    wxMessages: msgs.rows,
    manual,
  });

  // 稳定排序：分级 S>A>B>C>无，同档按总分降序
  const rank = { S: 0, A: 1, B: 2, C: 3 };
  rows.sort((a, b) => {
    const ra = rank[a.grade] ?? 9;
    const rb = rank[b.grade] ?? 9;
    if (ra !== rb) return ra - rb;
    return (b.total || 0) - (a.total || 0);
  });

  const replyReady = rows.filter((r) => isReplyReady(r).ok);
  const needEmail = rows.filter((r) => ["S", "A"].includes(r.grade) && !r.email);

  console.log("=== 群友信息库同步 ===");
  console.log(`意向明细：${intent.length} 条 → ${rows.length} 人`);
  console.log(
    `微信画像：${prof.rows.length} 个 wxid${prof.missing ? "（文件缺失）" : ""}，群消息 ${msgs.rows.length} 条${
      msgs.missing ? "（文件缺失）" : ""
    }`
  );
  console.log(`人工层：${manual.length} 条，命中 ${manualApplied.length} 条`);
  console.log(
    `S/A 且可发邮件：${replyReady.length} 人 → ${replyReady.map((r) => r.name || r.uid).join("、") || "（无）"}`
  );
  console.log(
    `S/A 缺邮箱（待入群补录）：${needEmail.length} 人 → ${needEmail.map((r) => r.name || r.uid).join("、") || "（无）"}`
  );
  if (orphans.length) console.log(`仅微信、无表单记录：${orphans.length} 人`);

  if (SHOW) {
    console.log("\n分级 | 分数 | 姓名 | 邮箱 | 手机 | 微信 | 来源");
    for (const r of rows) {
      console.log(
        [
          (r.grade || "-").padEnd(2),
          String(r.total || 0).padStart(3),
          (r.name || "-").padEnd(10),
          (r.email || "-").padEnd(28),
          (r.phone || "-").padEnd(12),
          (r.wechat ? r.wechat.nick : "-").padEnd(10),
          r.sources.join("+"),
        ].join(" | ")
      );
    }
  }

  if (DRY) {
    console.log("\n[dry-run] 未写盘");
    return;
  }

  writeJsonl(PATHS.auto, buildRoster({intentRecords:intent, wxProfiles:prof.rows, wxMessages:msgs.rows, manual:[]}).rows);
  writeJsonl(PATHS.merged, rows);
  exportCsv(rows);
  await exportXlsx(rows);
  exportMd(rows, {
    replyReady: replyReady.length,
    needEmail: needEmail.length,
    orphans: orphans.length,
  });
  console.log(`\n已写入 ${PATHS.auto} 与 ${PATHS.merged}`);
  console.log(`已导出 ${OUT_CSV} / ${OUT_XLSX} / ${OUT_MD}`);
  console.log(`人工层 ${PATHS.manual} / ${MANUAL_CSV} / ${MANUAL_XLSX} 未被改动（不存在时视为空）`);
}

main().catch((e) => {
  console.error("[roster] 失败：", e && e.message ? e.message : e);
  process.exit(1);
});

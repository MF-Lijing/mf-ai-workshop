#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""校准力·铭方AI 意向评分器（v1.0 Part 1 规则的本地实现）。

输入：tools/pull_report.mjs 解密的记录（JSONL，每行
      {"id": "...", "at": "...", "src": "qr", "rec": {表单字段...}}）
输出（默认写到 data/）：
      意向明细.jsonl   机器可读的评分结果
      意向明细.csv     UTF-8 BOM，Excel 直接打开
      意向小结.md      给飞书/邮件用的摘要
      意向小结.html     本机打开看的摘要

规则全部在 tools/intake_rules.json，本脚本不写死任何权重。
"""
from __future__ import annotations

import argparse
import csv
import html
import json
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_RULES = Path(__file__).resolve().parent / "intake_rules.json"
TZ = timezone(timedelta(hours=8))

EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
SENTENCE_RE = re.compile(r"[^。！？!?；;\n]+")
NUMBER_UNIT_RE = re.compile(r"\d+\s*(分钟|小时|天|周|月|年|个|次|人|%|％|元|万|倍|页|份|条)")


def load_rules(path: Path) -> dict:
    with path.open("r", encoding="utf-8") as fh:
        return json.load(fh)


def s(value) -> str:
    """把任意表单值转成去空白字符串；数组用「、」连接。"""
    if value is None:
        return ""
    if isinstance(value, list):
        return "、".join(s(v) for v in value if s(v))
    return str(value).strip()


def as_list(value) -> list:
    """把表单值统一成列表：multiChoice 是数组，旧数据可能是字符串。"""
    if value is None:
        return []
    if isinstance(value, list):
        return [x for x in value if s(x)]
    return [value] if s(value) else []


def norm_phone(value) -> str:
    return re.sub(r"\D", "", s(value))


def has_keyword(text: str, words) -> list[str]:
    """大小写不敏感地找关键词，返回命中的词（去重保序）。"""
    low = text.lower()
    hits: list[str] = []
    for word in words:
        w = str(word)
        if not w:
            continue
        if w.lower() in low and w not in hits:
            hits.append(w)
    return hits


def logic_is_clear(text: str, rules: dict) -> bool:
    """「逻辑清晰完整」的启发式：有一定长度，且有因果/过程/数字结果之一。"""
    if len(text) < int(rules.get("logicMinLength", 15)):
        return False
    markers = has_keyword(text, rules.get("logicMarkers", []))
    sentences = [x for x in SENTENCE_RE.findall(text) if len(x.strip()) >= 8]
    return bool(markers) or len(sentences) >= 2 or bool(NUMBER_UNIT_RE.search(text))


def co_creation_points(contribution, detail: str, rules: dict):
    cfg = rules["coCreation"]
    table = cfg["optionPoints"]
    options = contribution if isinstance(contribution, list) else [contribution]
    points = 0
    hits: list[str] = []
    for option in options:
        label = s(option)
        if not label:
            continue
        matched = None
        for key, value in table.items():
            if label == key or label.startswith(key) or key.startswith(label):
                matched = (key, int(value))
                break
        if matched is None:
            # 表单选项文案微调时的兜底：按前 6 个字匹配
            for key, value in table.items():
                if key[:6] and key[:6] in label:
                    matched = (key, int(value))
                    break
        if matched:
            points += matched[1]
            hits.append(f"{matched[0]} +{matched[1]}")
    detail_points = 0
    if len(detail) >= int(cfg.get("detailMinLength", 16)):
        detail_points = min(int(cfg.get("detailPoints", 10)), int(cfg.get("detailCap", 10)))
        hits.append(f"具体说明 +{detail_points}")
    total = min(points + detail_points, int(cfg.get("cap", 30)))
    return total, hits


def score_record(rec: dict, rules: dict) -> dict:
    email = s(rec.get("email"))
    github = s(rec.get("github")).lstrip("@")
    status = s(rec.get("status"))
    problem = s(rec.get("problemSolved"))
    want = s(rec.get("wantToBuild"))
    detail = s(rec.get("contributionDetail"))

    evidence: list[str] = []

    # 1.1 基本联系
    contact = 0
    email_ok = bool(EMAIL_RE.match(email))
    if email_ok:
        contact += int(rules["contact"]["emailPoints"])
        evidence.append(f"邮箱有效 +{rules['contact']['emailPoints']}")
    if github:
        contact += int(rules["contact"]["githubPoints"])
        evidence.append(f"GitHub 账号 +{rules['contact']['githubPoints']}")

    # 1.2 身份
    identity = int(rules["identity"]["weights"].get(status, 0))
    if identity:
        evidence.append(f"身份：{status} +{identity}")

    # 1.3 筛选信号 A：最近用 AI 解决的实际问题（max 20）
    p = 0
    if len(problem) > int(rules["problem"]["longTextMin"]) - 1:
        p += int(rules["problem"]["longTextPoints"])
        evidence.append(f"问题描述超过 20 字 +{rules['problem']['longTextPoints']}")
    kw = has_keyword(problem, rules["problem"]["keywords"])
    if kw:
        p += int(rules["problem"]["keywordPoints"])
        evidence.append(f"问题含具体技术/业务词：{'、'.join(kw[:3])} +{rules['problem']['keywordPoints']}")
    if logic_is_clear(problem, rules["problem"]):
        p += int(rules["problem"]["logicPoints"])
        evidence.append(f"问题逻辑完整 +{rules['problem']['logicPoints']}")
    problem_points = min(p, 20)

    # 1.3 筛选信号 B：最想带走的可运行东西（max 20）
    w = 0
    if len(want) > int(rules["want"]["longTextMin"]) - 1:
        w += int(rules["want"]["longTextPoints"])
        evidence.append(f"目标描述超过 20 字 +{rules['want']['longTextPoints']}")
    obj = has_keyword(want, rules["want"]["objectWords"])
    act = has_keyword(want, rules["want"]["actionWords"])
    if obj and act:
        w += int(rules["want"]["concretePoints"])
        evidence.append(
            f"明确指向具体应用/落地方案：{obj[0]} + {act[0]} +{rules['want']['concretePoints']}"
        )
    want_points = min(w, 20)

    # 1.4 共创意向（max 30，累加封顶）
    contribution = rec.get("contribution")
    co, co_hits = co_creation_points(contribution, detail, rules)
    evidence.extend(co_hits)

    # 加分项（max 10）
    bonus = 0
    if email_ok and github:
        bonus += int(rules["bonus"]["emailAndGithubPoints"])
        evidence.append(f"邮箱 + GitHub 双填 +{rules['bonus']['emailAndGithubPoints']}")
    min_q = int(rules["bonus"]["signalQualityMin"])
    if problem_points >= min_q and want_points >= min_q:
        bonus += int(rules["bonus"]["bothSignalsPoints"])
        evidence.append(f"两个筛选信号均高质量 +{rules['bonus']['bothSignalsPoints']}")
    bonus = min(bonus, 10)

    base = contact + identity + problem_points + want_points + co
    total = base + bonus

    grade_cfg = next((g for g in rules["grades"] if total >= int(g["min"])), rules["grades"][-1])

    return {
        "name": s(rec.get("visitorName")),
        "phone": norm_phone(rec.get("phone")),
        "email": email,
        "github": github,
        "status": status,
        "problemSolved": problem,
        "wantToBuild": want,
        "contribution": as_list(contribution),
        "consent": as_list(rec.get("consent")),
        "contributionDetail": detail,
        "breakdown": {
            "contact": contact,
            "identity": identity,
            "problem": problem_points,
            "want": want_points,
            "coCreation": co,
            "bonus": bonus,
        },
        "base": base,
        "bonus": bonus,
        "total": total,
        "grade": grade_cfg["grade"],
        "labels": list(grade_cfg.get("labels") or []),
        "action": grade_cfg.get("action", ""),
        "evidence": evidence,
    }


def load_records(path: Path) -> list[dict]:
    records = []
    with path.open("r", encoding="utf-8-sig") as fh:
        for line_no, line in enumerate(fh, 1):
            line = line.strip()
            if not line:
                continue
            try:
                item = json.loads(line)
            except json.JSONDecodeError as exc:
                raise SystemExit(f"[X] {path} 第 {line_no} 行不是合法 JSON：{exc}")
            rec = item.get("rec") if isinstance(item.get("rec"), dict) else item
            records.append({
                "id": s(item.get("id")),
                "at": s(item.get("at")),
                "src": s(item.get("src")) or "qr",
                "rec": rec,
            })
    return records


def csv_cell(value) -> str:
    text = s(value)
    if any(ch in text for ch in '",\r\n'):
        return '"' + text.replace('"', '""') + '"'
    return text


def write_csv(rows: list[dict], path: Path) -> None:
    head = [
        "优先级", "等级", "总分", "姓名", "手机号", "邮箱", "GitHub", "当前状态",
        "最近用AI解决的实际问题", "最想带走的可运行东西", "共创意向", "具体说明", "同意推送",
        "评分依据", "渠道", "提交时间", "记录ID",
    ]
    lines = [",".join(csv_cell(h) for h in head)]
    for r in rows:
        lines.append(",".join(csv_cell(v) for v in [
            "、".join(r["labels"]), r["grade"], r["total"], r["name"], r["phone"], r["email"],
            r["github"], r["status"], r["problemSolved"], r["wantToBuild"],
            "、".join(s(x) for x in r["contribution"]), r["contributionDetail"],
            "、".join(s(x) for x in r["consent"]),
            " | ".join(r["evidence"]), r["src"], r["at"], r["id"],
        ]))
    path.write_text("\ufeff" + "\r\n".join(lines) + "\r\n", encoding="utf-8")


def grade_counts(rows: list[dict]) -> dict:
    counts = {"S": 0, "A": 0, "B": 0, "C": 0}
    for r in rows:
        counts[r["grade"]] = counts.get(r["grade"], 0) + 1
    return counts


def render_markdown(rows: list[dict], total: int, new_count: int, title: str) -> str:
    counts = grade_counts(rows)
    now = datetime.now(TZ).strftime("%Y-%m-%d %H:%M")
    L = [f"# {title} · 意向小结（{now}）", ""]
    L.append(f"- **本次评分**：{total} 条" + (f"（其中新增 {new_count} 条）" if new_count else ""))
    L.append(f"- **分档**：S {counts['S']} / A {counts['A']} / B {counts['B']} / C {counts['C']}")
    L.append("")
    L.append("## 优先跟进")
    ranked = sorted(rows, key=lambda r: (-r["total"], r["name"]))
    if not ranked:
        L.append("- 暂无记录")
    else:
        L.append("")
        L.append("| 等级 | 总分 | 姓名 | 状态 | 共创意向 | 建议动作 |")
        L.append("|---|---:|---|---|---|---|")
        for r in ranked[:15]:
            co = "、".join(s(x) for x in r["contribution"]) or "—"
            L.append(
                f"| {r['grade']} | {r['total']} | {r['name'] or '（未填）'} | {r['status'] or '—'} | {co} | {r['action']} |"
            )
    L.append("")
    L.append("## 评分依据（逐条）")
    for r in ranked:
        L.append(f"### {r['grade']} · {r['total']} 分 · {r['name'] or '（未填）'}")
        L.append(f"- 联系方式：{r['phone'] or '无手机号'} / {r['email'] or '无邮箱'} / {r['github'] or '无 GitHub'}")
        L.append(f"- 依据：{'；'.join(r['evidence']) or '无'}")
        L.append("")
    L.append("---")
    L.append("<sub>规则：校准力·铭方AI表单优化要求 v1.0 · Part 1。总分 = 基础分（上限 100）+ 加分（上限 10）。"
             "S ≥ 85，A 65–84，B 40–64，C &lt; 40。明细含个人信息，仅存本机 data/。</sub>")
    return "\n".join(L) + "\n"


def render_html(rows: list[dict], total: int, new_count: int, title: str) -> str:
    counts = grade_counts(rows)
    now = datetime.now(TZ).strftime("%Y-%m-%d %H:%M")
    ranked = sorted(rows, key=lambda r: (-r["total"], r["name"]))
    body_rows = []
    for r in ranked:
        color = {"S": "#B42318", "A": "#B54708", "B": "#175CD3", "C": "#667085"}.get(r["grade"], "#333")
        body_rows.append(
            "<tr>"
            f"<td style=\"color:{color};font-weight:700\">{html.escape(r['grade'])}</td>"
            f"<td>{r['total']}</td>"
            f"<td>{html.escape(r['name'])}</td>"
            f"<td>{html.escape(r['status'])}</td>"
            f"<td>{html.escape('、'.join(s(x) for x in r['contribution']))}</td>"
            f"<td>{html.escape('；'.join(r['evidence']))}</td>"
            "</tr>"
        )
    if not body_rows:
        body_rows.append('<tr><td colspan="6" class="empty">暂无记录</td></tr>')
    return f"""<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>{html.escape(title)} 小结</title><style>
body{{font-family:"Microsoft YaHei",system-ui,sans-serif;margin:24px auto;max-width:960px;color:#26313A;padding:0 16px}}
h1{{font-size:20px;color:#000066;border-bottom:2px solid #000066;padding-bottom:8px}}
.kpis{{display:flex;gap:10px;margin:14px 0;flex-wrap:wrap}}
.kpi{{flex:1;min-width:100px;background:#EEF2F6;border:1px solid #D6DEE6;border-radius:10px;padding:12px;text-align:center}}
.kpi b{{display:block;font-size:26px;color:#000066}}
.kpi span{{font-size:12px;color:#7B8794}}
table{{width:100%;border-collapse:collapse;font-size:13px}}
th,td{{border-bottom:1px solid #E3E9EF;padding:8px 6px;text-align:left;vertical-align:top}}
th{{background:#F5F8FB}}
.empty{{color:#7B8794;text-align:center}}
.foot{{font-size:11px;color:#98A3AD;margin-top:18px;line-height:1.7}}
</style></head><body>
<h1>{html.escape(title)} · 意向小结（{html.escape(now)}）</h1>
<div class="kpis">
  <div class="kpi"><b>{total}</b><span>本次评分</span></div>
  <div class="kpi"><b>{new_count}</b><span>新增提交</span></div>
  <div class="kpi"><b>{counts['S']}</b><span>S 级</span></div>
  <div class="kpi"><b>{counts['A']}</b><span>A 级</span></div>
  <div class="kpi"><b>{counts['B']}</b><span>B 级</span></div>
  <div class="kpi"><b>{counts['C']}</b><span>C 级</span></div>
</div>
<table><thead><tr><th>等级</th><th>总分</th><th>姓名</th><th>状态</th><th>共创意向</th><th>评分依据</th></tr></thead>
<tbody>{''.join(body_rows)}</tbody></table>
<p class="foot">规则：校准力·铭方AI表单优化要求 v1.0 · Part 1。总分 = 基础分（上限 100）+ 加分（上限 10）。S ≥ 85，A 65–84，B 40–64，C &lt; 40。<br>
明细含个人信息，仅存本机 data/，不上传、不进仓库。</p>
</body></html>"""


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="校准力·铭方AI 意向评分")
    parser.add_argument("--in", dest="input", required=True, help="解密后的记录 JSONL")
    parser.add_argument("--out", default="data", help="输出目录（默认 data/）")
    parser.add_argument("--rules", default=str(DEFAULT_RULES), help="规则 JSON")
    parser.add_argument("--new-count", type=int, default=0, help="本次新增提交数（仅用于摘要）")
    parser.add_argument("--title", default="校准力·铭方AI", help="摘要标题")
    args = parser.parse_args(argv)

    rules = load_rules(Path(args.rules))
    records = load_records(Path(args.input))
    out_dir = Path(args.out)
    if not out_dir.is_absolute():
        out_dir = ROOT / out_dir
    out_dir.mkdir(parents=True, exist_ok=True)

    rows = []
    for item in records:
        scored = score_record(item["rec"], rules)
        scored.update({"id": item["id"], "at": item["at"], "src": item["src"]})
        rows.append(scored)

    with (out_dir / "意向明细.jsonl").open("w", encoding="utf-8", newline="\n") as fh:
        for r in rows:
            fh.write(json.dumps(r, ensure_ascii=False) + "\n")
    write_csv(rows, out_dir / "意向明细.csv")
    (out_dir / "意向小结.md").write_text(
        render_markdown(rows, len(rows), args.new_count, args.title), encoding="utf-8", newline="\n"
    )
    (out_dir / "意向小结.html").write_text(
        render_html(rows, len(rows), args.new_count, args.title), encoding="utf-8", newline="\n"
    )

    counts = grade_counts(rows)
    print(f"[OK] 评分完成：{len(rows)} 条  S={counts['S']} A={counts['A']} B={counts['B']} C={counts['C']}")
    print(f"     输出：{out_dir}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

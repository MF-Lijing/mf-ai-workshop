#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""构建可部署的静态站点目录 `deploy/`。

只做本地文件组装，不接触任何云服务、不产生任何外部副作用。
上传动作由人确认后手动执行（见输出末尾的清单）。

目录结构刻意与源码树保持一致：
    deploy/
      index.html            落地页（两个入口）
      apps/collector/…      采集员端
      apps/visitor/…        访客端
      runtime/_shared/…     共享层（含 sw-core / sw-register）
      engine/…              scoring.js / crypto.js（浏览器端只用这两个）
      config/<活动>/…        六件套 + assets/logo.png
      sw.js                 Service Worker（必须在根，scope 才能覆盖全部）
      robots.txt            禁止搜索引擎索引（含个人信息表单）

因为结构一致，app 里所有 `../../xxx` 相对路径原样可用，不需要改代码。
"""
from __future__ import annotations

import argparse
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

# 需要整体复制的目录（源相对路径 → 目标相对路径）
DIRS = (
    ("apps/collector", "apps/collector"),
    ("apps/visitor", "apps/visitor"),
    ("runtime/_shared", "runtime/_shared"),
    ("engine", "engine"),
)

# engine 里只有这两个给浏览器用，其余是 Python，不上站
ENGINE_WEB_FILES = ("scoring.js", "crypto.js")

# 复制时排除的垃圾
EXCLUDE_NAMES = {"__pycache__", ".DS_Store", "Thumbs.db"}
EXCLUDE_SUFFIXES = {".pyc", ".pyo"}

LANDING = """<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow">
<title>{app_name}</title>
<style>
  :root {{ color-scheme: light; }}
  * {{ box-sizing: border-box; }}
  body {{
    margin: 0; min-height: 100vh; display: grid; place-items: center;
    padding: 24px; background: #F5F7F9; color: #0F1720;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC",
                 "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", sans-serif;
  }}
  .card {{
    width: 100%; max-width: 440px; padding: 32px 28px 26px;
    background: #fff; border: 1px solid #E3E8ED; border-radius: 16px;
    box-shadow: 0 1px 2px #E3E8ED, 0 8px 24px rgba(15,23,32,.06);
  }}
  /* logo 是 22677×2753（约 8.2:1）的无背景横幅，不能套正方形容器：
   * 直接按原始比例展示，宽度撑到卡片可用宽，高随比例走 */
  .mark {{
    width: 100%; max-width: 560px; margin: 6px auto 10px;
    background: none; border: none; box-shadow: none;
    display: block; line-height: 0;
  }}
  .mark img {{ width: 100%; height: auto; object-fit: contain; background: none; }}
  h1 {{ margin: 18px 0 4px; font-size: 20px; }}
  .event {{ margin: 0 0 22px; font-size: 13px; color: #4A5560; }}
  a.entry {{
    display: flex; align-items: center; justify-content: space-between; gap: 12px;
    padding: 16px 18px; margin-bottom: 10px; text-decoration: none;
    border: 1px solid #CDD5DE; border-radius: 12px; color: inherit;
    transition: border-color .16s ease, background .16s ease;
  }}
  a.entry:hover {{ border-color: {primary}; background: {soft}; }}
  a.entry b {{ display: block; font-size: 15px; margin-bottom: 3px; }}
  a.entry span {{ font-size: 12.5px; color: #7B8794; }}
  a.entry i {{ font-style: normal; color: {primary}; font-weight: 700; }}
  /* 页脚信息用仿宋调性：Windows 有"仿宋/FangSong"，Mac 掉到楷体/衬线兜底，
   * 字号再小一号（10px），作安静的非正文注脚 */
  .foot {{
    margin-top: 18px; font-size: 10px; color: #8A949E; line-height: 1.75;
    font-family: FangSong, "仿宋", STFangsong, "华文仿宋", KaiTi, serif;
  }}
  .foot .privacy-label {{ font-style: italic; font-weight: 700; }}
  .foot .privacy-body {{ font-style: italic; }}
</style>
</head>
<body>
  <div class="card">
    <div class="mark">{logo_inner}</div>

    {collector_entry}
    <a class="entry" href="{visitor_href}">
      <span><b>用户登记</b><span>扫码或点开即可填写共创邀请，加密后提交</span></span>
      <i>进入 →</i>
    </a>

    <p class="foot">首次打开后页面会缓存到本机，断网也能继续使用。<br>
<span class="privacy-label">隐私说明：</span><span class="privacy-body">填写内容在你的浏览器里加密后上传，云端只存加密结果；解密私钥由铭方咨询本机保管，信息仅用于本次工作坊沟通与共创跟进，不用于其他用途。</span></p>
  </div>
</body>
</html>
"""

ROBOTS = "User-agent: *\nDisallow: /\n"

# 微信内置浏览器/X5 会忽略 must-revalidate 缓存旧 JS。
# HTML 不缓存，关键脚本每次回源；配合 index.html 里的 ?v= 版本号双保险。
HEADERS = """/apps/visitor/
  Cache-Control: no-store

/apps/visitor/index.html
  Cache-Control: no-store

/apps/visitor/app.js
  Cache-Control: no-cache

/apps/visitor/upload.config.js
  Cache-Control: no-cache

/config/*
  Cache-Control: no-cache

/sw.js
  Cache-Control: no-cache
"""


def should_skip(path: Path) -> bool:
    # 隐藏文件一律不发：里面是 .golden_python_actual.json 这类本地校验产物，
    # 或者编辑器的临时文件，对站点没有任何用处，泄露出去反而难看。
    if path.name.startswith("."):
        return True
    if path.name in EXCLUDE_NAMES:
        return True
    # Markdown 是内部文档（README / 操作说明），站点用不到，不必公开
    if path.suffix.lower() in (".md",):
        return True
    return path.suffix.lower() in EXCLUDE_SUFFIXES


def copy_dir(src: Path, dst: Path, keep_only=None) -> int:
    count = 0
    if not src.is_dir():
        raise FileNotFoundError("源目录不存在：%s" % src)
    for item in src.rglob("*"):
        if item.is_dir() or should_skip(item):
            continue
        rel = item.relative_to(src)
        if keep_only is not None and rel.as_posix() not in keep_only:
            continue
        target = dst / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(item, target)
        count += 1
    return count


def load_json(path: Path):
    import json
    with path.open("r", encoding="utf-8") as fh:
        return json.load(fh)


def relative_luminance(hex_color: str) -> float:
    value = (hex_color or "#1F4E5F").lstrip("#")
    if len(value) == 3:
        value = "".join(ch * 2 for ch in value)
    try:
        channels = [int(value[i:i + 2], 16) / 255.0 for i in (0, 2, 4)]
    except ValueError:
        return 0.0
    linear = [c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4 for c in channels]
    return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]


def soften(hex_color: str, ratio: float = 0.93) -> str:
    """把主色向白色混合，得到浅底色。"""
    value = (hex_color or "#1F4E5F").lstrip("#")
    if len(value) == 3:
        value = "".join(ch * 2 for ch in value)
    try:
        rgb = [int(value[i:i + 2], 16) for i in (0, 2, 4)]
    except ValueError:
        rgb = [31, 78, 95]
    mixed = [round(c + (255 - c) * ratio) for c in rgb]
    return "#%02X%02X%02X" % tuple(mixed)


def build_landing(config_dir: Path) -> str:
    branding = load_json(config_dir / "branding.json")
    activity = load_json(config_dir / "activity.json")
    theme = branding.get("theme") or {}
    primary = str(theme.get("primary") or "#1F4E5F")
    on_primary = "#FFFFFF" if relative_luminance(primary) < 0.45 else "#0F1720"

    logo = str(theme.get("logo") or "").strip()
    if logo and (config_dir / logo).is_file():
        logo_inner = '<img src="./config/%s/%s" alt="">' % (config_dir.name, logo)
    else:
        label = str(branding.get("shortName") or branding.get("appName") or "采集")
        logo_inner = label[:2]

    config_query = "?config=../../config/%s/&v=20261205c" % config_dir.name
    collector_href = "./apps/collector/" + config_query
    visitor_href = "./apps/visitor/" + config_query

    # 校园行/工作坊都是纯线上自助登记，没有线下采集员：
    # activity.type 为 campus / workshop 时不再暴露「采集员端」入口，避免用户点错。
    if str(activity.get("type") or "") in ("campus", "workshop"):
        collector_entry = ""
    else:
        collector_entry = (
            '    <a class="entry" href="%s">\n'
            '      <span><b>采集员端</b><span>现场采访式录入，本机保存，收工导出 CSV</span></span>\n'
            '      <i>进入 →</i>\n'
            '    </a>' % collector_href
        )

    return LANDING.format(
        app_name=str(branding.get("appName") or "客户信息采集系统"),
        event=str(branding.get("event") or activity.get("name") or ""),
        primary=primary,
        on_primary=on_primary,
        soft=soften(primary),
        logo_inner=logo_inner,
        collector_entry=collector_entry,
        visitor_href=visitor_href,
    )


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="构建可部署静态包 deploy/")
    parser.add_argument("--config-dir", default="config/sample-2026", help="要打包的活动配置目录")
    parser.add_argument("--out", default="deploy", help="输出目录")
    parser.add_argument("--keep", action="store_true", help="保留输出目录已存在的内容（默认先清空）")
    args = parser.parse_args(argv)

    config_dir = Path(args.config_dir)
    if not config_dir.is_absolute():
        config_dir = ROOT / config_dir
    out_dir = Path(args.out)
    if not out_dir.is_absolute():
        out_dir = ROOT / out_dir

    if not config_dir.is_dir():
        print("[X] 配置目录不存在：%s" % config_dir)
        return 1

    if out_dir.exists() and not args.keep:
        shutil.rmtree(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    total = 0
    print("[1] 复制目录")
    for src_rel, dst_rel in DIRS:
        src = ROOT / src_rel
        dst = out_dir / dst_rel
        keep = set(ENGINE_WEB_FILES) if src_rel == "engine" else None
        n = copy_dir(src, dst, keep_only=keep)
        total += n
        print("     %-22s -> %-22s %3d 个文件" % (src_rel, dst_rel, n))

    print("[2] 复制配置")
    cfg_dst = out_dir / "config" / config_dir.name
    n = copy_dir(config_dir, cfg_dst)
    total += n
    print("     %-22s -> %-22s %3d 个文件" % (config_dir.name, "config/" + config_dir.name, n))

    print("[3] 复制 sw.js（必须在站点根）")
    sw_text = (ROOT / "sw.js").read_text(encoding="utf-8")
    # 预缓存清单里的活动配置在源码里是占位（sample-2026），
    # 构建期按本次部署的 config 目录改写，避免换客户时漏改导致预缓存指向不存在的配置。
    sw_text = sw_text.replace("config/sample-2026/", "config/%s/" % config_dir.name)
    (out_dir / "sw.js").write_text(sw_text, encoding="utf-8", newline="\n")
    total += 1
    print("     sw.js（precache 配置段已改写为 config/%s/）" % config_dir.name)

    print("[4] 生成落地页与 robots.txt")
    (out_dir / "index.html").write_text(build_landing(config_dir), encoding="utf-8", newline="\n")
    (out_dir / "robots.txt").write_text(ROBOTS, encoding="utf-8", newline="\n")
    (out_dir / "_headers").write_text(HEADERS, encoding="utf-8", newline="\n")
    total += 3

    size = sum(p.stat().st_size for p in out_dir.rglob("*") if p.is_file())
    print("")
    print("[OK] 部署包已生成：%s" % out_dir)
    print("     文件数：%d" % total)
    print("     总大小：%s 字节（%.1f KB）" % (format(size, ","), size / 1024))
    print("")
    print("     本地预演：")
    print("       cd \"%s\"" % out_dir)
    print("       python -m http.server 8901 --bind 127.0.0.1")
    print("       打开 http://127.0.0.1:8901/")
    print("")
    print("     上传前检查清单：")
    print("       - config/%s/branding.json 的 event / 主题色 / logo 是否为本客户" % config_dir.name)
    print("       - apps/visitor/upload.config.js 的 endpoint 与 dupSalt")
    print("       - sw.js 的 cache 版本号是否需要递增")
    return 0


if __name__ == "__main__":
    sys.exit(main())

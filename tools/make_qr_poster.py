# -*- coding: utf-8 -*-
"""校准力·铭方AI 印刷物料：
  1) A4 海报 2480x3508（300dpi）
  2) 1080x1080 立牌卡
二维码取自 data/qr/校准力·铭方AI-表单码.png（tools/gen_qrcode.mjs 生成并已解码自检）。
输出：data/qr/校准力·铭方AI-海报.png、data/qr/校准力·铭方AI-立牌.png
用法：python -X utf8 tools/make_qr_poster.py
"""
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
QR_DIR = ROOT / "data" / "qr"
MAIN_QR = QR_DIR / "校准力·铭方AI-表单码.png"
URL_TEXT = "mf-ai-workshop.pages.dev"

NAVY = (27, 59, 108)   # 鲸蓝 #1B3B6C
BLUE = (46, 109, 180)
INK = (23, 34, 42)
INK2 = (74, 85, 96)
LINE = (220, 227, 232)
BG = (244, 247, 249)
WHITE = (255, 255, 255)

FONT_REG = r"C:\Windows\Fonts\msyh.ttc"
FONT_BOLD = r"C:\Windows\Fonts\msyhbd.ttc"


def font(size: int, bold: bool = False):
    return ImageFont.truetype(FONT_BOLD if bold else FONT_REG, size)


def mix(a, b, t: float):
    return tuple(round(a[i] + (b[i] - a[i]) * t) for i in range(3))


def gradient(size, top, bottom):
    img = Image.new("RGB", size, top)
    d = ImageDraw.Draw(img)
    for y in range(size[1]):
        d.line([(0, y), (size[0], y)], fill=mix(top, bottom, y / max(1, size[1] - 1)))
    return img


def center(draw, y, text, f, fill, width):
    box = draw.textbbox((0, 0), text, font=f)
    draw.text(((width - (box[2] - box[0])) / 2, y), text, font=f, fill=fill)


def load_qr():
    if not MAIN_QR.is_file():
        raise SystemExit(f"[X] 缺少 {MAIN_QR}，先跑 node tools/gen_qrcode.mjs")
    qr = Image.open(MAIN_QR).convert("RGB")
    if qr.size != (1024, 1024):
        qr = qr.resize((1024, 1024), Image.NEAREST)
    return qr


def make_poster(qr):
    W, H = 2480, 3508
    HEADER = 640
    img = Image.new("RGB", (W, H), BG)
    img.paste(gradient((W, HEADER), NAVY, BLUE), (0, 0))
    d = ImageDraw.Draw(img)

    d.text((260, 86), "铭方咨询 · MF-CubIC", font=font(46), fill=(214, 226, 244))
    d.text((260, 176), "校准力·铭方AI", font=font(150, True), fill=WHITE)
    d.text((264, 390), "从听懂 AI 到做出可运行的东西", font=font(58), fill=(224, 234, 248))

    # 主卡
    d.rounded_rectangle([260, 720, W - 260, 2500], radius=48, fill=WHITE, outline=LINE, width=3)
    img.paste(qr, ((W - 1024) // 2, 820))

    center(d, 1890, "扫码填写共创邀请", font(80, True), NAVY, W)
    center(d, 2010, "3 分钟 · 不是报名表，是一张共创邀请", font(48), INK2, W)

    steps = [
        "1  扫码打开表单，填写基本信息与当前状态",
        "2  说说你最近用 AI 解决的实际问题，或最想带走的东西",
        "3  勾选共创意向，提交后会收到我们的跟进",
    ]
    y = 2120
    for line in steps:
        d.text((420, y), line, font=font(42), fill=INK)
        y += 96

    center(d, 2600, URL_TEXT, font(42, True), NAVY, W)
    center(d, 2700, "填写内容在你的浏览器里加密后上传，云端只存密文。", font(36), INK2, W)
    center(d, 2760, "解密私钥由铭方咨询本机保管，信息仅用于本次工作坊沟通与共创跟进。", font(36), INK2, W)

    # 页脚
    d.line([(260, 3300), (W - 260, 3300)], fill=LINE, width=2)
    d.text((260, 3340), "铭方咨询", font=font(40, True), fill=NAVY)
    d.text((W - 260 - 360, 3340), "校准力·铭方AI", font=font(40), fill=INK2)

    out = QR_DIR / "校准力·铭方AI-海报.png"
    img.save(out, dpi=(300, 300))
    print("OK ", out, img.size)


def make_card(qr):
    W = H = 1080
    img = Image.new("RGB", (W, H), NAVY)
    d = ImageDraw.Draw(img)
    # 边框收细：32px（原 56px），并给底部文字留足空间
    d.rounded_rectangle([32, 32, W - 32, H - 32], radius=36, fill=WHITE)

    center(d, 96, "校准力·铭方AI", font(88, True), NAVY, W)
    center(d, 208, "共创邀请", font(44), INK2, W)

    qr_small = qr.resize((600, 600), Image.NEAREST)
    img.paste(qr_small, ((W - 600) // 2, 286))

    center(d, 910, "扫码 · 3 分钟 · 不是报名表", font(38), INK, W)
    center(d, 958, URL_TEXT, font(26), INK2, W)

    out = QR_DIR / "校准力·铭方AI-立牌.png"
    img.save(out)
    print("OK ", out, img.size)


def main():
    qr = load_qr()
    make_poster(qr)
    make_card(qr)


if __name__ == "__main__":
    main()

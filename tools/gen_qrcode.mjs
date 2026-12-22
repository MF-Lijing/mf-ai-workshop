#!/usr/bin/env node
/* 生成 校准力·铭方AI 的二维码 PNG，并用 jsQR 自行解码校验。
 * 输出：data/qr/校准力·铭方AI-表单码.png（主码，直达表单）
 *       data/qr/校准力·铭方AI-首页码.png（落地页）
 */
import fs from "node:fs";
import path from "node:path";
import QRCode from "qrcode";
import jsQR from "jsqr";
import { PNG } from "pngjs";

const OUT = path.resolve("data/qr");
const PRIMARY = "#1B3B6C";
const URLS = {
  "校准力·铭方AI-表单码.png": "https://mf-ai-workshop.pages.dev/apps/visitor/?config=../../config/Idmon_AI/&v=20261205c",
  "校准力·铭方AI-首页码.png": "https://mf-ai-workshop.pages.dev/",
};

fs.mkdirSync(OUT, { recursive: true });

for (const [name, url] of Object.entries(URLS)) {
  const buffer = await QRCode.toBuffer(url, {
    type: "png",
    errorCorrectionLevel: "H",
    margin: 2,
    width: 1024,
    color: { dark: PRIMARY + "FF", light: "#FFFFFFFF" },
  });
  const file = path.join(OUT, name);
  fs.writeFileSync(file, buffer);

  const png = PNG.sync.read(buffer);
  const decoded = jsQR(new Uint8ClampedArray(png.data), png.width, png.height);
  if (!decoded || decoded.data !== url) {
    throw new Error(`二维码自检失败：${name} 解码为 ${decoded ? decoded.data : "（空）"}，期望 ${url}`);
  }
  console.log(`OK  ${name}  ${png.width}x${png.height}  ->  ${decoded.data}`);
}

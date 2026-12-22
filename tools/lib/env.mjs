/* 读取项目内 .config/.env（如果存在），不覆盖已有的 process.env。
 * 这样脚本既支持 node --env-file=.config/.env，也能直接 node 运行。 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export function loadEnv(file = path.join(ROOT, ".config", ".env")) {
  if (!fs.existsSync(file)) return {};
  const loaded = {};
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const text = line.trim();
    if (!text || text.startsWith("#")) continue;
    const eq = text.indexOf("=");
    if (eq < 0) continue;
    const key = text.slice(0, eq).trim();
    let value = text.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = value;
    loaded[key] = value;
  }
  return loaded;
}

export function resolveFromRoot(p) {
  return path.isAbsolute(p) ? p : path.join(ROOT, p);
}

/* 生成活动专用密钥对（RSA-OAEP-256 / 2048）：
 *   keys/private.pem          —— PKCS8 私钥，第 4 步日报解密用，绝不进 git
 *   keys/public_key.jwk.json  —— 公钥 JWK，内联进 apps/visitor/upload.config.js
 * 跑法：node tools\gen_keys.mjs  （已有文件时加 --force 才会覆盖）
 */
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const keysDir = path.resolve(here, "..", "keys");
const pemPath = path.join(keysDir, "private.pem");
const jwkPath = path.join(keysDir, "public_key.jwk.json");

if (!process.argv.includes("--force") && (existsSync(pemPath) || existsSync(jwkPath))) {
  console.error("keys/ 已有密钥。防止覆盖旧活动的数据，确认作废后加 --force 重新生成。");
  process.exit(1);
}

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = publicKey.export({ format: "jwk" });

mkdirSync(keysDir, { recursive: true });
writeFileSync(pemPath, privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
writeFileSync(jwkPath, JSON.stringify(jwk, null, 2));

console.log("OK  " + pemPath);
console.log("OK  " + jwkPath);
console.log("JWK 如下（publicKeyJwk 用）:");
console.log(JSON.stringify(jwk));

/* 通用混合加密（浏览器端 seal）：AES-256-GCM 加密数据 + RSA-OAEP(SHA-256) 包裹数据密钥。
 * 信封格式 v1：{ v, alg, kid, iv, key, data, id, at }（b64 字段均为 base64）。
 * 公钥可公开（JWK）；私钥只在本机使用，仓库里只应保存密文。
 * 需要安全上下文：https 或 localhost。配置驱动，不含任何客户/活动名。 */
(function (global) {
  "use strict";

  var ENVELOPE_VERSION = 1;
  var ALG_LABEL = "RSA-OAEP-256+A256GCM";

  function b64(buf) {
    var bytes = new Uint8Array(buf);
    var s = "";
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return global.btoa(s);
  }

  function toJwk(raw) {
    return JSON.parse(global.atob(raw));
  }

  function available() {
    return !!(global.crypto && global.crypto.subtle && global.crypto.subtle.encrypt);
  }

  /**
   * 加密一条明文记录为信封对象。
   * @param {object} payload 明文记录（含 id、submittedAt 等业务字段）
   * @param {object} publicJwk RSA 公钥 JWK（含 kid 可选）
   * @returns {Promise<object>} 信封 { v, alg, kid, iv, key, data, id, at }
   */
  async function seal(payload, publicJwk) {
    if (!available()) throw new Error("浏览器不支持 WebCrypto，请用系统浏览器打开");
    var plain = new TextEncoder().encode(JSON.stringify(payload));

    var aes = await global.crypto.subtle.generateKey(
      { name: "AES-GCM", length: 256 }, true, ["encrypt"]
    );
    var rawKey = await global.crypto.subtle.exportKey("raw", aes);
    var iv = global.crypto.getRandomValues(new Uint8Array(12));
    var data = await global.crypto.subtle.encrypt({ name: "AES-GCM", iv: iv }, aes, plain);

    var pub = await global.crypto.subtle.importKey(
      "jwk", publicJwk, { name: "RSA-OAEP", hash: "SHA-256" }, false, ["encrypt"]
    );
    var wrapped = await global.crypto.subtle.encrypt({ name: "RSA-OAEP" }, pub, rawKey);

    return {
      v: ENVELOPE_VERSION,
      alg: ALG_LABEL,
      kid: publicJwk.kid || "",
      iv: b64(iv),
      key: b64(wrapped),
      data: b64(data),
      // 仅用于密文文件命名与运维排错，不含个人信息（由调用方保证 payload.id 的性质）
      id: payload.id,
      at: payload.submittedAt
    };
  }

  var SurveyCrypto = { seal: seal, available: available, toJwk: toJwk };
  global.SurveyCrypto = SurveyCrypto;
  if (typeof module !== "undefined" && module.exports) module.exports = SurveyCrypto;
})(typeof window !== "undefined" ? window : globalThis);

/* 短信渠道：阿里云 SendSms（RPC 签名，纯 crypto 实现）。
 * 凭证：secrets.local.json 的 aliyun.sms，或环境变量
 *   ALIYUN_SMS_ACCESS_KEY_ID / ALIYUN_SMS_ACCESS_KEY_SECRET
 * 需要先在阿里云控制台申请签名与模板；模板变量见 tools/sms/aliyun-application.md。
 * 未配置或未开启时返回 not_configured，不会真的发。 */
import crypto from "node:crypto";

function percentEncode(value) {
  return encodeURIComponent(String(value))
    .replace(/\+/g, "%20")
    .replace(/\*/g, "%2A")
    .replace(/%7E/g, "~");
}

function sign(params, accessKeySecret) {
  const canonical = Object.keys(params)
    .sort()
    .map((k) => percentEncode(k) + "=" + percentEncode(params[k]))
    .join("&");
  const stringToSign = "GET&%2F&" + percentEncode(canonical);
  return crypto
    .createHmac("sha1", accessKeySecret + "&")
    .update(stringToSign)
    .digest("base64");
}

export default {
  id: "sms",
  capabilities: ["text"],

  async send(message, ctx) {
    if (ctx.dryRun) return { ok: true, dryRun: true };
    const cfg = ctx.config.channels.sms;
    if (!cfg.enabled) return { ok: false, error: "channel_disabled" };

    const aliyun = (ctx.secrets && ctx.secrets.aliyun && ctx.secrets.aliyun.sms) || {};
    const accessKeyId = aliyun.accessKeyId || process.env.ALIYUN_SMS_ACCESS_KEY_ID || "";
    const accessKeySecret = aliyun.accessKeySecret || process.env.ALIYUN_SMS_ACCESS_KEY_SECRET || "";
    if (!accessKeyId || !accessKeySecret) return { ok: false, error: "sms_not_configured" };
    if (!cfg.signName || !cfg.templateCode) return { ok: false, error: "sms_template_not_configured" };
    if (!message.to) return { ok: false, error: "missing_phone" };

    const params = {
      AccessKeyId: accessKeyId,
      Action: "SendSms",
      Format: "JSON",
      PhoneNumbers: message.to,
      RegionId: cfg.regionId || "cn-hangzhou",
      SignName: cfg.signName,
      SignatureMethod: "HMAC-SHA1",
      SignatureNonce: crypto.randomUUID(),
      SignatureVersion: "1.0",
      TemplateCode: cfg.templateCode,
      TemplateParam: JSON.stringify(message.vars || {}),
      Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
      Version: "2017-05-25",
    };
    params.Signature = sign(params, accessKeySecret);

    const url = "https://dysmsapi.aliyuncs.com/?" +
      Object.keys(params).sort().map((k) => percentEncode(k) + "=" + percentEncode(params[k])).join("&");
    const res = await fetch(url, { method: "GET" });
    const body = await res.json().catch(() => ({}));
    if (body.Code === "OK") return { ok: true, providerId: body.BizId || body.RequestId };
    return { ok: false, error: `${body.Code || res.status}:${body.Message || "unknown"}`, retryable: body.Code === "isv.BUSINESS_LIMIT_CONTROL" };
  },
};

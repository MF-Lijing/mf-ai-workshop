/* 群公告渠道：飞书自建应用 → 群 chat_id。
 * 复用 secrets.local.json 的 feishu 配置（app_id/app_secret/chat_id）。
 * 这是发到我方内部群，不需要数据主体同意，但内容里不要放手机号等敏感信息。 */
export default {
  id: "group",
  capabilities: ["text"],

  async send(message, ctx) {
    if (ctx.dryRun) return { ok: true, dryRun: true };
    if (!ctx.config.channels.group.enabled) return { ok: false, error: "channel_disabled" };

    const cfg = ctx.secrets && ctx.secrets.feishu;
    if (!cfg || !cfg.app_id || !cfg.app_secret) return { ok: false, error: "feishu_not_configured" };

    const tokenRes = await fetch("https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ app_id: cfg.app_id, app_secret: cfg.app_secret }),
    }).then((r) => r.json());
    if (tokenRes.code !== 0) return { ok: false, error: "feishu_token:" + tokenRes.msg };

    const receiveId = message.to || cfg.chat_id || cfg.open_id;
    const idType = cfg.chat_id ? "chat_id" : "open_id";
    const msg = await fetch(
      "https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=" + idType,
      {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: "Bearer " + tokenRes.tenant_access_token },
        body: JSON.stringify({ receive_id: receiveId, msg_type: "text", content: JSON.stringify({ text: message.text }) }),
      }
    ).then((r) => r.json());
    if (msg.code !== 0) return { ok: false, error: "feishu_msg:" + msg.msg };
    return { ok: true, providerId: msg.data && msg.data.message_id };
  },
};

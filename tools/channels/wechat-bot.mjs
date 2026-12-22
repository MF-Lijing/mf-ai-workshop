/* 微信 Bot 转发渠道（断点）。
 *
 * 背景：微信个人群没有官方发消息接口。现有「靖心 · opencode」bot 运行在微信侧，
 * 由它把消息转发到目标群。本适配器只负责把消息投递给 bot 的接收端：
 *   POST <webhook>  {"text": "...", "target": "<群名或 ID>"}
 * bot 那端如何转发由「靖心 · opencode」实现决定；如果接口不是这个形状，
 * 改这里或改 bot 端均可，Dispatcher 不受影响。
 *
 * 默认 disabled，需要在 dispatch.config.json 里配置 webhook 后再启用。
 */
export default {
  id: "wechatBot",
  capabilities: ["text"],

  async send(message, ctx) {
    if (ctx.dryRun) return { ok: true, dryRun: true };
    const cfg = ctx.config.channels.wechatBot || {};
    if (!cfg.enabled) return { ok: false, error: "channel_disabled" };
    if (!cfg.webhook) return { ok: false, error: "wechat_bot_webhook_not_configured" };

    const res = await fetch(cfg.webhook, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: message.text, target: message.to || cfg.target || "" }),
    });
    if (!res.ok) return { ok: false, error: "wechat_bot_http_" + res.status };
    return { ok: true };
  },
};

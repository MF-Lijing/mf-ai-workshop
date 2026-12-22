/* 邮件渠道：SMTP（当前 QQ 邮箱），凭证来自 secrets.local.json。
 * 只负责发送，不读通讯录、不决定发给谁。 */
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

export default {
  id: "email",
  capabilities: ["text", "attachment"],

  async send(message, ctx) {
    if (ctx.dryRun) return { ok: true, dryRun: true };
    if (!ctx.config.channels.email.enabled) return { ok: false, error: "channel_disabled" };

    const mail = ctx.secrets && ctx.secrets.mail;
    if (!mail || !mail.user || !mail.pass) return { ok: false, error: "mail_not_configured" };
    if (!message.to) return { ok: false, error: "missing_email" };

    const nodemailer = require("nodemailer");
    const transporter = nodemailer.createTransport({
      host: mail.host,
      port: mail.port,
      secure: true,
      auth: { user: mail.user, pass: mail.pass },
    });
    const fromName = ctx.config.channels.email.fromName || "校准力·铭方AI";
    const payload = {
      from: `"${fromName}" <${mail.user}>`,
      to: message.to,
      subject: message.subject,
      text: message.text,
    };
    // HTML 版可选：有就带上，没有就退化纯文本（部分客户端对纯文本换行处理很差）。
    if (message.html) payload.html = message.html;
    // 回信归并靠这两个头：带上才能在对方客户端里挂在同一会话下。
    if (message.inReplyTo) payload.inReplyTo = message.inReplyTo;
    if (message.references) payload.references = message.references;

    const info = await transporter.sendMail(payload);
    return { ok: true, providerId: info.messageId };
  },
};

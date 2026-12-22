import test from "node:test";
import assert from "node:assert/strict";

import * as core from "../tools/lib/dispatch-core.mjs";

test("normalizePhone 统一 +86/空格/横线", () => {
  assert.equal(core.normalizePhone("+86 138-0013-8000"), "13800138000");
  assert.equal(core.normalizePhone("8613800138000"), "13800138000");
  assert.equal(core.normalizePhone("13800138000"), "13800138000");
  assert.equal(core.normalizePhone(""), "");
});

test("normalizeEmail 去空格、小写、去 mailto", () => {
  assert.equal(core.normalizeEmail("  Mailto:MF-Lijing@Hotmail.com "), "mf-lijing@hotmail.com");
});

test("groupByPerson 按手机号归并，保留高分记录并合并同意项", () => {
  const rows = [
    { id: "a", phone: "13800138000", email: "old@x.com", total: 50, grade: "B", consent: [] },
    { id: "b", phone: "+86 138 0013 8000", email: "new@x.com", total: 80, grade: "A", consent: [core.CONSENT_TEXT] },
  ];
  const people = core.groupByPerson(rows);
  assert.equal(people.length, 1);
  assert.equal(people[0].grade, "A");
  assert.equal(people[0].email, "new@x.com");
  assert.equal(people[0]._submissions, 2);
  assert.equal(core.consentGiven(people[0]), true);
});

test("同名不同手机号不会被合并", () => {
  const people = core.groupByPerson([
    { id: "a", name: "张三", phone: "13800138000" },
    { id: "b", name: "张三", phone: "13900139000" },
  ]);
  assert.equal(people.length, 2);
});

test("consentGiven 只认同意文案", () => {
  assert.equal(core.consentGiven({ consent: [core.CONSENT_TEXT] }), true);
  assert.equal(core.consentGiven({ consent: ["暂时只想学习观察"] }), false);
  assert.equal(core.consentGiven({}), false);
});

test("needsConsent：群公告不需要，邮件/短信需要", () => {
  const t = { requiresConsent: true };
  assert.equal(core.needsConsent("group", t), false);
  assert.equal(core.needsConsent("email", t), true);
  assert.equal(core.needsConsent("sms", t), true);
  assert.equal(core.needsConsent("sms", { requiresConsent: false }), false);
});

test("renderTemplate 替换变量，未知变量留空", () => {
  const out = core.renderTemplate("你好 {{name}}，{{missing}}！", { name: "李靖" });
  assert.equal(out, "你好 李靖，！");
});

test("parseTemplate 读头部并去引号", () => {
  const t = core.parseTemplate('---\nsubject: "欢迎 {{name}}"\nrequiresConsent: true\nversion: "1.0.0"\n---\n正文');
  assert.equal(t.meta.subject, "欢迎 {{name}}");
  assert.equal(t.meta.requiresConsent, true);
  assert.equal(t.meta.version, "1.0.0");
  assert.equal(t.body, "正文");
});

test("inQuietHours 支持跨午夜区间", () => {
  const quiet = { start: 21, end: 9 };
  assert.equal(core.inQuietHours(new Date("2026-12-06T22:30:00+08:00"), quiet), true);
  assert.equal(core.inQuietHours(new Date("2026-12-06T08:00:00+08:00"), quiet), true);
  assert.equal(core.inQuietHours(new Date("2026-12-06T10:00:00+08:00"), quiet), false);
});

test("dedupeKey 稳定且随版本变化", () => {
  const a = core.dedupeKey("U1", "welcome", "email", "1.0.0");
  const b = core.dedupeKey("U1", "welcome", "email", "1.0.0");
  const c = core.dedupeKey("U1", "welcome", "email", "1.0.1");
  assert.equal(a, b);
  assert.notEqual(a, c);
});

test("isSuppressed 按手机号（含格式差异）与邮箱判断", () => {
  const sup = { phones: ["13800138000"], emails: ["x@y.com"], uids: [] };
  assert.equal(core.isSuppressed({ phone: "+86 138-0013-8000" }, sup), true);
  assert.equal(core.isSuppressed({ email: " X@Y.com " }, sup), true);
  assert.equal(core.isSuppressed({ phone: "13800138000" }, sup), false);
});

test("recentSendCount 只统计 7 天内成功记录", () => {
  const now = new Date("2026-12-06T12:00:00+08:00");
  const rows = [
    { uid: "U1", channel: "email", ok: true, at: "2026-12-05T10:00:00+08:00" },
    { uid: "U1", channel: "email", ok: true, at: "2026-11-20T10:00:00+08:00" },
    { uid: "U1", channel: "sms", ok: true, at: "2026-12-05T10:00:00+08:00" },
    { uid: "U2", channel: "email", ok: true, at: "2026-12-05T10:00:00+08:00" },
  ];
  assert.equal(core.recentSendCount(rows, "U1", "email", now), 1);
});

test("maskContact 脱敏", () => {
  assert.equal(core.maskContact("13800138000", "phone"), "156****1777");
  assert.equal(core.maskContact("mf-lijing@hotmail.com", "email"), "mf***@hotmail.com");
});

test("redactPII 去掉自由文本里的手机号与邮箱", () => {
  const text = "联系我 13800138000 或 a.b@example.com，谢谢";
  assert.equal(core.redactPII(text), "联系我 [手机号] 或 [邮箱]，谢谢");
  assert.equal(core.redactPII("没有敏感信息"), "没有敏感信息");
});

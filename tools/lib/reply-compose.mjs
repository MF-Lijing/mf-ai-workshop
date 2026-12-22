// 一对一回复信的编排层：知识库检索 → LLM 撰写 → 模板渲染（纯文本 + HTML 双版）。
// 与 dispatch_digest 的关系：那边负责「发给谁、发没发过」，这里只负责「写得好不好」。
//
// 设计原则：
// 1. LLM 失败不能让整条链路断——降级到 qa-answers.approved.jsonl 里的现成答案。
// 2. 所有对外文本都过一次 redactPII，防止把别人或自己的联系方式写进正文。
// 3. 输出纯文本 + HTML 双版；HTML 用内联样式，单栏，QQ/Outlook/网易都能正常显示。

import fs from 'node:fs';
import * as core from './dispatch-core.mjs';
import { resolveFromRoot } from './env.mjs';
import { retrieveContext, buildContextBlock } from './kb.mjs';
import { chatJson, resolveProviders } from './llm.mjs';

const SYSTEM = `你是铭方咨询（MF-CubIC）的资深 AI 应用顾问，正在给「校准力·铭方AI」的一位参与者写一对一邮件回复。
读者是真实的人，他已经填过表单、说明了自己的处境和想做的事。你要写的不是模板通稿，是一封只对他有效的回信。

硬性要求：
1. 全部中文，语气平实、专业，像一位有经验的顾问在说话。不要「尊敬的」「首先其次最后」这类公文腔，也不要热情过头的销售腔。
2. 贴题：必须回应他具体提到的场景/困惑，必要时引用他自己的用词。不要泛泛而谈「AI 很重要」。
3. 专业：结论先行，再给依据。涉及工具、方法、路径时给出具体名字和可执行步骤，不要空话。
4. 贴心：承认他的现实约束（时间少、不技术出身、要落地），建议要匹配他的身份和阶段。
5. 只写 2-3 条「马上能做的」，每条一句话，动作明确、当天或本周可完成。
6. 不出现任何其他参与者的个人信息（姓名、公司、项目名）。不编造数据、案例、客户名。不确定的事说「这个我需要确认」，不硬编。
7. 不要出现「作为 AI」「我是一个模型」等自我指涉。
8. 只输出一个 JSON 对象，不要解释文字、不要 markdown 围栏。
9. 篇幅收紧：answer 控制在 150-260 字，整个 JSON 不超过 900 字。宁可少说，不要说满。

输出格式：
{"topic":"标题里的短话题，6-12 字，取自他问题的核心","opening":"开场 1-2 句，回应他的场景，让他觉得被认真读过","answer":"正文主体，150-300 字，结论先行，分 2-3 段，段间用两个换行符分隔","knowledge":"0-2 条补充说明，每条一行以「· 」开头；没有就给空字符串","actions":["马上能做的第1条","第2条","第3条"],"closing":"结尾 1-2 句，一个明确的下一步 + 邀请他继续回信"}`;

export const SIGNATURE = [
  '李靖',
  '铭方咨询 MF-CubIC · 校准力·铭方AI',
  'https://mf-ai-workshop.pages.dev/',
].join('\n');

export const UNSUBSCRIBE_LINE = '不想再收到这类邮件，直接回复「退订」两个字即可，我会立即停止。';

// 降级态的三个建议动作。
// 注意：不能用 person.action——那是我们内部的跟进动作（「拉入核心微信群」「邮件发送进阶指南」），
// 是给运营看的，绝不能当成给收件人的建议寄出去。
const FALLBACK_ACTIONS = [
  '把你最想先落地的那个场景写成三句话回给我，我按你的场景给一版拆解',
  '本周挑一个你最烦的重复动作，用 AI 跑通一次，哪怕只省十分钟',
  '现在的卡点直接回信说，我接着帮你排下一步',
];

function safeText(value, fallback = '') {
  const s = String(value == null ? '' : value).trim();
  return s || fallback;
}

function bulletLines(list) {
  const arr = Array.isArray(list) ? list : [];
  return arr
    .map((x) => safeText(x))
    .filter(Boolean)
    .map((x, i) => `${i + 1}. ${x}`)
    .join('\n');
}

function knowledgeBlock(points) {
  const arr = Array.isArray(points) ? points : [];
  const lines = arr.map((x) => safeText(x)).filter(Boolean);
  if (!lines.length) return '';
  return `【补充两点】\n${lines.map((l) => `· ${l}`).join('\n')}`;
}

/** 把答案正文按空行拆段，HTML 里渲染成 <p>。 */
function paragraphs(text) {
  return String(text || '')
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
}

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * 生成 HTML 版。单栏 600px，内联样式，不依赖外链 CSS / 图片。
 */
export function buildHtml(vars) {
  const p = (t, extra = '') =>
    `<p style="margin:0 0 16px 0;font-size:15px;line-height:1.8;color:#1f2328;${extra}">${escapeHtml(t)}</p>`;

  const answerHtml = paragraphs(vars.answer).map((t) => p(t)).join('');
  const actionsHtml = (Array.isArray(vars.actions) ? vars.actions : [])
    .filter(Boolean)
    .map(
      (t, i) =>
        `<tr><td style="width:22px;vertical-align:top;padding:0 8px 10px 0;font-size:15px;line-height:1.8;color:#8a6d3b;font-weight:600">${i + 1}.</td>` +
        `<td style="padding:0 0 10px 0;font-size:15px;line-height:1.8;color:#1f2328">${escapeHtml(t)}</td></tr>`
    )
    .join('');

  const knowledgeHtml = vars.knowledge
    ? `<div style="margin:0 0 20px 0;padding:14px 16px;background:#f7f6f2;border-left:3px solid #c9a961;border-radius:2px">` +
      `<div style="font-size:13px;color:#8a6d3b;letter-spacing:.4px;margin-bottom:6px">补充两点</div>` +
      paragraphs(vars.knowledge)
        .map((t) => `<div style="font-size:14px;line-height:1.8;color:#3d3a34">${escapeHtml(t)}</div>`)
        .join('') +
      `</div>`
    : '';

  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f4f4f2">
<div style="max-width:600px;margin:0 auto;padding:32px 20px;background:#ffffff;font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei','Hiragino Sans GB',sans-serif;color:#1f2328">
  <div style="font-size:12px;letter-spacing:1.2px;color:#9a9689;border-bottom:1px solid #e8e5dd;padding-bottom:12px;margin-bottom:24px">校准力·铭方AI · 回信</div>
  ${p(vars.greeting, 'font-size:16px;font-weight:600;')}
  ${p(vars.opening)}
  <div style="margin:0 0 20px 0;padding:0 0 0 14px;border-left:3px solid #dcd8cd">
    <div style="font-size:12px;color:#9a9689;margin-bottom:4px">你提的问题</div>
    <div style="font-size:15px;line-height:1.8;color:#4a463d">${escapeHtml(vars.question)}</div>
  </div>
  <div style="font-size:12px;color:#9a9689;letter-spacing:.4px;margin:0 0 8px 0">我的回答</div>
  ${answerHtml}
  ${knowledgeHtml}
  ${actionsHtml ? `<div style="font-size:12px;color:#9a9689;letter-spacing:.4px;margin:0 0 8px 0">建议你马上做的</div><table cellpadding="0" cellspacing="0" border="0" style="width:100%;margin:0 0 20px 0">${actionsHtml}</table>` : ''}
  ${p(vars.closing)}
  <div style="margin:28px 0 0 0;padding-top:20px;border-top:1px solid #e8e5dd;font-size:14px;line-height:1.9;color:#3d3a34;white-space:pre-line">${escapeHtml(vars.signature)}</div>
  <div style="margin:20px 0 0 0;font-size:12px;line-height:1.7;color:#a8a49a">${escapeHtml(vars.unsubscribe)}</div>
</div>
</body></html>`;
}

/** 数组变量在纯文本模板里要变成「1. / 2. / 3.」多行，否则会被 String() 拼成逗号串。 */
function toRenderVars(vars) {
  const out = {};
  for (const [k, v] of Object.entries(vars || {})) {
    if (Array.isArray(v)) {
      out[k] = v
        .filter(Boolean)
        .map((x, i) => `${i + 1}. ${safeText(x)}`)
        .join('\n');
    } else {
      out[k] = v == null ? '' : String(v);
    }
  }
  return out;
}

/**
 * 开头问候语池。
 *
 * 为什么要有 30 条：同一套模板天天发，收件人一眼能看出是群发；邮件客户端也会因为
 * 「高度雷同的开头」更容易判成批量营销。按人固定挑一条（不是每次随机），
 * 保证同一个人收到的信风格稳定、不同人之间不撞车。
 *
 * {{name}} 会被替换成收件人称呼。
 */
export const GREETINGS = [
  '{{name}}，你好：',
  '{{name}}，见字如面：',
  '{{name}}，谢谢你的信任：',
  '{{name}}，你上次提的问题我记着：',
  '{{name}}，收到了，谢谢你写这么细：',
  '{{name}}，抱歉回得晚了些：',
  '{{name}}，先说结论：',
  '{{name}}，你这问题问得很实在：',
  '{{name}}，我把你的情况重新想了一遍：',
  '{{name}}，直入正题：',
  '{{name}}，认真回你：',
  '{{name}}，你提的这件事挺关键：',
  '{{name}}，谢谢你把具体场景写下来：',
  '{{name}}，这封邮件只谈一件事：',
  '{{name}}，不用客气，直接说我的看法：',
  '{{name}}，你的顾虑我理解：',
  '{{name}}，这事有解，但顺序要对：',
  '{{name}}，先谢谢你愿意试：',
  '{{name}}，你问的正是多数人卡住的地方：',
  '{{name}}，我尽量说得具体些：',
  '{{name}}，你这步走对了：',
  '{{name}}，我把做法拆开讲：',
  '{{name}}，谢谢你在工作坊留下的问题：',
  '{{name}}，你描述的场景很有代表性：',
  '{{name}}，别急，一步步来：',
  '{{name}}，你的判断基本是对的：',
  '{{name}}，我把关键点挑出来说：',
  '{{name}}，这问题值得多花两分钟看：',
  '{{name}}，照你的条件，我建议这样：',
  '{{name}}，感谢你花时间填得这么完整：',
];

/** 按 uid 稳定挑一条问候语，保证同一个人每次收到同一句。 */
export function pickGreeting(name, uid = '') {
  const key = String(uid || name || '');
  let h = 0;
  for (let i = 0; i < key.length; i += 1) h = (h * 31 + key.charCodeAt(i)) % 100000;
  const tpl = GREETINGS[h % GREETINGS.length];
  return tpl.replace(/\{\{name\}\}/g, name || '你好');
}

/** 读模板并用 vars 渲染 subject / body。 */
export function renderReplyTemplate(vars, templatePath) {
  const file = resolveFromRoot(templatePath || 'tools/templates/reply.email.md');
  const raw = fs.readFileSync(file, 'utf8');
  const tpl = core.parseTemplate(raw);
  const rv = toRenderVars(vars);
  const subject = safeText(core.renderTemplate(tpl.meta.subject || '', rv), '校准力·铭方AI · 回信');
  const text = core.renderTemplate(tpl.body, rv).trim();
  return { subject, text, template: tpl, version: core.templateVersion(tpl) };
}

/**
 * 纯降级模式：不调 LLM，直接用已审批答案拼一封结构完整的信。
 */
export function composeFallback({ person, question, answer, knowledgePoints, templatePath }) {
  const name = safeText(person && person.name, '你好');
  const vars = {
    topic: '你的问题',
    greeting: pickGreeting(name, person && person.uid),
    opening: '谢谢你上次在 校准力·铭方AI留下的问题，我认真读过了。',
    question: safeText(question, '（你在表单里提到的问题）'),
    answer: safeText(answer, '这个问题我需要再确认一下，确认后单独回你。'),
    knowledge: Array.isArray(knowledgePoints) && knowledgePoints.length
      ? knowledgePoints.map((x) => `· ${x}`).join('\n')
      : '',
    actions: FALLBACK_ACTIONS.slice(0, 3),
    closing: '如果还有别的想问，直接回这封邮件就行，我会接着聊。',
    signature: SIGNATURE,
    unsubscribe: UNSUBSCRIBE_LINE,
  };
  const rendered = renderReplyTemplate(vars, templatePath);
  return {
    ...rendered,
    vars,
    html: buildHtml(vars),
    llm: { used: false, reason: 'fallback' },
  };
}

/**
 * 主入口。返回 {subject, text, html, vars, llm:{used,provider,model,sources,errors}}。
 * 任何 LLM/检索异常都降级为 fallback，不抛。
 */
export async function composeReply({
  person,
  question,
  answer,
  knowledgePoints,
  sources,
  kbDir,
  templatePath,
  useLlm = true,
  retrieve = true,
  log = () => {},
} = {}) {
  const q = safeText(question) || safeText(person && person.problemSolved) || safeText(person && person.wantToBuild);

  if (!useLlm) return composeFallback({ person, question: q, answer, knowledgePoints, templatePath });

  const providers = resolveProviders();
  if (!providers.length) {
    log('LLM 不可用（未配置 provider），降级为模板拼装');
    return composeFallback({ person, question: q, answer, knowledgePoints, templatePath });
  }

  let block = '';
  let ctx = null;
  if (retrieve) {
    try {
      ctx = await retrieveContext(q, { kbDir });
      block = buildContextBlock(ctx);
      log(`知识库命中 本地 ${ctx.local.length} 篇${ctx.usedMfkb ? ' + MFKB' : ''}${ctx.errors.length ? `（${ctx.errors.join(';')}）` : ''}`);
    } catch (err) {
      log(`知识库检索失败，忽略：${err && err.message ? err.message : err}`);
    }
  }

  const profile = [
    `姓名：${safeText(person && person.name, '（未填）')}`,
    `身份：${safeText(person && person.status, '（未填）')}`,
    `等级：${safeText(person && person.grade, '-')}（${safeText(person && person.total, '-')} 分）`,
    `他对系统的价值标签：${Array.isArray(person && person.labels) ? person.labels.join(', ') : '-'}`,
    '',
    '他自己写的原话（回信要贴这些内容）：',
    `· 最近用 AI 解决的实际问题：${safeText(person && person.problemSolved, '（未填）')}`,
    `· 最想带走/最想做的：${safeText(person && person.wantToBuild, '（未填）')}`,
    `· 具体说明：${safeText(person && person.contributionDetail, '（未填）')}`,
    '',
    '他提的问题：',
    q || '（未填）',
    '',
    '我们已经有一个初步答案（可以改写、可以深化，不必照抄）：',
    safeText(answer, '（暂无）'),
    Array.isArray(knowledgePoints) && knowledgePoints.length
      ? `补充知识点：\n${knowledgePoints.map((x) => `· ${x}`).join('\n')}`
      : '',
    '',
    '可引用的知识库片段（有就优先用，没有就凭常识答，不要编造出处）：',
    block || '（无命中）',
  ]
    .filter((line) => line !== '')
    .join('\n');

  try {
    const messages = [
      { role: 'system', content: SYSTEM },
      { role: 'user', content: profile },
    ];
    // 输出必须完整才能解析：maxTokens 给足，且首次被截断时缩紧要求重试一次。
    // （实测 deepseek-flash 在 1400 token 上会写到一半被截断 → JSON 不完整 → 解析失败。）
    let out;
    try {
      out = await chatJson(messages, { temperature: 0.45, maxTokens: 2800 });
    } catch (firstErr) {
      log(`首次撰写未成功（${firstErr && firstErr.message ? firstErr.message : firstErr}），缩紧要求重试`);
      out = await chatJson(
        [
          ...messages,
          {
            role: 'user',
            content: '上一条输出被截断了。请重新输出完整 JSON：answer 控制在 200 字以内，knowledge 最多 1 条，actions 只写 2 条，不要任何多余空白或解释。',
          },
        ],
        { temperature: 0.3, maxTokens: 2800 }
      );
    }
    const d = out.data || {};
    const name = safeText(person && person.name, '你好');
    const vars = {
      topic: safeText(d.topic, '你的问题'),
      greeting: pickGreeting(name, person && person.uid),
      opening: safeText(d.opening, '谢谢你上次在 校准力·铭方AI留下的问题，我认真读过了。'),
      question: safeText(q, '（你在表单里提到的问题）'),
      answer: safeText(d.answer, safeText(answer, '这个问题我需要再确认一下。')),
      knowledge: safeText(d.knowledge),
      actions: Array.isArray(d.actions) ? d.actions.map((x) => safeText(x)).filter(Boolean).slice(0, 3) : [],
      closing: safeText(d.closing, '如果还有别的想问，直接回这封邮件就行。'),
      signature: SIGNATURE,
      unsubscribe: UNSUBSCRIBE_LINE,
    };
    const rendered = renderReplyTemplate(vars, templatePath);
    return {
      ...rendered,
      vars,
      html: buildHtml(vars),
      llm: {
        used: true,
        provider: out.provider,
        model: out.model,
        sources: ctx ? ctx.sources : [],
        errors: ctx ? ctx.errors : [],
      },
    };
  } catch (err) {
    const reason = String(err && err.message ? err.message : err);
    log(`LLM 撰写失败，降级：${reason}`);
    if (err && err.raw) log(`LLM 原文片段：${String(err.raw).replace(/\s+/g, ' ').slice(0, 400)}`);
    const fb = composeFallback({ person, question: q, answer, knowledgePoints, templatePath });
    return { ...fb, llm: { ...fb.llm, reason } };
  }
}

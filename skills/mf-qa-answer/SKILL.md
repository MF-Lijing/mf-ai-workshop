---
name: mf-qa-answer
description: 校准力·铭方AI的问答整理与回复技能。把表单里的问题去重聚类，调用 LLM（DeepSeek-4.1-Flash，失败切 OpenCode free）生成答案草稿，生成人工审核文件，批准后供分发系统发送个人邮件与群汇总。适用于 opencode、Hermes、codex、DSH 等任何能执行 shell 命令的 Agent。
---

# mf-qa-answer

## 何时使用

- 有新的 校准力·铭方AI表单提交，需要整理问题并回复；
- 需要把一批问题去重、生成答案、人工审核、再发送；
- 需要维护 `D:\JingTools\Lijing-Note\MF培训\校准力·铭方AI-题库`。

## 原则

1. **半自动**：生成答案后必须人工审核，`QA_REQUIRE_APPROVAL=true` 时不得跳过。
2. **隐私**：群里只发【问题】和【答案】；姓名、电话、邮箱、公司名、项目名一律不出现。
3. **不臆造**：题库没有依据时标注“通用回答”；置信度低或涉及隐私时 `needsHuman: true`。
4. **可移植**：只依赖 Node.js 18+、文件系统和环境变量，不依赖任何 Agent 专有 API。

## 输入 / 输出

| 文件 | 说明 |
|---|---|
| `data/意向明细.jsonl` | 评分后的表单记录（输入） |
| `data/qa-questions.jsonl` | 每条问题 + `clusterId` + 匿名 `personUid` |
| `data/qa-clusters.jsonl` | 问题簇（代表问法、同义问法、人数） |
| `data/qa-answers.draft.jsonl` | LLM 草稿 |
| `data/qa-review.md` | 人工审核文件（改 `approve: yes`） |
| `data/qa-answers.approved.jsonl` | 批准后的答案，供分发使用 |

## 五步流程

在项目根目录执行（Windows PowerShell / bash 均可）：

```bash
# 1. 提取并聚类
node tools/qa_extract.mjs

# 2. 生成草稿（读取 .config/.env；没有 key 时只能 --dry-run）
node tools/qa_generate.mjs
# 只看提示词、不调用模型：
node tools/qa_generate.mjs --dry-run --limit 1

# 3. 生成审核文件
node tools/qa_review.mjs

# 4. 人工修改 data/qa-review.md：approve: no -> yes，必要时改答案
node tools/qa_approve.mjs

# 5. 分发（由 dispatch 分支负责；只消费 approved 文件）
```

## LLM 配置

`.config/.env`（不要提交、不要部署）：

```ini
DEEPSEEK_API_KEY=...
DEEPSEEK_BASE_URL=https://api.deepseek.com
DEEPSEEK_MODEL=deepseek-4.1-flash
OPENCODE_API_KEY=
OPENCODE_BASE_URL=
OPENCODE_MODEL=
QA_LLM_PROVIDER=deepseek
QA_LLM_FALLBACK=opencode
QA_MAX_TOKENS=1500
QA_TEMPERATURE=0.3
```

脚本会自己读取 `.config/.env`；也可以 `node --env-file=.config/.env ...`。

## 题库格式

一题一个 Markdown 文件，放在 `D:\JingTools\Lijing-Note\MF培训\校准力·铭方AI-题库`，模板见该目录的 `模板.md`。

检索使用标题、同义问法和正文的 bigram 重叠；题库为空时自动退化为通用回答。

## 审核格式

`data/qa-review.md` 每条：

```markdown
## C-xxxxxxxx

- question: ...
- approve: no

```answer
答案正文
```

```knowledge
- 补充知识点
```
```

只解析 `## C-...` 段落、`approve: yes`、`answer` 与 `knowledge` 代码块；其他文字忽略。

## 可移植说明

- 所有状态都在文件里，没有数据库、没有守护进程。
- 不需要 Agent 专有的 skill loader：把本文件当作说明文档，任何 Agent 读完后执行同样的命令即可。
- 输出的 JSONL 可被 Python、Node、Excel 或另一个 Agent 直接消费。
- 如果要注册到某个 Agent 的技能目录，建议用软链接指向本目录，而不是复制。

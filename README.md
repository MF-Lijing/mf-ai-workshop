# 校准力·铭方AI · 共创邀请

铭方咨询（MF-CubIC）「校准力·铭方AI」活动的扫码意向采集系统：访客扫码填写共创邀请表单 → 浏览器端加密提交 → Cloudflare Pages Functions 校验 → D1 存密文 → 本机拉取解密、评分分级（S/A/B/C）→ 生成小结并推送飞书/邮件。

- 线上站点：<https://mf-ai-workshop.pages.dev/>
- 表单页：<https://mf-ai-workshop.pages.dev/apps/visitor/?config=../../config/Idmon_AI/>

## 目录

| 路径 | 说明 |
|---|---|
| `apps/visitor` | 访客表单页（端侧加密、提交） |
| `apps/collector` | 采集/登记端 |
| `runtime/_shared` | 共享前端层（品牌、配置加载、表单渲染、SW） |
| `engine/` | 评分引擎（JS / Python）与加密工具 |
| `functions/api/submit.js` | Pages Function 提交接口（校验、限流、去重） |
| `config/Idmon_AI/` | 活动配置六件套（activity / branding / form / output / roles / scoring）与 logo |
| `db/schema.sql` | D1 表结构 |
| `deploy/` | 构建产物（`tools/build_deploy.py` 生成，随 `git push` 自动部署到 Cloudflare Pages） |
| `tools/` | 拉取/评分/报告/推送/邮件机器人/二维码海报等本机工具 |
| `logo/` | 品牌源文件（drawio / svg / png） |
| `tests/` | node:test 单元测试 |

## 本地常用命令

```powershell
# 生成部署目录
python -X utf8 tools/build_deploy.py --config-dir config/Idmon_AI

# 部署到 Cloudflare Pages（统一走 git push：Pages 已接入 GitHub main，push 后自动构建）
git add -A
git commit -m "更新部署产物"
git push origin main
# 或一条命令：powershell -ExecutionPolicy Bypass -File tools/deploy_push.ps1 -Message "更新部署产物"

# 拉取云端提交 → 解密 → 评分 → 生成小结
校准力·铭方AI一键拉取统计.bat

# 运行测试
node --test tests/
```

## 文档

- [`00-项目决策.md`](00-项目决策.md) — 目标、架构、表单、评分口径
- [`04-部署说明.md`](04-部署说明.md) — 部署与日常操作
- [`05-主动推送与分发系统设计.md`](05-主动推送与分发系统设计.md) — 推送与分发设计

## 不进入仓库的内容

`keys/`（私钥）、`.config/`、`secrets.local.json`、`data/`（解密后的个人信息与运营数据）、`node_modules/`、`wxauto/` 等，见 [`.gitignore`](.gitignore)。线上站点只收到用户的加密数据，私钥仅保存在本机。

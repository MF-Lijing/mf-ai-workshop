# runtime/_shared · 共享前端层

两个应用（访客自填 / 采集员采访式）共用这一层。改这里，两个 app 同时生效。

```
_shared/
  config-loader.js   六件套读取与校验
  branding.js        主题色 / logo / 文案注入
  form-renderer.js   按 form.json 渲染表单、取值、校验
  base.css           基础样式（颜色全部来自 CSS 变量）
```

依赖：`engine/scoring.js`（UMD，`window.SurveyEngine`）。**本层不实现任何评分逻辑。**

---

## 一、加载顺序

```html
<link rel="stylesheet" href="../_shared/base.css">

<script src="../engine/scoring.js"></script>
<script src="../_shared/config-loader.js"></script>
<script src="../_shared/branding.js"></script>
<script src="../_shared/form-renderer.js"></script>
```

四个脚本都是 UMD，同时支持 `<script>` 引入与 `require()`（便于 Node 单测）。

---

## 二、`SurveyConfig`

### `loadInline(map) → Promise<bundle>`

`map` 是已解析好的六份配置：

```js
{
  activity: {}, roles: {}, form: {},
  scoring: {}, output: {}, branding: {}
}
```

预览页用这条路径（配置由构建脚本内联进 HTML，`file://` 下也能工作）。

### `loadFromUrl(baseDir) → Promise<bundle>`

从 `${baseDir}/{activity,roles,form,scoring,output,branding}.json` 读取。上线后的应用用这条路径。

### `validate(bundle) → { ok, errors[], warnings[] }`

镜像 `engine/config.py` 的**拒绝启动级**检查：

| 检查 | 级别 |
|---|---|
| 六个配置文件都存在且是 JSON 对象 | error |
| 每份都有 `schemaVersion` 且受支持（1.0） | error |
| `activity.owner.dataOwner === true` | error |
| `roles.roles.custodian.canReadData === false` | error |
| 每个角色都有一份非空 `permissions`，且不指向未知角色 | error |
| `output.csv.columns` 与 `csv.columnMap` 双向完全对应 | error |
| `form.fields[].key` 唯一 | error |
| 每个字段在 `columnMap` 里有导出去向 | error |
| `scoring.fit.dimensions[].field` / `.customField` 必须存在于表单（含 `customOption.valueKey`） | error |
| `scoring.intent.fields` 的三个键必须存在于表单 | error |
| 既无 `fit.dimensions` 也无 `researchDirection`/`workDirection` 两块 | error |
| `scoring.fit.tiers` / `intent.tiers` 存在 | error |
| 权重之和 ≠ 100、`fitMax`/`intentCap` 缺失、维度没有任何权重与关键词 | warning |
| `sensitivity === "forbidden"` 的字段 | warning（渲染时跳过） |

`ok === false` 时**不要渲染表单**，把 `errors` 展示给配置维护者。

### 其它

- `normalize(map)`：补齐 `form.groups`/`branding.texts` 等结构，避免渲染层到处判空
- `fieldByKey(bundle, key)` / `renderableFields(bundle)`：取字段定义（后者已过滤 `forbidden`）
- `resolveEngineKeys(bundle)`：这份配置要求表单必须输出哪些键（见第四节第 4 条）
- `LEGACY_ENGINE_KEYS`：旧七键，仅作无配置时兜底；`ENGINE_KEYS` 是它的废弃别名

---

## 三、`SurveyBranding.apply(bundle, { root })`

- 往 `:root` 注入 `--brand-primary` / `--brand-accent` / `--brand-on-primary` / `--brand-primary-soft` / `--brand-primary-mist` / `--brand-primary-line` / `--brand-primary-ink` / `--brand-accent-soft` / `--brand-shadow`
- `--brand-on-primary` 由主色亮度自动选白字或深字，保证对比度
- logo：`branding.theme.logo` 非空则渲染 `<img>`；**为空或加载失败**时降级为文字标识（`shortName` / `appName` 前 1–2 字 + 主色圆角块），不会出现破图
- 可选 `branding.theme.partnerLogo`：右上角副标识，未配置则整块隐藏
- 按 `data-brand` 属性填充文本：

| `data-brand` | 取值来源 |
|---|---|
| `appName` | `branding.appName` |
| `shortName` | `branding.shortName` |
| `event` | `branding.event` → 回退 `activity.name` |
| `subtitle` | `branding.texts.subtitle` → 回退 `activity.theme` |
| `description` | `branding.texts.description` → 回退 `activity.description` |
| `company` | `branding.company` |
| `partner` | `branding.partner` |
| `version` | `branding.version`（自动加 `v` 前缀） |
| `activityName` / `activityType` | `activity.name` / `activity.type` |

- 加 `data-brand-hide-empty` 的元素在值为空时会 `hidden`
- `document.title` = `appName — event`

logo 路径按**页面 URL** 解析。建议放在 `config/<活动>/assets/`，页面里写相对路径；若两个 app 与配置不同级，用绝对路径或 CDN 地址。

> 预览页是例外：`tools/build_preview.py` 构建时会把 `theme.logo` / `theme.partnerLogo` 指向的本地图片转成 data URI 内联进 HTML，因此预览页不受路径限制。正式 app 走 `loadFromUrl` 时不会内联，仍需保证路径相对页面正确。

> 预览页是例外：`tools/build_preview.py` 会在构建时把 `theme.logo` / `theme.partnerLogo` 指向的本地图片转成 data URI 内联进 HTML，所以预览页不受上述路径限制。正式 app 走 `loadFromUrl` 时不会内联，仍需保证路径相对页面正确。

---

## 四、`SurveyForm.render(options)`

```js
const form = SurveyForm.render({
  form: bundle.form,
  bundle: bundle,                 // 必传：用来推导「引擎要读哪些字段」
  container: document.querySelector("#formPanel"),
  submitLabel: "试算评分",        // 可选，省略则不渲染提交按钮
  onChange: (values) => {},       // 每次输入（防抖 150ms）
  onSubmit: (values) => {},       // 校验通过后点击提交
  onInvalid: (result) => {}       // 可选，校验失败
});
```

> 只传 `form` 也能渲染，但 `getValues()` 会退化成补齐旧七键；此时配置若改过字段名，评分仍会算 0。**接配置时一定传 `bundle`。**

### 实例方法

| 方法 | 说明 |
|---|---|
| `getValues()` | 当前值，见下方契约 |
| `setValues(patch)` | 回填（会同步 DOM 与单选项） |
| `validate()` | `{ ok, errors: { key: 消息 } }`，同时在字段下方显示错误 |
| `focusFirstError()` | 滚动并聚焦第一个出错的字段 |
| `reset()` | 清空 |
| `engineKeys` | 本表单按配置要保证存在的键（只读副本，调试用） |
| `element` / `fields` / `submitButton` | DOM 引用 |

### `getValues()` 契约（最重要）

```js
{
  unitName: "...", visitorName: "...", phone: "...", email: "...",
  researchType: "自定义", researchCustom: "钕铁硼",
  workType: "使用XRF", workCustom: "",
  expectation: "..."
}
```

规则：

1. 每个 `form.fields[].key` 都会出现在结果里
2. `choice` 字段选了自定义项时，输入框内容写入 **`customOption.valueKey`**（如 `researchCustom`），不写入字段本身的 key
3. `multiChoice` 的值是数组，其它是字符串
4. **配置声明的引擎键一定存在**（缺失补空串）。哪些算引擎键由 `scoring.json` 决定：
   - `fit.dimensions[].field` 与 `.customField`
   - `intent.fields` 的 `expectation` / `email` / `phone`
   - 拿不到配置时回退旧七键 `researchType / researchCustom / workType / workCustom / expectation / email / phone`

> 第 4 条是硬约束，但**键名不写死在代码里**（C 阶段已解耦，详见第五节）。想知道某份配置最终要求哪些键，直接调 `SurveyConfig.resolveEngineKeys(bundle)` 或 `SurveyForm.resolveEngineKeys(bundle)`。

### 支持的字段类型

`text` / `tel` / `email` / `textarea` / `number` / `date` / `choice` / `multiChoice`

`image` / `voice` 类型本轮渲染为“暂未开放录入”的占位块（不崩、不误导）。

`voice: true` 的字段若浏览器支持 Web Speech API，会额外显示语音按钮；不支持则自动隐藏。

`sensitivity`：

- `normal`：正常渲染
- `sensitive`：额外渲染独立同意勾选框，未勾选不通过校验
- `forbidden`：完全不渲染

### 样式钩子

`base.css` 已为以下类名提供完整样式，自定义皮肤只需覆盖变量：

```
.field / .field-label / .field-input / .field-hint / .field-error / .has-error
.choices / .choice / .choice-input / .choice-text / .field-custom
.field-consent / .field-static / .field-voice-row / .voice-btn
.form-group / .form-group-title / .form-group-body / .form-actions / .btn-primary
```

---

## 五、已解决：维度声明式绑定（原「字段名硬编码」技术债）

### 症状（改造前）

| 位置 | 写法 |
|---|---|
| `engine/scoring.js` 的 `score()` | 直接读 `input.researchType` 等七个键 |
| `engine/scoring.py` 的 `score()` | 同上 |
| `config/sample-2026/scoring.json` | 维度名写作 `researchDirection` / `workDirection` |
| `01-配置六件套-Schema.md` | 写作 `dimensions: { researchType: {...} }` |
| `engine/export.py` | 用 `key[:-4] + "Direction"` 猜维度字段名 |

三者不一致。后果：**新客户如果换了字段名（例如把「研究方向」改成「专业领域」），前端照样渲染、用户照样填写，但引擎会静默给出 0 分，且没有任何报错。** 列名一改，CSV 对应列直接空着。

### 现在的契约

`scoring.json` 自己声明「维度 → 哪个表单字段」：

```json
"fit": {
  "dimensions": [
    { "id": "research", "field": "researchType", "customField": "researchCustom",
      "label": "研究方向", "weights": {...}, "customKeywordHits": {...},
      "customValue": "自定义", "customRule": "..." },
    { "id": "work", "field": "workType", "customField": "workCustom",
      "label": "工作方向", "weights": {...} }
  ]
},
"intent": {
  "fields": { "expectation": "expectation", "email": "email", "phone": "phone" }
}
```

- `dimensions` 是**数组**，维度个数不限（第三、第四个匹配维度只要加一项）
- `field` / `customField` 必须真实存在于 `form.fields`（`customField` 可以是某个 choice 字段的 `customOption.valueKey`）
- `intent.fields` 三个键指定意向评分读哪三个字段
- **旧配置不用改**：只有 `fit.researchDirection` / `fit.workDirection` 两块时，`resolve_dimensions()` 会自动合成等价结构

字段名与列名现在都可以随便改，改完只要跑一次校验：

```powershell
python -X utf8 tools\test_config_validation.py                      # 校验 11 项
node tests\engine-keys.test.mjs                                     # 引擎键绑定 9 项
node tests\field-rename.test.mjs ; python -X utf8 tests\field-rename.test.py   # 改名回归 7+7 项
```

### 改动落在哪些文件

| 文件 | 改动 |
|---|---|
| `engine/scoring.py` / `scoring.js` | 新增 `resolve_dimensions()` / `resolve_dimensions()`、`resolve_intent_fields()`；`score()` 遍历维度累加；`csvRow` 走 `columnMap` 反查；`researchLabel`/`workLabel` 变成 `dimensionLabel(input, i)` 的别名 |
| `engine/export.py` | 删除 `_direction_field_keys()` 与 `_direction_label_for()` 两个启发式函数，改读 `scoring.resolve_dimensions()`；`read_csv_records()` 的 payload 键按维度动态组装 |
| `engine/config.py` | 新增第 7 组校验：维度 `field`/`customField`/意向三键必须存在于表单（**含 `customOption.valueKey`**） |
| `runtime/_shared/config-loader.js` | 同上校验（浏览器端），并新增 `resolveEngineKeys(bundle)` |
| `runtime/_shared/form-renderer.js` | `getValues()` 补齐的键改为 `resolveEngineKeys(options.bundle)` 的结果；`render()` 新增可选 `bundle` 参数 |
| `config/sample-2026/scoring.json` | 改写成 `dimensions` 写法（评分结果与旧版逐字段一致） |

> 踩过的坑：`researchCustom` **不是** `form.fields` 里的一项，它是 `researchType` 字段 `customOption.valueKey`。校验时必须把 `customOption.valueKey` 也算进「合法字段集合」，否则会误报「customField 不存在」。

### 回归基线（改动后再动双引擎前必跑）

```powershell
python -X utf8 tools\verify_golden.py --config config\sample-2026 --cases ..\客户调研表\wemins-survey\tests\cases.json
node tools\verify_golden.js --config config\sample-2026 --cases ..\客户调研表\wemins-survey\tests\cases.json --cross config\sample-2026\.golden_python_actual.json
```

期望：Python 11/11、Node 11/11、交叉比对 11/11 一致。

---

## 六、两个 app 怎么接这一层

共享：表单渲染、品牌主题、评分、校验。

| 环节 | 访客自填 | 采集员采访式 |
|---|---|---|
| 配置来源 | `loadFromUrl("/config/xxx")` | 同左，或构建期内联 |
| 采集人 | `roles.collectorMode.fixedCollector` 固定值 | 顶部切换姓名，存本机 |
| 数据落地 | `engine/crypto.js` 加密 → 提交接口 | 本机 IndexedDB，收工导出 CSV |
| 弱网 | 提交失败进离线队列，联网重放 | 本就在本机，不依赖网络 |
| 提交后 | 显示“已提交”，可提示重复 | 直接显示评分卡，继续下一位 |

两者都不需要改 `_shared/`，差异全在各自的壳里（约 300 行）。

---

## 七、`AppShell`（app-shell.js）

两个 app 都会用到的杂活，避免两份抄。UMD，导出 `window.AppShell`。

| 函数 | 用途 |
|---|---|
| `el(tag, attrs, children)` | 建元素，`attrs` 支持 `class` / `text` / `on*` 事件 |
| `clear(node)` | 清空子节点 |
| `mount(container, node)` | 清空后挂载 |
| `toast(msg, opts)` / `dismissToast()` | 顶部提示条，支持 `type: "ok" / "warn" / "error"` 与超时 |
| `stamp(iso)` / `stampCompact(iso)` / `minutesAgo(iso)` | 时间格式化（`2026-10-25 09:55` / `09:55` / `18 分钟前`） |
| `uuid()` | 记录 id（时间戳 + 随机段） |
| `buildRecord(values, { collector, source, activityId })` | 组装记录：`{id, collector, source, activityId, submittedAt, ua, ...表单字段}` |
| `getCollector()` / `setCollector(name)` | 本机记住采集人姓名（localStorage） |
| `readQueue()` / `writeQueue(arr)` / `enqueue(item)` / `dequeue(item)` | 离线待传队列（localStorage `gcs.queue.v1`） |
| `maskPhone(phone)` | `138****8000`，列表与日志用 |
| `download(filename, text, mime)` | Blob 下载，CSV 导出用（记得让 Excel 认 BOM） |
| `isOnline()` / `debounce(fn, ms)` | 网络状态、防抖 |

⚠️ `buildRecord` 只负责**组装**，不负责评分。导出 CSV 前必须自己补算（见下条）。

### CSV 导出的坑

`engine/scoring.js` 的 `csvRow()` 只读记录上**已存在**的 `fitTier / intentTier / priority / rankScore / createdAt`，它不会替你算。所以导出前要：

```js
function enrichRecord(record) {
  var s = SurveyEngine.score(record, rules);
  return Object.assign({}, record, s, { evidence: s.evidence, createdAt: record.submittedAt });
}
// 导出：state.records.map(enrichRecord).map(r => SurveyEngine.csvRow(r, rules))
```

不这么做，CSV 后六列（分档 / 优先级 / 分值 / 依据 / 时间）会**全空**。

---

## 八、Service Worker（离线可用）

三层：

```
sw.js（项目根）                 预缓存清单 + 缓存版本号
runtime/_shared/sw-core.js      通用拦截逻辑，GCS_SW.setup({cache, precache})
runtime/_shared/sw-register.js  页面侧注册（仅 https / localhost）
```

### 为什么 SW 必须放项目根

SW 只能拦截自身 scope 内的请求。`engine/`、`runtime/_shared/`、`config/` 都在 `apps/` 之外，若 `sw.js` 放进 `apps/collector/` 就只有该目录能缓存 —— 外壳能开、脚本 404。根级一个 SW 同时覆盖两个 app。

### 三类缓存策略（sw-core.js）

| 请求 | 策略 |
|---|---|
| 导航（`request.mode === "navigate"`） | 网络优先 → 失败回退缓存（`ignoreSearch: true`）→ 最终兜底 `./apps/collector/` |
| 配置（URL 含 `/config/` 或以 `.json` 结尾） | 网络优先 + 写回缓存，离线回退缓存 |
| 其它同源 GET 静态资源 | 缓存优先 + 后台静默更新（不阻塞本次响应） |

只拦同源 GET；跨域与 POST 一律放行（提交接口不能被缓存吞掉）。

`install` 逐个 `cache.add`（单个 404 不让整体失败）；`activate` 只删 `gcs-` 前缀的旧缓存 + `clients.claim()`；`message` 收到 `SKIP_WAITING` 时 `skipWaiting()`。

### 换客户 / 改代码时必须改

1. `sw.js` 顶部的 `CACHE` 版本号（如 `gcs-sample-2026-v1` → `v2`），否则老客户端永远用旧文件
2. `sw.js` 的 `PRECACHE` 清单：配置目录路径、logo 路径、新增的 JS/CSS
3. `apps/visitor/upload.config.js` 的 `endpoint` 与 `dupSalt`
4. 换展会还要改 `config.js` 侧无——本项目没有，改的是 `branding.json` 的 `event` 与 `activity.json` 的 `time`

### 验证

```bash
node tests/sw-core.test.mjs      # 9 项，覆盖三类策略 + 跨域/非 GET 放行 + activate 只清自己的缓存
```

真机离线验证步骤见 `runtime/preview/README.md` 末节；**Edge headless 在离线时不输出 DOM，不要用它验离线**。

### 已知限制

- SW 只在 https 或 localhost 生效，`file://` 下 `sw-register.js` 静默跳过（仍可在线用，只是不离线）
- 首次访问必须联网完成预缓存，之后才离线可用
- 浏览器清站点数据会一并清掉 IndexedDB 里的采集记录 —— 收工务必先导出 CSV

---

## 九、目录速查

| 想改什么 | 改哪 |
|---|---|
| 客户名 / 主题色 / logo | `config/<活动>/branding.json` |
| 表单字段 | `config/<活动>/form.json`（改完要同步 `output.json` 的 `columnMap`，否则校验拒绝启动） |
| 评分规则 | `config/<活动>/scoring.json`（改完先跑 `tools/verify_golden.py`） |
| 页面结构 | `runtime/preview/_template.html` → 跑 `python tools/build_preview.py` |
| 采集员端行为 | `apps/collector/app.js` |
| 访客端行为 / 提交地址 | `apps/visitor/app.js` / `upload.config.js` |
| 离线缓存范围 | `sw.js` |


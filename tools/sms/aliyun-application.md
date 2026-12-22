# 阿里云短信申请材料（起草）

- 账号：已有（用户）
- 域名：mfoo.com
- 接入点：`dysmsapi.aliyuncs.com`（cn-hangzhou）
- 代码：`tools/channels/sms.mjs`

## 1. 签名（SignName）

优先申请：

1. `铭方咨询`（企业名称，需营业执照）
2. 备选：`mfoo.com`（域名，需域名归属证明）
3. 备选：`校准力·铭方AI`（需公众号/小程序/商标等证明）

控制台：国内消息 → 签名管理 → 添加签名。

## 2. 模板（TemplateCode）

### 2.1 欢迎（营销类，带退订）

```
校准力·铭方AI欢迎你，{{name}}。你的共创邀请已收到，我们会尽快联系。退订回T
```

- 变量：`name`
- 建议类型：营销短信
- 备注：若平台判定为通知类，可改为：
  `【校准力·铭方AI】{{name}}你好，你的共创邀请已收到，我们将尽快与你联系。`

### 2.2 活动通知（通知/营销）

```
{{name}}你好，校准力·铭方AI活动定于{{time}}，地点{{place}}。详情{{url}}
```

- 变量：`name`、`time`、`place`、`url`（变量长度受平台限制，url 可能需改成短链或固定文案）

### 2.3 资料推送（营销类，带退订）

```
{{name}}你好，你关注的资料已整理：{{url}}。退订回T
```

## 3. 申请后需要回填的配置

`tools/dispatch.config.json`：

```json
"sms": {
  "enabled": true,
  "provider": "aliyun",
  "regionId": "cn-hangzhou",
  "signName": "铭方咨询",
  "templateCode": "SMS_xxxxxxxx"
}
```

凭证二选一（不要写进仓库）：

- 环境变量：`ALIYUN_SMS_ACCESS_KEY_ID` / `ALIYUN_SMS_ACCESS_KEY_SECRET`
- 或 `secrets.local.json`：

```json
"aliyun": {
  "sms": { "accessKeyId": "...", "accessKeySecret": "..." }
}
```

## 4. 注意

- 短信模板变量数量与长度由平台限制，先按最小变量申请。
- 营销短信必须含退订方式，并遵守发送时段限制。
- 未配置好之前，`sms.enabled` 保持 `false`，Dispatcher 的 dry-run 不受影响。

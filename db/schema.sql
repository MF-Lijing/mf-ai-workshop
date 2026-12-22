-- D1 schema · 安科慧生 南师大校园行（anko-njnu）
-- 执行方式见 04-部署说明.md「一、D1 建库与绑定」。
-- 原则：submissions 只存密文 + 运维元数据，没有任何明文姓名/手机号/邮箱/样品内容。

CREATE TABLE IF NOT EXISTS submissions (
  id         TEXT PRIMARY KEY,                 -- 客户端生成的 UUID（重试幂等）
  created_at TEXT NOT NULL,                    -- 服务端时间，ISO-8601 UTC
  src        TEXT NOT NULL DEFAULT 'direct',   -- wechat-article / poster / forward / direct
  ua         TEXT NOT NULL DEFAULT '',         -- 截断后的 User-Agent
  dup_key    TEXT,                             -- 手机号指纹（加盐 SHA-256 前 40 位），不是手机号
  tap_key    TEXT,                             -- 手机号+种类+数量指纹，用于 5 分钟重复点击判定
  envelope   TEXT NOT NULL                     -- 完整信封 JSON（AES-GCM 密文 + RSA 包裹密钥）
);

CREATE INDEX IF NOT EXISTS idx_submissions_created
  ON submissions (created_at);

CREATE INDEX IF NOT EXISTS idx_submissions_dup_created
  ON submissions (dup_key, created_at);

CREATE INDEX IF NOT EXISTS idx_submissions_tap_created
  ON submissions (tap_key, created_at);

-- 限流计数器：同 IP 每分钟 ≤6 次。ip_hash 是加盐 SHA-256，不存原始 IP。
CREATE TABLE IF NOT EXISTS rate_limits (
  bucket  TEXT NOT NULL,                       -- 分钟桶（epoch 分钟，字符串）
  ip_hash TEXT NOT NULL,
  count   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket, ip_hash)
);

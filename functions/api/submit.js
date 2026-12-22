/* POST /api/submit —— 接收访客端加密信封，只写密文。
 *
 * 安全边界（按 00-项目决策.md §4.3 / §6）：
 *   - 服务端没有任何私钥，无法读取姓名/手机号/邮箱/样品内容；
 *   - 只在 D1 存：id / created_at / src / ua / dup_key / 完整信封；
 *   - dup_key 是手机号指纹（前端 SHA-256 前 40 位），不是手机号本身；
 *   - 限流用的 IP 也只存加盐 SHA-256，不存原始 IP。
 *
 * 返回约定（前端 apps/visitor/app.js 依赖）：
 *   200 {ok:true, repeat:false}                 新记录
 *   200 {ok:true, repeat:true}                  同手机号此前登记过（多次送样，正常）
 *   200 {ok:true, duplicate:"dup"}              5 分钟内重复点击 / 同 id 重试，未写第二条
 *   400/410/413/415/429/500 {ok:false, error}   拒绝
 */

const ENVELOPE_VERSION = 1;
const ENVELOPE_ALG = "RSA-OAEP-256+A256GCM";
const MAX_BODY_BYTES = 16 * 1024;
const MAX_UA_LENGTH = 512;
const DEFAULT_END = "2026-12-30T23:59:59+08:00";
const DEFAULT_DUP_WINDOW_MINUTES = 5;
const DEFAULT_IP_LIMIT_PER_MINUTE = 6;

// 只接受这几种渠道；未知值统一落 direct，避免脏值污染统计
const VALID_SOURCES = new Set(["wechat-article", "poster", "forward", "direct", "qr"]);

const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const DUP_KEY_RE = /^[a-fA-F0-9]{16,64}$/;
const TS_RE = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}$/;

export async function onRequestGet() {
  return json({ ok: false, error: "method_not_allowed" }, 405, { allow: "POST" });
}

export async function onRequestPost(context) {
  try {
    return await handleSubmit(context);
  } catch (err) {
    // 不把内部错误/堆栈返回给访客，只在日志里留证据
    console.error("submit failed:", err && err.stack ? err.stack : err);
    return json({ ok: false, error: "server_error" }, 500);
  }
}

async function handleSubmit(context) {
  const request = context.request;
  const env = context.env || {};

  if (!env.DB) {
    return json({ ok: false, error: "not_configured" }, 500);
  }

  const now = Date.now();
  const endMs = Date.parse(env.ACTIVITY_END || DEFAULT_END);
  if (Number.isFinite(endMs) && now > endMs) {
    return json({ ok: false, error: "closed" }, 410);
  }

  const contentType = (request.headers.get("content-type") || "").toLowerCase();
  if (contentType.indexOf("application/json") < 0) {
    return json({ ok: false, error: "unsupported_media_type" }, 415);
  }

  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > MAX_BODY_BYTES) {
    return json({ ok: false, error: "payload_too_large" }, 413);
  }

  // IP 限流放在解析之前：脏请求也要计入，别让它打库
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const rate = await checkRateLimit(env, ip, now);
  if (!rate.ok) {
    return json({ ok: false, error: "rate_limited" }, 429, {
      "retry-after": String(rate.retryAfter)
    });
  }

  const raw = await request.text();
  if (byteLength(raw) > MAX_BODY_BYTES) {
    return json({ ok: false, error: "payload_too_large" }, 413);
  }

  let body;
  try {
    body = JSON.parse(raw);
  } catch (err) {
    return json({ ok: false, error: "bad_json" }, 400);
  }

  // 信封结构校验：只认 v1 + AES-256-GCM/RSA-OAEP-256
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return json({ ok: false, error: "bad_envelope", field: "body" }, 400);
  }
  if (Number(body.v) !== ENVELOPE_VERSION) {
    return json({ ok: false, error: "bad_envelope", field: "v" }, 400);
  }
  if (String(body.alg || "") !== ENVELOPE_ALG) {
    return json({ ok: false, error: "bad_envelope", field: "alg" }, 400);
  }
  if (!ID_RE.test(String(body.id || ""))) {
    return json({ ok: false, error: "bad_envelope", field: "id" }, 400);
  }
  if (!base64Length(body.iv, 12, 12)) {
    return json({ ok: false, error: "bad_envelope", field: "iv" }, 400);
  }
  if (!base64Length(body.key, 256, 256)) {
    return json({ ok: false, error: "bad_envelope", field: "key" }, 400);
  }
  // 密文下限 128 字节：挡住「空记录」级的最小信封，同时不误伤正常记录
  if (!base64Length(body.data, 128, 12000)) {
    return json({ ok: false, error: "bad_envelope", field: "data" }, 400);
  }
  if (!TS_RE.test(String(body.ts || ""))) {
    // 兼容旧缓存客户端：ts 只用于运维标注，不参与鉴权；缺失时用服务器时间补齐，不拒绝
    body.ts = new Date(now + 8 * 3600 * 1000).toISOString().replace("T", " ").slice(0, 19);
  }

  const id = String(body.id);
  const src = normalizeSource(body.src);
  const ua = String(body.ua || "").slice(0, MAX_UA_LENGTH);
  const dupKey = DUP_KEY_RE.test(String(body.dupKey || "")) ? String(body.dupKey).toLowerCase() : "";
  // tapKey = 手机号 + 样品种类 + 数量 的指纹：用来识别「5 分钟内重复点击」，
  // 避免把「同一个人紧接着送另一批不同样品」误判成重复点击。
  const tapKey = DUP_KEY_RE.test(String(body.tapKey || "")) ? String(body.tapKey).toLowerCase() : "";
  const createdAt = new Date(now).toISOString();
  const envelope = JSON.stringify(body);

  // 重复点击：优先按 tapKey（精确到种类+数量）；老客户端没有 tapKey 时退回 dupKey
  const clickKey = tapKey || dupKey;
  if (clickKey) {
    const dupWindowMs = positiveInt(env.DUP_WINDOW_MINUTES, DEFAULT_DUP_WINDOW_MINUTES) * 60 * 1000;
    const since = new Date(now - dupWindowMs).toISOString();
    const column = tapKey ? "tap_key" : "dup_key";
    const recent = await env.DB
      .prepare("SELECT id FROM submissions WHERE " + column + " = ? AND created_at >= ? LIMIT 1")
      .bind(clickKey, since)
      .first();
    if (recent) {
      return json({ ok: true, repeat: false, duplicate: "dup" }, 200);
    }
  }

  // 同手机号此前是否登记过：只用于打标，不拦
  let repeat = false;
  if (dupKey) {
    const seen = await env.DB
      .prepare("SELECT COUNT(*) AS n FROM submissions WHERE dup_key = ?")
      .bind(dupKey)
      .first();
    repeat = Number(seen && seen.n) > 0;
  }

  // id 是客户端生成的 UUID：同一条重试时主键冲突，按重复点击处理，不报错
  const inserted = await env.DB
    .prepare(
      "INSERT OR IGNORE INTO submissions (id, created_at, src, ua, dup_key, tap_key, envelope) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?)"
    )
    .bind(id, createdAt, src, ua, dupKey || null, tapKey || null, envelope)
    .run();

  const changes = inserted && inserted.meta ? Number(inserted.meta.changes) : 1;
  if (!changes) {
    return json({ ok: true, repeat: true, duplicate: "dup" }, 200);
  }

  return json({ ok: true, repeat: repeat }, 200);
}

/* ------------------------------------------------------------ 限流 */

async function checkRateLimit(env, ip, now) {
  const limit = positiveInt(env.IP_LIMIT_PER_MINUTE, DEFAULT_IP_LIMIT_PER_MINUTE);
  const minute = Math.floor(now / 60000);
  const bucket = String(minute);
  const salt = String(env.RATE_SALT || "anko-njnu");
  const ipHash = await sha256Hex(salt + "|" + ip);

  const results = await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO rate_limits (bucket, ip_hash, count) VALUES (?, ?, 1) " +
      "ON CONFLICT(bucket, ip_hash) DO UPDATE SET count = count + 1"
    ).bind(bucket, ipHash),
    env.DB.prepare(
      "SELECT count FROM rate_limits WHERE bucket = ? AND ip_hash = ?"
    ).bind(bucket, ipHash)
  ]);

  const row = results && results[1] && results[1].results && results[1].results[0];
  const used = row ? Number(row.count) : 1;
  const secondsLeft = 60 - Math.floor((now % 60000) / 1000);

  return {
    ok: used <= limit,
    retryAfter: used <= limit ? 0 : Math.max(1, secondsLeft)
  };
}

/* ------------------------------------------------------------ 工具 */

function json(payload, status, extraHeaders) {
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff"
  });
  if (extraHeaders) {
    Object.keys(extraHeaders).forEach(function (key) {
      headers.set(key, extraHeaders[key]);
    });
  }
  return new Response(JSON.stringify(payload), { status: status, headers: headers });
}

function byteLength(value) {
  return new TextEncoder().encode(String(value || "")).length;
}

/** base64 字段：字符集合法 + 解码后长度落在 [min, max] */
function base64Length(value, min, max) {
  const text = String(value || "");
  if (!text || !B64_RE.test(text) || text.length % 4 !== 0) return false;
  let size;
  try {
    size = atob(text).length;
  } catch (err) {
    return false;
  }
  return size >= min && size <= max;
}

function normalizeSource(value) {
  const text = String(value || "").trim().toLowerCase();
  return VALID_SOURCES.has(text) ? text : "direct";
}

function positiveInt(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : fallback;
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.prototype.map.call(new Uint8Array(digest), function (byte) {
    return ("0" + byte.toString(16)).slice(-2);
  }).join("");
}

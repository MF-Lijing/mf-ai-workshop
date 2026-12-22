/* 访客端的部署配置。六件套管「采什么、怎么评」，这个文件只管「往哪送」。
 *
 * 部署一份新的访客页时，通常只需要改这个文件里的 endpoint 与 dupSalt。
 * 把这个文件单独拆出来的原因：六件套要跟着活动走（可复用），而服务地址
 * 跟着客户的基础设施走（每家不同），混在一起会让复用变麻烦。 */
window.VISITOR_UPLOAD = {

  /* 提交接口。留空 = 演示模式：记录只进本机 localStorage，不发送任何请求。
   * 本活动与网站同域部署，直接走 Pages Functions。 */
  endpoint: "/api/submit",

  /* 服务端公钥（RSA-OAEP，JWK JSON）。两种给法，取先有值的那个：
   *   1) publicKeyJwk 直接内联（适合构建期内联或手写）
   *   2) publicKeyUrl  由页面 fetch（适合公钥会轮换的部署）
   * 两个都空 = 只能演示模式，正式提交会失败并提示。
   * 私钥 keys/private.pem 只在铭方本机，绝不部署。 */
  publicKeyJwk: {"kty":"RSA","n":"mXGh06mSFHOvuLAqZ9rexff-ol61s-gORjJjKiiJDVfa70OPvANXNAQis3VhpD-vmsuYKUQaBeyAgCcd_rdRAJ62chGA6rABKDKeCpEO3LClfmS5MP6x6jVxHPsVy7ltIVKXMaCbUWPIBtu4JPK8HfJ85sqvyLatbXu9BvsmA0hlgGFh9VD4NuBbu5OlJW351TW9g7824T7ylNqpDLokAWT7sbyma98E7q8BsALaL4dHak3pbNSdhWvK4v04OWkWrtu6zxORvZhYh72CDmFvvvexv0YoWbtCDBrZ25k7NRwBwPy6WfHK4mADnBIqECT5T0r1xODHynlxbK0emjsDoQ","e":"AQAB"},
  publicKeyUrl: "",

  /* 去重盐。同一场活动内保持不变；换活动必须换新盐，否则上一场的拦截会延续过来。
   * dupKey = SHA-256("v1|" + 手机号数字 + "|" + dupSalt) 取前 40 位小写 hex */
  dupSalt: "mf-ai-workshop-2026",

  /* 浏览器本地已提交指纹的上限，超出后丢最旧的。仅用于体验优化，真正的去重靠服务端。 */
  seenLimit: 500
};

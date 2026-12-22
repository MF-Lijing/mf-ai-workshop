/* Service Worker（项目根，scope 为 /）。
 *
 * 为什么放在根而不是各 app 目录：
 *   Service Worker 只能拦截自己 scope 内的请求。engine/、runtime/_shared/、
 *   config/ 都在 apps/ 之外，若把 sw.js 放进 apps/collector/，那些资源根本
 *   无法被缓存，离线时页面外壳能开、脚本却 404。放在根目录，一个 SW 同时
 *   覆盖两个 app，缓存清单也更直观。
 *
 * 改完代码记得改下面的 cache 版本号（v1 → v2），否则老缓存不会被替换。
 */
importScripts("./runtime/_shared/sw-core.js");

GCS_SW.setup({
  cache: "mf-workshop-v12",
  precache: [
    // ---- 采集员端 ----
    "./apps/collector/",
    "./apps/collector/index.html",
    "./apps/collector/app.js",
    "./apps/collector/app.css",
    "./apps/collector/store.js",

    // ---- 访客端 ----
    "./apps/visitor/",
    "./apps/visitor/index.html",
    "./apps/visitor/app.js",
    "./apps/visitor/app.css",
    "./apps/visitor/upload.config.js",

    // ---- 引擎 ----
    "./engine/scoring.js",
    "./engine/crypto.js",

    // ---- 共享层 ----
    "./runtime/_shared/base.css",
    "./runtime/_shared/config-loader.js",
    "./runtime/_shared/branding.js",
    "./runtime/_shared/form-renderer.js",
    "./runtime/_shared/app-shell.js",
    "./runtime/_shared/sw-register.js",

    // ---- 当前活动配置（换客户时改这一段，或改成构建期内联）----
    "./config/Idmon_AI/activity.json",
    "./config/Idmon_AI/roles.json",
    "./config/Idmon_AI/form.json",
    "./config/Idmon_AI/scoring.json",
    "./config/Idmon_AI/output.json",
    "./config/Idmon_AI/branding.json",
    "./config/Idmon_AI/assets/logo.png"
  ]
});

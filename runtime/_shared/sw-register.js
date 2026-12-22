/* 页面侧注册 Service Worker。
 *
 * 两个 app 共用这一份。sw.js 在项目根，从 apps/<app>/ 出发是 ../../sw.js，
 * 用 document.baseURI 计算，避免部署在子路径时写死成 /sw.js 出错。
 *
 * 只在安全上下文注册：https 或 localhost / 127.0.0.1。
 * 用 file:// 直接双击时浏览器不提供 Service Worker，这里静默跳过。
 */
(function () {
  "use strict";

  if (!("serviceWorker" in navigator)) return;

  var host = window.location.hostname;
  var isLocal = host === "localhost" || host === "127.0.0.1" || host === "[::1]";
  var isSecure = window.location.protocol === "https:" || isLocal;
  if (!isSecure) return;

  var swUrl;
  try {
    swUrl = new URL("../../sw.js", document.baseURI).href;
  } catch (err) {
    return;
  }

  function notify(text) {
    if (window.AppShell && AppShell.toast) {
      AppShell.toast(text, "ok", 4000);
    }
  }

  window.addEventListener("load", function () {
    navigator.serviceWorker.register(swUrl).then(function (registration) {
      // 已存在等待中的新版本（上次打开时下载完但没接管）
      if (registration.waiting) {
        notify("有新版本已就绪，刷新页面后生效。");
      }

      registration.addEventListener("updatefound", function () {
        var installing = registration.installing;
        if (!installing) return;
        installing.addEventListener("statechange", function () {
          if (installing.state === "installed" && navigator.serviceWorker.controller) {
            notify("有新版本已就绪，刷新页面后生效。");
            // 通知新 SW 立刻待命，下次刷新即接管，避免用户一直停在旧版本
            if (registration.waiting) {
              registration.waiting.postMessage({ type: "SKIP_WAITING" });
            }
          }
        });
      });
    }).catch(function (err) {
      // 注册失败不影响在线使用，只是没有离线能力
      console.warn("[sw] 注册失败：", err && err.message);
    });
  });

  // 首次安装后 SW 直接 claim，这里提示一次即可，不做自动刷新，避免打断正在填表的人
  var reloaded = false;
  navigator.serviceWorker.addEventListener("controllerchange", function () {
    if (reloaded) return;
    reloaded = true;
  });
})();

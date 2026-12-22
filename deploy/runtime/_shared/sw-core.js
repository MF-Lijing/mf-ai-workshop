/* Service Worker 通用逻辑。由各项目的 sw.js 通过 importScripts 引入后调 setup()。
 *
 * 为什么单独抽一个文件：
 *   我们有两个 app，缓存策略必须一致，但缓存清单不同。把策略放这里，
 *   sw.js 只留一份清单，避免两边逻辑漂移。
 *
 * 缓存策略分三类：
 *   1. 页面导航（navigate）    → 网络优先，失败回退缓存。保证更新能及时生效，
 *                                同时断网也能打开已经访问过的页面。
 *   2. 配置文件（/config/*.json）→ 网络优先，失败回退缓存。配置改了要能立即生效，
 *                                但断网时必须还能用上一次的配置启动。
 *   3. 其它静态资源（js/css/图片）→ 缓存优先 + 后台静默更新。断网秒开，
 *                                联网时下一轮拿到新版本。
 *
 * 只处理同源 GET。跨域请求（比如以后接 CDN）一律不碰，交给浏览器默认行为。
 */
(function (scope) {
  "use strict";

  var CACHE_NAME = "gcs-app-v1";
  var PRECACHE = [];

  function isConfig(url) {
    return url.pathname.indexOf("/config/") >= 0 || /\.json$/i.test(url.pathname);
  }

  /* ------------------------------------------------------ 预缓存 */

  function precache() {
    return caches.open(CACHE_NAME).then(function (cache) {
      // 逐个 add：任何一个 404 都不应该让整个安装失败
      return Promise.all(PRECACHE.map(function (url) {
        return cache.add(new Request(url, { cache: "reload" })).catch(function (err) {
          console.warn("[sw] 预缓存跳过（可能不存在）：" + url, err && err.message);
        });
      }));
    });
  }

  /* ------------------------------------------------------ 策略 */

  function putInCache(request, response) {
    if (!response || !response.ok) return;
    var copy = response.clone();
    caches.open(CACHE_NAME).then(function (cache) {
      cache.put(request, copy).catch(function () { /* 配额或 opaque，忽略 */ });
    });
  }

  function networkFirst(request) {
    return fetch(request).then(function (response) {
      putInCache(request, response);
      return response;
    }).catch(function () {
      return caches.match(request, { ignoreSearch: true }).then(function (cached) {
        if (cached) return cached;
        // 导航请求的最后兜底：任意一个已缓存的页面都比白屏好
        if (request.mode === "navigate") {
          return caches.match("./apps/collector/", { ignoreSearch: true }).then(function (fallback) {
            return fallback || Response.error();
          });
        }
        return Response.error();
      });
    });
  }

  function cacheFirst(request) {
    return caches.match(request, { ignoreSearch: true }).then(function (cached) {
      if (!cached) {
        return fetch(request).then(function (response) {
          putInCache(request, response);
          return response;
        });
      }
      // 后台静默更新，不阻塞本次响应
      fetch(request).then(function (response) {
        putInCache(request, response);
      }).catch(function () { /* 离线，保持缓存版本 */ });
      return cached;
    });
  }

  /* ------------------------------------------------------ 生命周期 */

  scope.GCS_SW = {
    setup: function (options) {
      var opts = options || {};
      CACHE_NAME = opts.cache || "gcs-app-v1";
      PRECACHE = opts.precache || [];

      scope.addEventListener("install", function (event) {
        event.waitUntil(
          precache().then(function () {
            return scope.skipWaiting();
          })
        );
      });

      scope.addEventListener("activate", function (event) {
        event.waitUntil(
          caches.keys().then(function (keys) {
            return Promise.all(keys.filter(function (key) {
              return key !== CACHE_NAME && key.indexOf("gcs-") === 0;
            }).map(function (key) {
              return caches.delete(key);
            }));
          }).then(function () {
            return scope.clients.claim();
          })
        );
      });

      scope.addEventListener("fetch", function (event) {
        var request = event.request;
        if (request.method !== "GET") return;

        var url;
        try {
          url = new URL(request.url);
        } catch (err) {
          return;
        }
        if (url.origin !== scope.location.origin) return;

        if (request.mode === "navigate") {
          event.respondWith(networkFirst(request));
          return;
        }
        if (isConfig(url)) {
          event.respondWith(networkFirst(request));
          return;
        }
        event.respondWith(cacheFirst(request));
      });

      scope.addEventListener("message", function (event) {
        if (event.data && event.data.type === "SKIP_WAITING") {
          scope.skipWaiting();
        }
      });
    },

    /** 供页面在更新就绪时主动触发，让新版本立刻接管 */
    skipWaiting: function () {
      return scope.skipWaiting();
    }
  };
})(self);

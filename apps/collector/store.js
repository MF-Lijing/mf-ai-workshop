/* 采集员端的本机存储：优先 IndexedDB，失败回退 localStorage。
 *
 * 为什么不用 localStorage 一把梭：
 *   一场展会几百条记录，localStorage 每次写都要整串序列化，现场高频操作会卡；
 *   IndexedDB 是增量写入，且容量大得多。但隐私模式 / 老 WebView 可能没有 IDB，
 *   所以保留 localStorage 兜底，保证「至少不会丢数据」。
 *
 * 对外统一暴露 Promise API，调用方不必关心底层是哪一个。 */
(function (global) {
  "use strict";

  var DB_VERSION = 1;
  var STORE = "records";
  var LS_KEY = "gcs.records.fallback.v1";

  function createStore(activityId) {
    var dbName = "gcs-" + (activityId || "default");
    var dbPromise = null;
    var backend = "idb"; // idb | ls

    /* ------------------------------------------------------ IndexedDB */

    function openDb() {
      if (dbPromise) return dbPromise;
      dbPromise = new Promise(function (resolve, reject) {
        if (!global.indexedDB) {
          reject(new Error("no indexedDB"));
          return;
        }

        var settled = false;
        // 某些环境（无头浏览器、隐私模式、被其他标签页阻塞）里 open 的回调可能永远不来，
        // 不设超时会让整个采集页卡死在启动阶段，所以超时即回退 localStorage。
        var timer = setTimeout(function () {
          if (settled) return;
          settled = true;
          dbPromise = null;
          reject(new Error("indexedDB open timeout"));
        }, 2500);

        function settle(fn, value) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          fn(value);
        }

        var request;
        try {
          request = global.indexedDB.open(dbName, DB_VERSION);
        } catch (err) {
          settle(reject, err);
          return;
        }

        request.onupgradeneeded = function (event) {
          var db = event.target.result;
          if (!db.objectStoreNames.contains(STORE)) {
            var store = db.createObjectStore(STORE, { keyPath: "id" });
            store.createIndex("submittedAt", "submittedAt", { unique: false });
          }
        };
        request.onsuccess = function (event) { settle(resolve, event.target.result); };
        request.onerror = function () {
          dbPromise = null;
          settle(reject, request.error || new Error("open failed"));
        };
        request.onblocked = function () {
          dbPromise = null;
          settle(reject, new Error("db blocked"));
        };
      });
      return dbPromise;
    }

    function tx(mode, run) {
      return openDb().then(function (db) {
        return new Promise(function (resolve, reject) {
          var transaction = db.transaction(STORE, mode);
          var store = transaction.objectStore(STORE);
          var result;
          try {
            result = run(store);
          } catch (err) {
            reject(err);
            return;
          }
          transaction.oncomplete = function () { resolve(result && result.__value); };
          transaction.onerror = function () { reject(transaction.error || new Error("tx failed")); };
          transaction.onabort = function () { reject(transaction.error || new Error("tx aborted")); };
        });
      });
    }

    function idbAdd(record) {
      return tx("readwrite", function (store) {
        store.put(record);
        return { __value: record };
      });
    }

    function idbAll() {
      return tx("readonly", function (store) {
        var holder = {};
        store.getAll().onsuccess = function (event) { holder.__value = event.target.result || []; };
        return holder;
      });
    }

    function idbCount() {
      return tx("readonly", function (store) {
        var holder = {};
        store.count().onsuccess = function (event) { holder.__value = event.target.result || 0; };
        return holder;
      });
    }

    function idbRemove(id) {
      return tx("readwrite", function (store) {
        store.delete(id);
        return { __value: true };
      });
    }

    function idbClear() {
      return tx("readwrite", function (store) {
        store.clear();
        return { __value: true };
      });
    }

    /* --------------------------------------------------- localStorage */

    function lsRead() {
      try {
        var raw = global.localStorage.getItem(LS_KEY + ":" + dbName);
        return raw ? JSON.parse(raw) : [];
      } catch (err) {
        return [];
      }
    }

    function lsWrite(list) {
      try {
        global.localStorage.setItem(LS_KEY + ":" + dbName, JSON.stringify(list));
        return true;
      } catch (err) {
        return false;
      }
    }

    function lsAdd(record) {
      var list = lsRead().filter(function (item) { return item.id !== record.id; });
      list.push(record);
      if (!lsWrite(list)) throw new Error("本机存储空间不足，请先导出并清理");
      return record;
    }

    /* ------------------------------------------------------ 统一接口 */

    function withFallback(idbCall, lsCall) {
      if (backend === "ls") return Promise.resolve().then(lsCall);
      return idbCall().catch(function (err) {
        if (backend !== "ls") {
          backend = "ls";
          console.warn("[store] IndexedDB 不可用，已回退 localStorage：", err && err.message);
        }
        return lsCall();
      });
    }

    return {
      backend: function () { return backend; },

      add: function (record) {
        return withFallback(function () { return idbAdd(record); },
          function () { return lsAdd(record); });
      },

      all: function () {
        return withFallback(idbAll, function () {
          return lsRead().sort(function (a, b) {
            return String(a.submittedAt).localeCompare(String(b.submittedAt));
          });
        }).then(function (list) {
          return (list || []).sort(function (a, b) {
            return String(a.submittedAt).localeCompare(String(b.submittedAt));
          });
        });
      },

      count: function () {
        return withFallback(idbCount, function () { return lsRead().length; });
      },

      remove: function (id) {
        return withFallback(function () { return idbRemove(id); }, function () {
          lsWrite(lsRead().filter(function (item) { return item.id !== id; }));
          return true;
        });
      },

      clear: function () {
        return withFallback(idbClear, function () { lsWrite([]); return true; });
      }
    };
  }

  global.CollectorStore = { create: createStore };
})(typeof window !== "undefined" ? window : globalThis);

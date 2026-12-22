/* 两个 app（访客自填 / 采集员采访式）共用的壳内核。
 *
 * 这里只放「两边一定一样」的东西：DOM 工具、提示条、记录构造、采集人身份、
 * 下载、手机号脱敏。任何一侧独有的业务（提交到云端 / 存本机 / 导出）都留在
 * 各自的 app.js 里，避免这个文件变成第二个上帝对象。 */
(function (global) {
  "use strict";

  var LS_COLLECTOR = "gcs.collector.v1";
  var LS_QUEUE = "gcs.queue.v1";

  /* ------------------------------------------------------------ DOM */

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function clear(node) {
    while (node && node.firstChild) node.removeChild(node.firstChild);
  }

  function mount(parent, children) {
    clear(parent);
    (children || []).forEach(function (child) {
      if (child) parent.appendChild(child);
    });
    return parent;
  }

  /* ---------------------------------------------------------- 提示条 */

  var toastTimer = null;

  function toast(message, kind, ms) {
    var host = document.getElementById("toastHost");
    if (!host) {
      host = el("div", "toast-host");
      host.id = "toastHost";
      document.body.appendChild(host);
    }
    clear(host);

    var box = el("div", "toast toast-" + (kind || "info"), message);
    host.appendChild(box);

    // 触发进入动画
    requestAnimationFrame(function () {
      box.classList.add("is-in");
    });

    if (toastTimer) clearTimeout(toastTimer);
    if (kind !== "error") {
      toastTimer = setTimeout(function () {
        box.classList.remove("is-in");
        setTimeout(function () { clear(host); }, 200);
      }, ms || 2600);
    }
    return box;
  }

  function dismissToast() {
    var host = document.getElementById("toastHost");
    if (host) clear(host);
    if (toastTimer) clearTimeout(toastTimer);
  }

  /* ------------------------------------------------------------ 时间 */

  function pad(n) {
    return n < 10 ? "0" + n : String(n);
  }

  /** 2026-10-25 14:08:33 —— 与 output.json 的 createdAtPattern 一致 */
  function stamp(date) {
    var d = date || new Date();
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) +
      " " + pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds());
  }

  /** 文件名用的紧凑时间：20261025-1408 */
  function stampCompact(date) {
    var d = date || new Date();
    return "" + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) +
      "-" + pad(d.getHours()) + pad(d.getMinutes());
  }

  function minutesAgo(text) {
    var t = Date.parse(String(text || "").replace(" ", "T"));
    if (!t) return null;
    return Math.max(0, Math.round((Date.now() - t) / 60000));
  }

  /* ------------------------------------------------------------ ID */

  function uuid() {
    if (global.crypto && global.crypto.randomUUID) return global.crypto.randomUUID();
    var bytes = new Uint8Array(16);
    (global.crypto || {}).getRandomValues
      ? global.crypto.getRandomValues(bytes)
      : (function () { for (var i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256); })();
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    var hex = [];
    for (var i = 0; i < 16; i++) {
      hex.push((bytes[i] + 0x100).toString(16).slice(1));
      if (i === 3 || i === 5 || i === 7 || i === 9) hex.push("-");
    }
    return hex.join("");
  }

  /* -------------------------------------------------------- 记录构造 */

  /**
   * 把表单值 + 上下文拼成一条完整记录。
   * 字段名刻意与 engine/scoring.js 的约定保持一致，导出时不再二次映射。
   */
  function buildRecord(values, context) {
    var ctx = context || {};
    var now = new Date();
    var record = {
      id: uuid(),
      collector: ctx.collector || "",
      source: ctx.source || "staff",
      activityId: ctx.activityId || "",
      submittedAt: stamp(now),
      ua: (global.navigator && global.navigator.userAgent) || ""
    };

    var keys = Object.keys(values || {});
    for (var i = 0; i < keys.length; i++) {
      var key = keys[i];
      var value = values[key];
      record[key] = Array.isArray(value) ? value.slice() : value;
    }
    return record;
  }

  /* ------------------------------------------------------ 采集人身份 */

  function getCollector() {
    try {
      return global.localStorage.getItem(LS_COLLECTOR) || "";
    } catch (err) {
      return "";
    }
  }

  function setCollector(name) {
    try {
      global.localStorage.setItem(LS_COLLECTOR, String(name || ""));
    } catch (err) {
      /* 隐私模式下写不进去，不影响本次使用 */
    }
  }

  /* ------------------------------------------------------ 离线队列 */

  function readQueue() {
    try {
      var raw = global.localStorage.getItem(LS_QUEUE);
      return raw ? JSON.parse(raw) : [];
    } catch (err) {
      return [];
    }
  }

  function writeQueue(list) {
    try {
      global.localStorage.setItem(LS_QUEUE, JSON.stringify(list || []));
    } catch (err) {
      /* 配额满了就算了，调用方会提示 */
    }
    return list || [];
  }

  function enqueue(item) {
    var list = readQueue();
    list.push(item);
    return writeQueue(list);
  }

  function dequeue(id) {
    var list = readQueue().filter(function (item) { return item.id !== id; });
    return writeQueue(list);
  }

  /* ------------------------------------------------------------ 杂项 */

  function maskPhone(value) {
    var digits = String(value || "").replace(/\D/g, "");
    if (digits.length >= 11) return digits.slice(0, 3) + "****" + digits.slice(-4);
    return digits || "—";
  }

  function download(filename, text, mime) {
    var blob = new Blob(["\ufeff", text], { type: (mime || "text/csv") + ";charset=utf-8" });
    var url = URL.createObjectURL(blob);
    var link = el("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    setTimeout(function () {
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
    }, 400);
  }

  function isOnline() {
    return global.navigator ? global.navigator.onLine !== false : true;
  }

  function debounce(fn, wait) {
    var timer = null;
    return function () {
      var args = arguments;
      var self = this;
      if (timer) clearTimeout(timer);
      timer = setTimeout(function () { fn.apply(self, args); }, wait);
    };
  }

  global.AppShell = {
    el: el,
    clear: clear,
    mount: mount,
    toast: toast,
    dismissToast: dismissToast,
    stamp: stamp,
    stampCompact: stampCompact,
    minutesAgo: minutesAgo,
    uuid: uuid,
    buildRecord: buildRecord,
    getCollector: getCollector,
    setCollector: setCollector,
    readQueue: readQueue,
    writeQueue: writeQueue,
    enqueue: enqueue,
    dequeue: dequeue,
    maskPhone: maskPhone,
    download: download,
    isOnline: isOnline,
    debounce: debounce
  };
})(typeof window !== "undefined" ? window : globalThis);

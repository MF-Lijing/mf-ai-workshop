/* 访客自填端主逻辑。
 *
 * 与采集员端的区别：记录不在本机留存，加密后送出去；采集人由配置固定；
 * 提交后给访客一个明确结果页（成功 / 已参加过 / 暂存待上传 / 失败）。 */
(function () {
  "use strict";

  var el = AppShell.el;
  var params = new URLSearchParams(window.location.search);
  var CONFIG_DIR = params.get("config") || "../../config/sample-2026/";
  var UPLOAD = window.VISITOR_UPLOAD || {};
  var SEEN_KEY = "gcs.visitor.seen.v1";

  var state = {
    bundle: null,
    form: null,
    publicKeyJwk: null,
    demo: !UPLOAD.endpoint
  };

  var dom = {
    configPanel: document.getElementById("configPanel"),
    formPanel: document.getElementById("formPanel"),
    demoBanner: document.getElementById("demoBanner"),
    queueBanner: document.getElementById("queueBanner"),
    viewForm: document.getElementById("viewForm"),
    viewResult: document.getElementById("viewResult"),
    resultMark: document.getElementById("resultMark"),
    resultTitle: document.getElementById("resultTitle"),
    resultText: document.getElementById("resultText"),
    againBtn: document.getElementById("againBtn")
  };

  /* ------------------------------------------------------- 指纹 */

  function normPhone(value) {
    return String(value || "").replace(/\D/g, "");
  }

  function sha256Hex(text) {
    if (window.crypto && window.crypto.subtle) {
      return window.crypto.subtle
        .digest("SHA-256", new TextEncoder().encode(text))
        .then(function (buffer) {
          return Array.prototype.map.call(new Uint8Array(buffer), function (byte) {
            return ("0" + byte.toString(16)).slice(-2);
          }).join("");
        });
    }
    // 没有 WebCrypto 时返回空，服务端会跳过去重（fail-open），不影响提交
    return Promise.resolve("");
  }

  function dupKeyFor(phone) {
    return sha256Hex("v1|" + normPhone(phone) + "|" + (UPLOAD.dupSalt || ""))
      .then(function (hex) { return hex ? hex.slice(0, 40) : ""; });
  }

  function readSeen() {
    try {
      var raw = window.localStorage.getItem(SEEN_KEY);
      return raw ? JSON.parse(raw) : [];
    } catch (err) {
      return [];
    }
  }

  function markSeen(key) {
    if (!key) return;
    var list = readSeen().filter(function (item) { return item !== key; });
    list.push(key);
    var limit = Number(UPLOAD.seenLimit) || 500;
    if (list.length > limit) list = list.slice(list.length - limit);
    try {
      window.localStorage.setItem(SEEN_KEY, JSON.stringify(list));
    } catch (err) {
      /* 配额满就放弃本地预检，不阻断提交 */
    }
  }

  /* ------------------------------------------------------- 视图 */

  function showView(name) {
    dom.viewForm.classList.toggle("is-active", name === "form");
    dom.viewForm.hidden = name !== "form";
    dom.viewResult.classList.toggle("is-active", name === "result");
    dom.viewResult.hidden = name !== "result";
    window.scrollTo(0, 0);
  }

  var RESULTS = {
    done: {
      mark: "✓",
      title: "已提交",
      text: "感谢参与。如需进一步沟通，请与现场工作人员联系；如您不在现场，请邮件联系 👉 MF-Lijing@Hotmail.com"
    },
    queued: {
      mark: "✓",
      title: "已记录",
      text: "当前网络不稳定，您的信息已暂存在本机，联网后会自动上传。"
    },
    dup: {
      mark: "i",
      title: "您已登记过",
      text: "这条信息之前已经提交过了，无需重复填写。如有新的需求，请联系现场工作人员。"
    },
    failed: {
      mark: "!",
      title: "提交未成功",
      text: "网络似乎有问题，请稍后重试，或联系现场工作人员帮您登记。"
    },
    invalidKey: {
      mark: "!",
      title: "暂时无法提交",
      text: "登记服务尚未配置完整，请联系现场工作人员。"
    },
    unsupported: {
      mark: "!",
      title: "请在浏览器中打开",
      text: "当前微信内置浏览器不支持加密提交。请点右上角「…」，选择「在浏览器打开」后重新填写；已填内容不会上传。"
    }
  };

  function showResult(kind, extra) {
    var preset = RESULTS[kind] || RESULTS.failed;
    dom.resultMark.textContent = preset.mark;
    dom.resultMark.className = "result-mark kind-" + kind;
    dom.resultTitle.textContent = preset.title;
    dom.resultText.textContent = extra || preset.text;
    showView("result");
  }

  /* ------------------------------------------------------- 提交 */

  function postEnvelope(envelope) {
    return fetch(UPLOAD.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(envelope)
    }).then(function (response) {
      return response.json().catch(function () { return {}; }).then(function (body) {
        return { status: response.status, body: body };
      });
    });
  }

  /** 访客端没有采集人概念，记录归属取配置里的固定值。
   *  取值顺序：collectorMode.fixedCollector → collectorMode.defaultName → activity.owner.name。
   *  sample-2026 只配了 defaultName，所以不能只读 fixedCollector，否则导出时「采集人」列会空。 */
  function resolveVisitorCollector(bundle) {
    var mode = (bundle.roles && bundle.roles.collectorMode) || {};
    if (mode.fixedCollector) return mode.fixedCollector;
    if (mode.defaultName) return mode.defaultName;
    var owner = (bundle.activity && bundle.activity.owner) || {};
    return owner.name || "";
  }

  /** 服务端只存密文，但需要少量明文字段做运维与打标：
   *  id / src / ts / ua / dupKey（手机号指纹）。缺 ts 会被服务端直接 400。 */
  function decorateEnvelope(envelope, record, dupKey) {
    envelope.id = record.id;
    envelope.src = record.source || "qr";
    envelope.ts = record.submittedAt || AppShell.stamp(new Date());
    envelope.ua = record.ua || "";
    if (dupKey) envelope.dupKey = dupKey;
    return envelope;
  }

  function submit(values) {
    var record = AppShell.buildRecord(values, {
      collector: resolveVisitorCollector(state.bundle),
      source: "qr",
      activityId: state.bundle.activity.id
    });

    return dupKeyFor(values.phone).then(function (dupKey) {
      if (dupKey && readSeen().indexOf(dupKey) >= 0) {
        showResult("dup");
        return null;
      }

      if (state.demo) {
        // 演示模式：只留一份本机副本，方便开发时核对字段
        try {
          var local = JSON.parse(window.localStorage.getItem("gcs.visitor.demo.v1") || "[]");
          local.push(record);
          window.localStorage.setItem("gcs.visitor.demo.v1", JSON.stringify(local.slice(-200)));
        } catch (err) { /* 忽略 */ }
        if (dupKey) markSeen(dupKey);
        showResult("done", "演示模式：这条记录只保存在本机浏览器，没有上传。");
        return null;
      }

      if (!state.publicKeyJwk) {
        showResult("invalidKey");
        return null;
      }

      return SurveyCrypto.seal(record, state.publicKeyJwk).then(function (envelope) {
        decorateEnvelope(envelope, record, dupKey);

        if (!AppShell.isOnline()) {
          AppShell.enqueue({
            id: envelope.id,
            envelope: envelope,
            dupKey: dupKey,
            at: AppShell.stamp()
          });
          if (dupKey) markSeen(dupKey);
          renderQueueBanner();
          showResult("queued");
          return null;
        }

        return postEnvelope(envelope).then(function (result) {
          var body = result.body || {};

          if (body.duplicate === "dup") {
            if (dupKey) markSeen(dupKey);
            showResult("dup");
            return null;
          }

          if (result.status >= 200 && result.status < 300 && body.ok === true) {
            if (dupKey) markSeen(dupKey);
            showResult("done");
            return null;
          }

          // 服务端明确拒绝且不是重复，当作失败但保留在本机队列，避免白填一次
          AppShell.enqueue({ id: envelope.id, envelope: envelope, dupKey: dupKey, at: AppShell.stamp() });
          renderQueueBanner();
          var reason = body.error
            ? "（" + body.error + (body.field ? "：" + body.field : "") + "）"
            : "（HTTP " + result.status + "）";
          showResult("failed", "提交没有成功" + reason + "，信息已暂存在本机，联网后会自动重试。");
          return null;
        });
      }).catch(function (err) {
        // 加密或网络异常都先入队，绝不丢访客填的内容
        AppShell.enqueue({
          id: record.id,
          pendingRecord: record,
          dupKey: dupKey,
          at: AppShell.stamp()
        });
        renderQueueBanner();
        if (window.SurveyCrypto && !SurveyCrypto.available()) {
          showResult("unsupported");
        } else {
          showResult("queued", "信息已暂存在本机，联网后会自动重试。");
        }
        return null;
      });
    });
  }

  /* ------------------------------------------------------- 补传队列 */

  function flushQueue() {
    var queue = AppShell.readQueue();
    if (!queue.length || state.demo || !state.publicKeyJwk) return Promise.resolve();

    var item = queue[0];

    function prepare() {
      if (item.envelope) {
        // 旧队列里的信封可能缺 ts/src/ua，补一次再发
        if (!item.envelope.ts) {
          decorateEnvelope(item.envelope, {
            id: item.envelope.id,
            source: "qr",
            submittedAt: AppShell.stamp(new Date()),
            ua: (window.navigator && window.navigator.userAgent) || ""
          }, item.dupKey);
        }
        return Promise.resolve(item.envelope);
      }
      if (!item.pendingRecord) return Promise.resolve(null);
      return SurveyCrypto.seal(item.pendingRecord, state.publicKeyJwk).then(function (envelope) {
        decorateEnvelope(envelope, item.pendingRecord, item.dupKey);
        return envelope;
      });
    }

    return prepare().then(function (envelope) {
      if (!envelope) {
        AppShell.dequeue(item.id);
        return flushQueue();
      }
      return postEnvelope(envelope).then(function (result) {
        var body = result.body || {};
        var ok = (result.status >= 200 && result.status < 300 && body.ok === true) || body.duplicate === "dup";
        if (ok) {
          AppShell.dequeue(item.id);
          return flushQueue();
        }
        return null; // 服务端拒绝，留着下次再试，不死循环
      });
    }).catch(function () {
      return null; // 网络仍未恢复
    });
  }

  function renderQueueBanner() {
    var count = AppShell.readQueue().length;
    dom.queueBanner.hidden = count === 0;
    dom.queueBanner.textContent = count
      ? "本机还有 " + count + " 条待上传，联网后会自动补传。"
      : "";
  }

  /* ------------------------------------------------------- 启动 */

  function showFatal(title, detail) {
    dom.configPanel.innerHTML = "";
    var box = el("div", "config-panel failed");
    box.appendChild(el("h2", null, title));
    var list = el("ul", "config-list");
    list.appendChild(el("li", null, detail));
    box.appendChild(list);
    dom.configPanel.appendChild(box);
  }

  function resolvePublicKey() {
    if (UPLOAD.publicKeyJwk) return Promise.resolve(UPLOAD.publicKeyJwk);
    if (!UPLOAD.publicKeyUrl) return Promise.resolve(null);
    return fetch(UPLOAD.publicKeyUrl)
      .then(function (response) { return response.ok ? response.json() : null; })
      .catch(function () { return null; });
  }

  function boot() {
    if (typeof SurveyConfig === "undefined" || typeof SurveyForm === "undefined") {
      showFatal("运行时脚本未加载", "请确认 runtime/_shared 与 engine/ 目录完整。");
      return;
    }

    dom.demoBanner.hidden = !state.demo;
    renderQueueBanner();

    SurveyConfig.loadFromUrl(CONFIG_DIR).then(function (bundle) {
      var check = SurveyConfig.validate(bundle);
      if (!check.ok) {
        showFatal("配置校验未通过（" + check.errors.length + " 项）", check.errors.join("；"));
        return;
      }

      state.bundle = bundle;
      SurveyBranding.apply(bundle);
      document.title = (bundle.branding.appName || "信息登记");

      return resolvePublicKey().then(function (jwk) {
        state.publicKeyJwk = jwk;

        state.form = SurveyForm.render({
          form: bundle.form,
          bundle: bundle,
          container: dom.formPanel,
          submitLabel: "提交",
          onSubmit: submit
        });

        setView("form");
      });
    }).catch(function (err) {
      showFatal("配置加载失败", (err && err.message ? err.message : String(err)) +
        "（配置目录：" + CONFIG_DIR + "）");
    });

    dom.againBtn.addEventListener("click", function () {
      if (state.form) state.form.reset();
      setView("form");
    });

    window.addEventListener("online", function () {
      flushQueue().then(renderQueueBanner);
    });

    setTimeout(function () {
      flushQueue().then(renderQueueBanner);
    }, 1200);
  }

  function setView(name) {
    showView(name);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();

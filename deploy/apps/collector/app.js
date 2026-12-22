/* 采集员端主逻辑。
 *
 * 与访客端的区别只有三处：记录存本机、采集人可切换、保存后立刻出评分卡。
 * 表单渲染、品牌、评分全部复用 runtime/_shared 与 engine/。 */
(function () {
  "use strict";

  var el = AppShell.el;

  var params = new URLSearchParams(window.location.search);
  var CONFIG_DIR = params.get("config") || "../../config/sample-2026/";

  var state = {
    bundle: null,
    rules: null,
    form: null,
    store: null,
    records: [],
    todayCount: 0
  };

  var dom = {
    configPanel: document.getElementById("configPanel"),
    formPanel: document.getElementById("formPanel"),
    scorePanel: document.getElementById("scorePanel"),
    listPanel: document.getElementById("listPanel"),
    listSummary: document.getElementById("listSummary"),
    counter: document.getElementById("counter"),
    collectorBtn: document.getElementById("collectorBtn"),
    collectorModal: document.getElementById("collectorModal"),
    collectorInput: document.getElementById("collectorInput"),
    collectorConfirm: document.getElementById("collectorConfirm"),
    collectorCancel: document.getElementById("collectorCancel"),
    offlineBanner: document.getElementById("offlineBanner"),
    tabBar: document.getElementById("tabBar"),
    exportBtn: document.getElementById("exportBtn"),
    clearBtn: document.getElementById("clearBtn"),
    nextBtn: document.getElementById("nextBtn")
  };

  /* ------------------------------------------------------- 视图切换 */

  function setView(name) {
    ["form", "score", "list"].forEach(function (key) {
      var section = document.getElementById("view" + key.charAt(0).toUpperCase() + key.slice(1));
      if (section) {
        section.classList.toggle("is-active", key === name);
        section.hidden = key !== name;
      }
    });
    Array.prototype.forEach.call(dom.tabBar.querySelectorAll(".tab"), function (tab) {
      tab.classList.toggle("is-active", tab.getAttribute("data-view") === name ||
        (name === "score" && tab.getAttribute("data-view") === "form"));
    });
    if (name === "list") renderList();
  }

  /* ------------------------------------------------------- 采集人 */

  function refreshCollectorChip() {
    var name = AppShell.getCollector();
    dom.collectorBtn.textContent = name ? "采集人：" + name : "设置采集人";
    dom.collectorBtn.classList.toggle("is-unset", !name);
  }

  function openCollectorModal() {
    dom.collectorInput.value = AppShell.getCollector();
    dom.collectorModal.hidden = false;
    setTimeout(function () { dom.collectorInput.focus(); }, 40);
  }

  function closeCollectorModal() {
    dom.collectorModal.hidden = true;
  }

  function confirmCollector() {
    var name = dom.collectorInput.value.trim();
    if (!name) {
      AppShell.toast("请填写采集人姓名", "error");
      dom.collectorInput.focus();
      return;
    }
    AppShell.setCollector(name);
    refreshCollectorChip();
    closeCollectorModal();
    AppShell.toast("当前采集人：" + name, "ok");
  }

  /* ------------------------------------------------------- 计数 */

  function todayStamp() {
    return AppShell.stamp(new Date()).slice(0, 10);
  }

  function refreshCounter() {
    var today = todayStamp();
    state.todayCount = state.records.filter(function (record) {
      return String(record.submittedAt || "").slice(0, 10) === today;
    }).length;

    dom.counter.innerHTML = "";
    dom.counter.appendChild(el("b", null, String(state.todayCount)));
    dom.counter.appendChild(document.createTextNode(" 条 · 今日"));
  }

  /* ------------------------------------------------------- 评分卡 */

  function renderScore(result) {
    var labels = (state.rules.priority && state.rules.priority.labels) || {};
    var adviceMap = (state.rules.priority && state.rules.priority.followUpAdvice) || {};
    var fitMax = state.rules.fit.fitMax;
    var intentCap = state.rules.intent.intentCap;

    dom.scorePanel.innerHTML = "";
    var card = el("div", "score-card");

    var head = el("div", "score-head");
    var priority = el("div", "score-priority");
    priority.appendChild(el("div", "priority-letter tier-" + String(result.priority).toLowerCase(), result.priority));

    var priorityText = el("div");
    priorityText.appendChild(el("div", "priority-label", labels[result.priority] || result.priority));
    priorityText.appendChild(el("div", "priority-sub", "匹配 " + result.fitTier + " · 意向 " + result.intentTier));
    priority.appendChild(priorityText);
    head.appendChild(priority);

    var rank = el("div", "score-rank");
    rank.appendChild(el("div", "score-rank-value", Number(result.rankScore).toFixed(1)));
    rank.appendChild(el("div", "score-rank-label", "排序分值"));
    head.appendChild(rank);
    card.appendChild(head);

    var meters = el("div", "meters");
    meters.appendChild(buildMeter("匹配度", result.fitScore, fitMax, result.fitTier));
    meters.appendChild(buildMeter("意向度", result.intentScore, intentCap, result.intentTier));
    card.appendChild(meters);

    var evidenceBlock = el("div", "advice");
    evidenceBlock.appendChild(el("div", "section-title", "评分依据"));
    var evidence = el("div", "evidence");
    if (result.evidence && result.evidence.length) {
      result.evidence.forEach(function (text) {
        evidence.appendChild(el("span", "evidence-chip", text));
      });
    } else {
      evidence.appendChild(el("span", "evidence-empty", "暂无评分依据"));
    }
    evidenceBlock.appendChild(evidence);
    card.appendChild(evidenceBlock);

    var advice = adviceMap[result.priority];
    if (advice) {
      var adviceBlock = el("div", "advice");
      adviceBlock.appendChild(el("div", "section-title", "跟进建议"));
      adviceBlock.appendChild(el("p", "advice-text", advice));
      card.appendChild(adviceBlock);
    }

    dom.scorePanel.appendChild(card);
  }

  function buildMeter(name, score, cap, tier) {
    var wrap = el("div", "meter");
    var head = el("div", "meter-head");
    head.appendChild(el("span", "meter-name", name));

    var value = el("span", "meter-value");
    value.appendChild(el("b", null, String(score)));
    value.appendChild(document.createTextNode(" / " + cap + " · " + tier));
    head.appendChild(value);
    wrap.appendChild(head);

    var bar = el("div", "meter-bar");
    var fill = el("div", "meter-fill tier-" + SurveyEngine.tierClass(tier));
    var percent = cap > 0 ? Math.max(0, Math.min(100, (score / cap) * 100)) : 0;
    fill.style.width = percent + "%";
    bar.appendChild(fill);
    wrap.appendChild(bar);
    return wrap;
  }

  /* ------------------------------------------------------- 保存 */

  function saveRecord(values) {
    var collector = AppShell.getCollector();
    if (!collector) {
      openCollectorModal();
      AppShell.toast("先设置采集人，记录才能归属", "error");
      return Promise.resolve(false);
    }

    var record = AppShell.buildRecord(values, {
      collector: collector,
      source: "staff",
      activityId: state.bundle.activity.id
    });

    return state.store.add(record).then(function () {
      return state.store.all();
    }).then(function (records) {
      state.records = records || [];
      refreshCounter();

      var result = SurveyEngine.score(values, state.rules);
      renderScore(result);
      setView("score");
      return true;
    }).catch(function (err) {
      AppShell.toast("保存失败：" + (err && err.message ? err.message : err), "error");
      return false;
    });
  }

  /* ------------------------------------------------------- 列表 */

  function renderList() {
    var records = state.records.slice().sort(function (a, b) {
      return String(b.submittedAt).localeCompare(String(a.submittedAt));
    });

    AppShell.mount(dom.listSummary, []).textContent = "";
    dom.listSummary.innerHTML = "";
    dom.listSummary.appendChild(document.createTextNode("本机共 "));
    dom.listSummary.appendChild(el("b", null, String(records.length)));
    dom.listSummary.appendChild(document.createTextNode(" 条，今日 "));
    dom.listSummary.appendChild(el("b", null, String(state.todayCount)));
    dom.listSummary.appendChild(document.createTextNode(" 条"));

    dom.listPanel.innerHTML = "";

    if (!records.length) {
      dom.listPanel.appendChild(el("div", "empty-state", "还没有记录。到「采集」页填一份就会出现在这里。"));
      return;
    }

    var list = el("div", "record-list");
    records.slice(0, 200).forEach(function (record) {
      var result = SurveyEngine.score(record, state.rules);
      var item = el("div", "record-item prio-" + result.priority);

      item.appendChild(el("div", "record-name", record.visitorName || "(未填姓名)"));
      item.appendChild(el("div", "record-unit", record.unitName || "(未填单位)"));

      var meta = el("div", "record-meta");
      meta.appendChild(el("span", null, AppShell.maskPhone(record.phone)));
      meta.appendChild(el("span", null, result.fitTier + " / " + result.intentTier));
      meta.appendChild(el("span", null, String(record.submittedAt || "").slice(11, 16)));
      meta.appendChild(el("span", null, record.collector || "—"));
      item.appendChild(meta);

      var score = el("div", "record-score");
      score.appendChild(el("b", null, String(result.priority)));
      score.appendChild(document.createTextNode(Number(result.rankScore).toFixed(1)));
      item.appendChild(score);

      list.appendChild(item);
    });

    dom.listPanel.appendChild(list);

    if (records.length > 200) {
      dom.listPanel.appendChild(el("div", "empty-state", "仅显示最近 200 条，导出可见全部。"));
    }
  }

  /* ------------------------------------------------------- 导出 */

  /** 导出前先算一次分并把结果合并进记录。
   *  engine 的 csvRow() 只读记录上已存在的 fitTier / priority / rankScore 等字段，
   *  它不会自己算分——直接传原始表单记录，后六列会全是空。 */
  function enrichRecord(record) {
    var result = SurveyEngine.score(record, state.rules);
    var copy = {};
    Object.keys(record).forEach(function (key) { copy[key] = record[key]; });
    copy.fitScore = result.fitScore;
    copy.fitTier = result.fitTier;
    copy.intentScore = result.intentScore;
    copy.intentTier = result.intentTier;
    copy.priority = result.priority;
    copy.rankScore = result.rankScore;
    copy.phoneInvalid = result.phoneInvalid;
    copy.evidence = (result.evidence || []).slice();
    copy.createdAt = record.submittedAt || record.createdAt || "";
    return copy;
  }

  function exportCsv() {
    if (!state.records.length) {
      AppShell.toast("还没有记录可导出", "error");
      return;
    }

    var collector = AppShell.getCollector() || "collector";
    var csv;
    try {
      var enriched = state.records.map(enrichRecord);
      csv = SurveyEngine.csvFor(enriched, state.rules);
    } catch (err) {
      AppShell.toast("生成 CSV 失败：" + (err && err.message ? err.message : err), "error");
      return;
    }

    var filename = "CAP_" + collector.replace(/[\\/:*?"<>|\s]/g, "") +
      "_" + AppShell.stampCompact() + ".csv";
    AppShell.download(filename, csv);
    AppShell.toast("已导出 " + state.records.length + " 条：" + filename, "ok", 4000);
  }

  function clearAll() {
    if (!state.records.length) return;
    var ok = window.confirm("确定清空本机 " + state.records.length + " 条记录？\n\n清空后无法恢复，导出过的 CSV 仍然有效。");
    if (!ok) return;

    state.store.clear().then(function () {
      state.records = [];
      refreshCounter();
      renderList();
      AppShell.toast("已清空本机记录", "ok");
    }).catch(function (err) {
      AppShell.toast("清空失败：" + (err && err.message ? err.message : err), "error");
    });
  }

  /* ------------------------------------------------------- 网络提示 */

  function refreshNetworkBanner() {
    dom.offlineBanner.hidden = AppShell.isOnline();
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

  function boot() {
    if (typeof SurveyConfig === "undefined" || typeof SurveyForm === "undefined" ||
        typeof SurveyEngine === "undefined" || typeof SurveyBranding === "undefined") {
      showFatal("运行时脚本未加载", "请确认 runtime/_shared 与 engine/ 目录完整。");
      return;
    }

    SurveyConfig.loadFromUrl(CONFIG_DIR).then(function (bundle) {
      var check = SurveyConfig.validate(bundle);
      if (!check.ok) {
        showFatal("配置校验未通过（" + check.errors.length + " 项）", check.errors.join("；"));
        return;
      }

      state.bundle = bundle;
      state.rules = SurveyEngine.loadScoringConfig(bundle.scoring, bundle.output);
      state.store = CollectorStore.create(bundle.activity.id);

      SurveyBranding.apply(bundle);
      document.title = (bundle.branding.appName || "采集员端") + " · 采集";

      refreshCollectorChip();
      refreshNetworkBanner();
      window.addEventListener("online", refreshNetworkBanner);
      window.addEventListener("offline", refreshNetworkBanner);

      return state.store.all().then(function (records) {
        state.records = records || [];
        refreshCounter();

        state.form = SurveyForm.render({
          form: bundle.form,
          bundle: bundle,
          container: dom.formPanel,
          submitLabel: "保存并评分",
          onSubmit: function (values) {
            return saveRecord(values);
          }
        });

        if (!AppShell.getCollector()) {
          openCollectorModal();
        }

        setView("form");
      });
    }).catch(function (err) {
      showFatal("配置加载失败", (err && err.message ? err.message : String(err)) +
        "（配置目录：" + CONFIG_DIR + "）");
    });

    dom.collectorBtn.addEventListener("click", openCollectorModal);
    dom.collectorConfirm.addEventListener("click", confirmCollector);
    dom.collectorCancel.addEventListener("click", closeCollectorModal);
    dom.collectorInput.addEventListener("keydown", function (event) {
      if (event.key === "Enter") confirmCollector();
      if (event.key === "Escape") closeCollectorModal();
    });

    dom.tabBar.addEventListener("click", function (event) {
      var tab = event.target.closest(".tab");
      if (tab) setView(tab.getAttribute("data-view"));
    });

    dom.nextBtn.addEventListener("click", function () {
      if (state.form) state.form.reset();
      setView("form");
    });

    dom.exportBtn.addEventListener("click", exportCsv);
    dom.clearBtn.addEventListener("click", clearAll);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();

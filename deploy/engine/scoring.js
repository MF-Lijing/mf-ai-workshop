/**
 * 通用评分引擎（JS 端）—— 配置驱动，不含任何权重/关键词/阈值常量。
 *
 * 纯函数，无 DOM / fs 依赖，Node 可直接 require 做单元测试。
 * 输入：由六件套 scoring.json（+ 可选 output.json）规范成的"规则视图"。
 * 行为合同：与 Python 端逐字段一致（黄金用例校验）。
 */
(function (root, factory) {
  if (typeof module !== "undefined" && module.exports) {
    module.exports = factory();
  } else {
    root.SurveyEngine = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var CUSTOM_PREFIX_FALLBACK = "自定义:";

  // 未声明 fit.dimensions 时的回退维度（向后兼容旧配置）。
  // 顺序即维度顺序：第一个是主维度（研究方向），第二个是次维度（工作方向）。
  var DEFAULT_DIMENSIONS = [
    { id: "research", field: "researchType", customField: "researchCustom", label: "研究方向", legacyKey: "researchDirection" },
    { id: "work", field: "workType", customField: "workCustom", label: "工作方向", legacyKey: "workDirection" }
  ];

  // 未声明 intent.fields 时的回退绑定。
  var DEFAULT_INTENT_FIELDS = { expectation: "expectation", email: "email", phone: "phone" };

  // 无 columnMap 时的回退：中文列名 → 语义键。
  var LEGACY_LABEL_KEYS = {
    "采集人": "collector",
    "单位名称": "unitName",
    "姓名": "visitorName",
    "手机号": "phone",
    "邮箱": "email",
    "对产品期待": "expectation",
    "匹配度分档": "fitTier",
    "意向度分档": "intentTier",
    "综合优先级": "priority",
    "排序分值": "rankScore",
    "评分依据": "evidenceText",
    "录入时间": "createdAt"
  };

  // 旧配置里维度列的固定中文名，按维度序号回退
  var LEGACY_DIMENSION_LABELS = ["研究方向", "工作方向"];


  function loadScoringConfig(scoring, output) {
    var csvCfg = (output && output.csv) || {};
    var evidenceCfg = (scoring && scoring.evidence) || {};
    return {
      fit: (scoring && scoring.fit) || {},
      intent: (scoring && scoring.intent) || {},
      priority: (scoring && scoring.priority) || {},
      rank: (scoring && scoring.rank) || {},
      csv: {
        evidenceSeparator: evidenceCfg.separator || csvCfg.evidenceSeparator || "|",
        customPrefix: evidenceCfg.customPrefix || csvCfg.customPrefix || CUSTOM_PREFIX_FALLBACK,
        columns: csvCfg.columns || [],
        columnMap: csvCfg.columnMap || {},
        unknownCollectorPrefix: csvCfg.unknownCollectorPrefix || "u",
        filenamePattern: csvCfg.filenamePattern || "{collector}_{timestamp}.csv",
        timestampPattern: csvCfg.timestampPattern || "yyyyMMdd-HHmm",
        createdAtPattern: csvCfg.createdAtPattern || "yyyy-MM-dd HH:mm:ss"
      }
    };
  }

  function text(value) {
    if (value === null || value === undefined) return "";
    return String(value).trim();
  }

  function containsIgnoreCase(haystack, needle) {
    if (!needle) return false;
    return text(haystack).toLowerCase().indexOf(String(needle).toLowerCase()) !== -1;
  }

  function roundHalfUp(value, digits) {
    var factor = Math.pow(10, digits === undefined ? 1 : digits);
    return Math.round(value * factor) / factor;
  }

  function tierFor(score, tiers) {
    if (!tiers || !tiers.length) throw new Error("scoring 配置缺少分档定义");
    var ordered = tiers.slice().sort(function (a, b) {
      return Number(b.min) - Number(a.min);
    });
    for (var i = 0; i < ordered.length; i += 1) {
      if (score >= Number(ordered[i].min)) return String(ordered[i].tier);
    }
    return String(ordered[ordered.length - 1].tier);
  }

  function directionScore(directionType, directionCustom, spec, prefix) {
    var weights = spec.weights || {};
    if (Object.prototype.hasOwnProperty.call(weights, directionType)) {
      return {
        points: Number(weights[directionType]),
        evidence: [prefix + "命中: " + directionType]
      };
    }

    var customValue = spec.customValue || "自定义";
    if (directionType === customValue) {
      var hits = spec.customKeywordHits || {};
      var best = 0;
      var evidence = [];
      Object.keys(hits).forEach(function (keyword) {
        if (containsIgnoreCase(directionCustom, keyword)) {
          best = Math.max(best, Number(hits[keyword]));
          evidence.push(prefix + "自定义命中: " + keyword);
        }
      });
      return { points: best, evidence: evidence };
    }

    return { points: 0, evidence: [] };
  }

  /**
   * 把 fit 段规范成「维度列表」。
   * 优先声明式 fit.dimensions；没有时才从旧的 researchDirection / workDirection
   * 两块合成，保证老配置继续可用。字段绑定全部来自配置，引擎不假设键名。
   */
  function resolveDimensions(fitCfg) {
    var cfg = fitCfg || {};
    var declared = cfg.dimensions;
    var dims = [];
    if (Array.isArray(declared)) {
      declared.forEach(function (item) {
        if (!item || typeof item !== "object") return;
        var field = text(item.field);
        if (!field) return;
        dims.push({
          id: text(item.id) || field,
          field: field,
          customField: text(item.customField),
          label: text(item.label) || field,
          weights: item.weights || {},
          customKeywordHits: item.customKeywordHits || {},
          customValue: text(item.customValue) || "自定义",
          customRule: text(item.customRule)
        });
      });
    }
    if (dims.length) return dims;

    DEFAULT_DIMENSIONS.forEach(function (spec) {
      var legacy = cfg[spec.legacyKey];
      if (!legacy || typeof legacy !== "object") return;
      dims.push({
        id: spec.id,
        field: spec.field,
        customField: spec.customField,
        label: spec.label,
        weights: legacy.weights || {},
        customKeywordHits: legacy.customKeywordHits || {},
        customValue: text(legacy.customValue) || "自定义",
        customRule: text(legacy.customRule)
      });
    });
    return dims;
  }

  /** 意向度用到的三个字段绑定：expectation / email / phone。 */
  function resolveIntentFields(intentCfg) {
    var binding = {
      expectation: DEFAULT_INTENT_FIELDS.expectation,
      email: DEFAULT_INTENT_FIELDS.email,
      phone: DEFAULT_INTENT_FIELDS.phone
    };
    var declared = (intentCfg || {}).fields;
    if (declared && typeof declared === "object") {
      Object.keys(DEFAULT_INTENT_FIELDS).forEach(function (key) {
        var value = text(declared[key]);
        if (value) binding[key] = value;
      });
    }
    return binding;
  }

  function score(input, rules) {
    var fitCfg = rules.fit;
    var intentCfg = rules.intent;
    var rankCfg = rules.rank;

    var dims = resolveDimensions(fitCfg);
    if (!dims.length) {
      throw new Error("scoring 配置的 fit 段缺少 dimensions，也没有可回退的 researchDirection / workDirection");
    }
    var intentFields = resolveIntentFields(intentCfg);

    var fitPoints = 0;
    var evidence = [];
    dims.forEach(function (dim) {
      var result = directionScore(
        text(input[dim.field]),
        dim.customField ? text(input[dim.customField]) : "",
        dim,
        String(dim.label)
      );
      fitPoints += Number(result.points) || 0;
      evidence = evidence.concat(result.evidence);
    });

    var fitMax = Number(fitCfg.fitMax);
    var fitScore = Math.min(fitPoints, fitMax);
    var fitTier = tierFor(fitScore, fitCfg.tiers);

    var expectation = text(input[intentFields.expectation]);
    var expectationPoints = 0;
    (intentCfg.expectationSignals || []).forEach(function (signal) {
      if (containsIgnoreCase(expectation, signal.word)) {
        expectationPoints += Number(signal.points);
        evidence.push("产品期待包含'" + signal.word + "'");
      }
    });
    expectationPoints = Math.min(expectationPoints, Number(intentCfg.expectationCap));

    if (text(input[intentFields.email])) {
      expectationPoints += Number(intentCfg.emailPoints);
      evidence.push(String(intentCfg.emailEvidence || "已留邮箱"));
    }

    var intentScore = Math.min(expectationPoints, Number(intentCfg.intentCap));
    var intentTier = tierFor(intentScore, intentCfg.tiers);

    var invalidCfg = intentCfg.invalidPhone || {};
    var phoneInvalid = false;
    if (invalidCfg.enabled) {
      var pattern = invalidCfg.pattern || "";
      var phone = text(input[intentFields.phone]);
      if (pattern) {
        phoneInvalid = phone.length === 0 || !new RegExp("^(?:" + pattern + ")$").test(phone);
      } else {
        phoneInvalid = phone.length === 0;
      }
      if (phoneInvalid) {
        intentTier = String(invalidCfg.forceIntentTier);
        evidence.push(String(invalidCfg.evidence));
      }
    }

    var priority = String(rules.priority.matrix[fitTier + "|" + intentTier]);
    if (phoneInvalid) priority = String(invalidCfg.forceMaxPriority);

    var rankScore =
      (fitScore / fitMax) * Number(rankCfg.fitWeight) +
      (intentScore / Number(intentCfg.intentCap)) * Number(rankCfg.intentWeight);
    rankScore = roundHalfUp(rankScore, Number(rankCfg.roundTo || 1));
    rankScore = Math.max(Number(rankCfg.min || 0), Math.min(Number(rankCfg.max || 100), rankScore));

    return {
      fitScore: fitScore,
      fitTier: fitTier,
      intentScore: intentScore,
      intentTier: intentTier,
      priority: priority,
      rankScore: rankScore,
      evidence: evidence,
      phoneInvalid: phoneInvalid
    };
  }

  function directionLabel(directionType, directionCustom, spec, rules) {
    var prefix = String((rules.csv && rules.csv.customPrefix) || CUSTOM_PREFIX_FALLBACK);
    var customValue = String((spec && spec.customValue) || "自定义");
    if (directionType === customValue) {
      var custom = text(directionCustom);
      return custom ? prefix + custom : prefix.replace(/[:：]\s*$/, "");
    }
    return text(directionType);
  }

  /** 第 index 个维度的展示文本（0 = 主维度，1 = 次维度，可继续扩）。 */
  function dimensionLabel(input, index, rules) {
    var dims = resolveDimensions((rules && rules.fit) || {});
    var dim = dims[index];
    if (!dim) return "";
    return directionLabel(
      text(input[dim.field]),
      dim.customField ? text(input[dim.customField]) : "",
      dim,
      rules
    );
  }

  /** 兼容旧名：第一个维度（研究方向）。 */
  function researchLabel(input, rules) {
    return dimensionLabel(input, 0, rules);
  }

  /** 兼容旧名：第二个维度（工作方向）。 */
  function workLabel(input, rules) {
    return dimensionLabel(input, 1, rules);
  }

  function evidenceText(record, rules) {
    var sep = String((rules.csv && rules.csv.evidenceSeparator) || "|");
    return (record.evidence || []).join(sep);
  }

  function escapeCell(value) {
    var cell = value === null || value === undefined ? "" : String(value);
    if (/[",\r\n]/.test(cell)) {
      return '"' + cell.replace(/"/g, '""') + '"';
    }
    return cell;
  }

  function rankText(score) {
    var number = Number(score);
    if (isNaN(number)) return "";
    return number.toFixed(1);
  }

  /** 语义键 → 单元格文本。语义键即 output.json 里 columnMap 的键集合。 */
  function semanticValues(record, rules) {
    var intentFields = resolveIntentFields(rules.intent || {});
    var values = {
      collector: text(record.collector),
      unitName: text(record.unitName),
      visitorName: text(record.visitorName),
      phone: text(record[intentFields.phone]),
      email: text(record[intentFields.email]),
      expectation: text(record[intentFields.expectation]),
      fitTier: text(record.fitTier),
      intentTier: text(record.intentTier),
      priority: text(record.priority),
      rankScore: rankText(record.rankScore),
      evidenceText: evidenceText(record, rules),
      createdAt: text(record.createdAt)
    };
    resolveDimensions(rules.fit || {}).forEach(function (dim, index) {
      values[dim.field] = dimensionLabel(record, index, rules);
    });
    return values;
  }

  /** 列名 → 语义键。优先用 columnMap 反查，缺失时回退旧的固定中文列名。 */
  function labelToKey(rules) {
    var columnMap = (rules.csv && rules.csv.columnMap) || {};
    var mapping = {};
    var hasAny = false;
    Object.keys(columnMap).forEach(function (key) {
      var label = text(columnMap[key]);
      if (!label) return;
      mapping[label] = key;
      hasAny = true;
    });
    if (hasAny) return mapping;
    Object.keys(LEGACY_LABEL_KEYS).forEach(function (label) {
      mapping[label] = LEGACY_LABEL_KEYS[label];
    });
    var dims = resolveDimensions(rules.fit || {});
    LEGACY_DIMENSION_LABELS.forEach(function (label, index) {
      if (index < dims.length) mapping[label] = dims[index].field;
    });
    return mapping;
  }

  /**
   * 把一条评分结果映射成 CSV 行（列顺序严格来自 rules.csv.columns）。
   * 列名 → 语义键来自 output.json 的 columnMap，所以改列名 / 改字段键都不会输出空列。
   */
  function csvRow(record, rules) {
    var values = semanticValues(record, rules);
    var lookup = labelToKey(rules);
    var columns = (rules.csv && rules.csv.columns) || [];
    return columns.map(function (column) {
      var key = lookup[String(column)];
      if (!key) return "";
      return values[key] === undefined ? "" : values[key];
    });
  }

  function csvFor(records, rules) {
    var newline = (rules.csv && rules.csv.newline) || "\r\n";
    var lines = [(rules.csv.columns || []).map(escapeCell).join(",")];
    (records || []).forEach(function (record) {
      lines.push(csvRow(record, rules).map(escapeCell).join(","));
    });
    var bom = rules.csv && rules.csv.bom === false ? "" : "\ufeff";
    return bom + lines.join(newline) + newline;
  }

  function pad(value, size) {
    var out = String(value);
    while (out.length < size) out = "0" + out;
    return out;
  }

  function formatDate(date, pattern) {
    var d = date instanceof Date ? date : new Date(date);
    return String(pattern || "yyyy-MM-dd HH:mm:ss")
      .replace(/yyyy/g, String(d.getFullYear()))
      .replace(/MM/g, pad(d.getMonth() + 1, 2))
      .replace(/dd/g, pad(d.getDate(), 2))
      .replace(/HH/g, pad(d.getHours(), 2))
      .replace(/mm/g, pad(d.getMinutes(), 2))
      .replace(/ss/g, pad(d.getSeconds(), 2));
  }

  function formatCreatedAt(date, rules) {
    return formatDate(date, (rules.csv && rules.csv.createdAtPattern) || "yyyy-MM-dd HH:mm:ss");
  }

  function utf8Bytes(str) {
    var out = [], i, c;
    for (i = 0; i < str.length; i++) {
      c = str.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
        var low = str.charCodeAt(i + 1);
        if (low >= 0xdc00 && low <= 0xdfff) {
          c = 0x10000 + ((c - 0xd800) << 10) + (low - 0xdc00);
          i++;
        }
      }
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
      else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
      else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
    return out;
  }

  function fnv1a32(str) {
    var bytes = utf8Bytes(String(str));
    var value = 0x811c9dc5;
    for (var i = 0; i < bytes.length; i++) {
      value ^= bytes[i];
      value = Math.imul(value, 0x01000193) >>> 0;
    }
    return value >>> 0;
  }

  function collectorCode(name, rules, codes) {
    var raw = text(name) || "未命名";
    codes = codes || {};
    if (Object.prototype.hasOwnProperty.call(codes, raw)) return String(codes[raw]);
    var prefix = (rules && rules.csv && rules.csv.unknownCollectorPrefix) || "u";
    var hex = fnv1a32(raw).toString(16);
    while (hex.length < 8) hex = "0" + hex;
    return prefix + hex;
  }

  function csvFilename(collector, date, rules, codes) {
    var pattern = (rules.csv && rules.csv.filenamePattern) || "{collector}_{timestamp}.csv";
    return pattern
      .replace("{collector}", collectorCode(collector, rules, codes))
      .replace("{timestamp}", formatDate(date || new Date(), (rules.csv && rules.csv.timestampPattern) || "yyyyMMdd-HHmm"));
  }

  function sortRecords(records, rules) {
    var order = (rules.priority && rules.priority.order) || [];
    return (records || []).slice().sort(function (a, b) {
      var ai = order.indexOf(String(a.priority));
      var bi = order.indexOf(String(b.priority));
      if (ai < 0) ai = order.length;
      if (bi < 0) bi = order.length;
      if (ai !== bi) return ai - bi;
      var diff = Number(b.rankScore || 0) - Number(a.rankScore || 0);
      if (Math.abs(diff) > 0.001) return diff;
      return String(b.createdAt || "").localeCompare(String(a.createdAt || ""));
    });
  }

  function tierClass(tier) {
    if (tier === "高") return "high";
    if (tier === "中") return "mid";
    return "low";
  }

  return {
    loadScoringConfig: loadScoringConfig,
    resolveDimensions: resolveDimensions,
    resolveIntentFields: resolveIntentFields,
    containsIgnoreCase: containsIgnoreCase,
    roundHalfUp: roundHalfUp,
    tierFor: tierFor,
    score: score,
    dimensionLabel: dimensionLabel,
    researchLabel: researchLabel,
    workLabel: workLabel,
    semanticValues: semanticValues,
    labelToKey: labelToKey,
    evidenceText: evidenceText,
    csvRow: csvRow,
    csvFor: csvFor,
    formatDate: formatDate,
    formatCreatedAt: formatCreatedAt,
    collectorCode: collectorCode,
    csvFilename: csvFilename,
    sortRecords: sortRecords,
    tierClass: tierClass
  };
});

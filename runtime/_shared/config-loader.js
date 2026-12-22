/* 六件套配置加载与校验（浏览器端）
 *
 * 与 engine/config.py 的"拒绝启动级"检查保持一致，让前端在渲染之前
 * 就能拦下不合格的配置，而不是渲染出一张半成品表单。
 *
 * 两种加载方式：
 *   SurveyConfig.loadInline(map)     配置已解析好（预览页内联，file:// 可用）
 *   SurveyConfig.loadFromUrl(baseDir) 从 HTTP 目录读取六个 json（线上应用）
 *
 * 无依赖，UMD 形式，Node 下也可 require 做单测。
 */
(function (root, factory) {
  if (typeof module !== "undefined" && module.exports) {
    module.exports = factory();
  } else {
    root.SurveyConfig = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var FILES = ["activity", "roles", "form", "scoring", "output", "branding"];
  var SUPPORTED_SCHEMA = ["1.0"];

  /* 历史包袱（C 阶段前）：引擎曾硬编码读这七个键。
   * 现在评分维度由 scoring.json 的 fit.dimensions 声明、意向由 intent.fields 声明，
   * 所以这七键只作为「没有配置可读」时的兜底，不再代表引擎契约。 */
  var LEGACY_ENGINE_KEYS = [
    "researchType", "researchCustom", "workType", "workCustom",
    "expectation", "email", "phone"
  ];

  /* 从配置推导「表单必须输出的键」。
   * 用途：form-renderer 的 getValues() 要保证这些键存在（缺则空串），
   * 否则引擎读不到字段会静默算 0 分。字段名由配置决定，改名不需要改代码。 */
  function resolveEngineKeys(bundle) {
    var keys = [];
    function push(value) {
      var key = text(value);
      if (key && keys.indexOf(key) < 0) keys.push(key);
    }
    var scoringCfg = (isObj(bundle) && isObj(bundle.scoring)) ? bundle.scoring : {};
    var fitCfg = isObj(scoringCfg.fit) ? scoringCfg.fit : {};
    var dims = asArray(fitCfg.dimensions);
    var i;

    for (i = 0; i < dims.length; i += 1) {
      if (!isObj(dims[i])) continue;
      push(dims[i].field);
      push(dims[i].customField);
    }
    // 旧配置：fit.researchDirection / fit.workDirection 两块
    if (!dims.length) {
      push("researchType");
      push("researchCustom");
      push("workType");
      push("workCustom");
    }

    var intentCfg = isObj(scoringCfg.intent) ? scoringCfg.intent : {};
    if (isObj(intentCfg.fields)) {
      Object.keys(intentCfg.fields).forEach(function (semanticKey) {
        push(intentCfg.fields[semanticKey]);
      });
    } else {
      push("expectation");
      push("email");
      push("phone");
    }

    if (!keys.length) LEGACY_ENGINE_KEYS.forEach(push);
    return keys;
  }

  function isObj(value) {
    return !!value && typeof value === "object" && !Array.isArray(value);
  }

  function asArray(value) {
    return Array.isArray(value) ? value : [];
  }

  function text(value) {
    return value === null || value === undefined ? "" : String(value).trim();
  }

  function pick(obj, path, fallback) {
    var cur = obj;
    var parts = String(path || "").split(".");
    for (var i = 0; i < parts.length; i += 1) {
      if (!isObj(cur) && !Array.isArray(cur)) return fallback;
      cur = cur[parts[i]];
      if (cur === undefined || cur === null) return fallback;
    }
    return cur === undefined || cur === null ? fallback : cur;
  }

  /* ---------------------------------------------------------------- 校验 */

  function validate(bundle) {
    var errors = [];
    var warnings = [];

    if (!isObj(bundle)) {
      return { ok: false, errors: ["配置对象为空或格式错误"], warnings: [] };
    }

    // 1. 六件套齐全
    FILES.forEach(function (name) {
      if (!isObj(bundle[name])) {
        errors.push("缺少配置文件：" + name + ".json（或内容不是 JSON 对象）");
      }
    });
    if (errors.length) return { ok: false, errors: errors, warnings: warnings };

    // 2. schemaVersion
    FILES.forEach(function (name) {
      var version = text(bundle[name].schemaVersion);
      if (!version) {
        errors.push(name + ".json 缺少 schemaVersion");
      } else if (SUPPORTED_SCHEMA.indexOf(version) === -1) {
        errors.push(name + ".json 的 schemaVersion「" + version + "」不受支持，当前支持 " + SUPPORTED_SCHEMA.join(" / "));
      }
    });

    // 3. 数据归属
    if (pick(bundle, "activity.owner.dataOwner") !== true) {
      errors.push("activity.json 的 owner.dataOwner 必须为 true（数据所有权归付费委托方）");
    }

    // 4. 托管方硬约束
    if (!isObj(pick(bundle, "roles.roles.custodian", null))) {
      errors.push("roles.json 缺少 roles.custodian 角色（托管方硬约束载体）");
    } else if (pick(bundle, "roles.roles.custodian.canReadData") !== false) {
      errors.push("roles.json 的 roles.custodian.canReadData 必须为 false（托管方不得读取数据）");
    }

    // 5. 权限表完整性
    var permissions = pick(bundle, "roles.permissions", null);
    var roleTable = pick(bundle, "roles.roles", null);
    if (!isObj(permissions)) {
      errors.push("roles.json 缺少 permissions 权限表");
    } else if (isObj(roleTable)) {
      Object.keys(roleTable).forEach(function (roleName) {
        if (!asArray(permissions[roleName]).length) {
          errors.push("角色「" + roleName + "」缺少 permissions 权限表（权限真空）");
        }
      });
      Object.keys(permissions).forEach(function (roleName) {
        if (!isObj(roleTable[roleName])) {
          errors.push("permissions 里有未知角色「" + roleName + "」（配置漂移）");
        }
      });
    }

    // 6. CSV 列与映射必须完全对应
    var columns = asArray(pick(bundle, "output.csv.columns", []));
    var columnMap = pick(bundle, "output.csv.columnMap", null);
    if (!columns.length) {
      errors.push("output.csv.columns 缺失或为空");
    }
    if (!isObj(columnMap) || !Object.keys(columnMap).length) {
      errors.push("output.csv.columnMap 缺失或为空");
    } else {
      var mapped = Object.keys(columnMap).map(function (k) { return text(columnMap[k]); });
      var seen = {};
      var dupes = [];
      mapped.forEach(function (col) {
        if (seen[col]) dupes.push(col);
        seen[col] = true;
      });
      if (dupes.length) {
        errors.push("columnMap 多列映射到同一列：" + dupes.join("、"));
      }
      if (columns.length) {
        var missing = mapped.filter(function (col) { return columns.indexOf(col) === -1; });
        if (missing.length) {
          errors.push("columnMap 引用了 columns 里不存在的列：" + missing.join("、"));
        }
        var orphan = columns.filter(function (col) { return mapped.indexOf(col) === -1; });
        if (orphan.length) {
          errors.push("output.csv.columns 有多余列没有 columnMap 映射：" + orphan.join("、"));
        }
      }
    }

    // 7. 表单字段
    var fields = pick(bundle, "form.fields", null);
    if (!Array.isArray(fields) || !fields.length) {
      errors.push("form.json 缺少 fields 或不是数组");
    } else {
      var keys = {};
      fields.forEach(function (field, index) {
        if (!isObj(field)) {
          errors.push("form.fields[" + index + "] 不是对象");
          return;
        }
        var key = text(field.key);
        if (!key) {
          errors.push("form.fields[" + index + "] 缺少 key");
          return;
        }
        if (keys[key]) errors.push("form.fields 存在重复 key：「" + key + "」");
        keys[key] = true;

        if (field.sensitivity === "forbidden") {
          warnings.push("字段「" + key + "」标记为 forbidden，渲染时会跳过");
          return;
        }
        if (isObj(columnMap) && !Object.prototype.hasOwnProperty.call(columnMap, key)) {
          errors.push("表单字段「" + key + "」在 output.csv.columnMap 里没有导出去向（会丢数据）");
        }
        if (isObj(field.customOption)) {
          if (!text(field.customOption.valueKey)) {
            warnings.push("字段「" + key + "」有 customOption 但缺少 valueKey，自定义内容无处存放");
          }
        }
      });
    }

    // 8. 评分字段绑定：维度与意向字段必须真实存在于 form.fields
    //    防的是最隐蔽的一类配错：字段改名后引擎静默得 0 分，界面上毫无提示。
    var scoringFit = pick(bundle, "scoring.fit", null) || {};
    var scoringIntent = pick(bundle, "scoring.intent", null) || {};
    var fieldKeySet = {};
    if (Array.isArray(fields)) {
      fields.forEach(function (f) {
        if (!isObj(f)) return;
        if (text(f.key)) fieldKeySet[text(f.key)] = true;
        // customOption.valueKey 不是独立字段，但同样是合法的数据来源
        if (isObj(f.customOption) && text(f.customOption.valueKey)) {
          fieldKeySet[text(f.customOption.valueKey)] = true;
        }
      });
    }
    var fieldKeyCount = Object.keys(fieldKeySet).length;
    var dims = scoringFit.dimensions;
    if (dims !== undefined && dims !== null && !Array.isArray(dims)) {
      errors.push("scoring.fit.dimensions 必须是数组");
      dims = [];
    }
    if (Array.isArray(dims) && dims.length) {
      dims.forEach(function (dim, index) {
        if (!isObj(dim)) {
          errors.push("scoring.fit.dimensions[" + index + "] 不是对象");
          return;
        }
        var fieldKey = text(dim.field);
        if (!fieldKey) {
          errors.push("scoring.fit.dimensions[" + index + "] 缺少 field（不知道读哪个表单字段）");
          return;
        }
        if (fieldKeyCount && !fieldKeySet[fieldKey]) {
          errors.push(
            "scoring.fit.dimensions[" + index + "].field = 「" + fieldKey +
            "」在 form.fields 中不存在（评分会静默得 0 分）"
          );
        }
        var customKey = text(dim.customField);
        if (customKey && fieldKeyCount && !fieldKeySet[customKey]) {
          errors.push(
            "scoring.fit.dimensions[" + index + "].customField = 「" + customKey +
            "」在 form.fields 中不存在（自定义内容读不到）"
          );
        }
        if (!isObj(dim.weights) && !isObj(dim.customKeywordHits)) {
          warnings.push(
            "scoring.fit.dimensions[" + index + "] 既没有 weights 也没有 customKeywordHits，该维度永远 0 分"
          );
        }
      });
    } else if (!scoringFit.researchDirection && !scoringFit.workDirection) {
      errors.push("scoring.fit 既没有 dimensions，也没有 researchDirection/workDirection（无法评分）");
    }
    if (isObj(scoringIntent.fields)) {
      ["expectation", "email", "phone"].forEach(function (role) {
        var boundKey = text(scoringIntent.fields[role]);
        if (boundKey && fieldKeyCount && !fieldKeySet[boundKey]) {
          errors.push(
            "scoring.intent.fields." + role + " = 「" + boundKey +
            "」在 form.fields 中不存在（意向度会读不到）"
          );
        }
      });
    }

    // 9. 评分配置的自洽性
    if (!asArray(pick(bundle, "scoring.fit.tiers", [])).length) {
      errors.push("scoring.json 缺少 fit.tiers 分档定义");
    }
    if (!asArray(pick(bundle, "scoring.intent.tiers", [])).length) {
      errors.push("scoring.json 缺少 intent.tiers 分档定义");
    }
    var fitWeight = Number(pick(bundle, "scoring.rank.fitWeight", NaN));
    var intentWeight = Number(pick(bundle, "scoring.rank.intentWeight", NaN));
    if (isNaN(fitWeight) || isNaN(intentWeight)) {
      warnings.push("scoring.rank 缺少 fitWeight/intentWeight，排序分值可能失真");
    } else if (Math.abs(fitWeight + intentWeight - 100) > 0.001) {
      warnings.push("scoring.rank 权重之和为 " + (fitWeight + intentWeight) + "，不是 100");
    }
    if (!Number(pick(bundle, "scoring.fit.fitMax", 0))) {
      warnings.push("scoring.fit.fitMax 缺失，匹配度分档会失真");
    }
    if (!Number(pick(bundle, "scoring.intent.intentCap", 0))) {
      warnings.push("scoring.intent.intentCap 缺失，意向度分档会失真");
    }

    return { ok: errors.length === 0, errors: errors, warnings: warnings };
  }

  /* ------------------------------------------------------------ 归一化 */

  /* 补齐会被 UI 直接读取的子结构，避免渲染层到处写 ?? 判断。
   * 只补"结构"，不补"业务值"——业务值缺失就该露出来。 */
  function normalize(map) {
    var bundle = {};
    FILES.forEach(function (name) {
      bundle[name] = isObj(map[name]) ? map[name] : {};
    });

    if (!Array.isArray(bundle.form.groups)) bundle.form.groups = [];
    if (!Array.isArray(bundle.form.fields)) bundle.form.fields = [];
    if (!bundle.form.voice) bundle.form.voice = {};

    if (!isObj(bundle.activity.venue)) bundle.activity.venue = {};
    if (!isObj(bundle.activity.time)) bundle.activity.time = {};
    if (!isObj(bundle.activity.owner)) bundle.activity.owner = {};
    if (!isObj(bundle.activity.host)) bundle.activity.host = {};

    if (!isObj(bundle.branding.theme)) bundle.branding.theme = {};
    if (!isObj(bundle.branding.texts)) bundle.branding.texts = {};
    if (!isObj(bundle.branding.help)) bundle.branding.help = {};

    if (!isObj(bundle.roles.collectorMode)) bundle.roles.collectorMode = {};
    if (!isObj(bundle.scoring.priority)) bundle.scoring.priority = {};
    if (!isObj(bundle.scoring.priority.labels)) bundle.scoring.priority.labels = {};
    if (!isObj(bundle.scoring.priority.followUpAdvice)) bundle.scoring.priority.followUpAdvice = {};

    // 分组兜底：没有 groups 时，把所有字段塞进一个默认组
    if (!bundle.form.groups.length && bundle.form.fields.length) {
      bundle.form.groups = [{ id: "_default", label: "表单内容", order: 1 }];
      bundle.form.fields.forEach(function (field) {
        if (!text(field.group)) field.group = "_default";
      });
    }

    return bundle;
  }

  /* -------------------------------------------------------------- 加载 */

  function loadInline(inlineMap) {
    return Promise.resolve().then(function () {
      if (!isObj(inlineMap)) throw new Error("loadInline 需要传入六件套对象");
      return normalize(inlineMap);
    });
  }

  function loadFromUrl(baseDir) {
    var base = text(baseDir).replace(/\/+$/, "");
    if (!base) return Promise.reject(new Error("loadFromUrl 需要传入配置目录"));
    var tasks = FILES.map(function (name) {
      return fetch(base + "/" + name + ".json", { cache: "no-cache" }).then(function (resp) {
        if (!resp.ok) throw new Error("读取 " + name + ".json 失败（HTTP " + resp.status + "）");
        return resp.json();
      });
    });
    return Promise.all(tasks).then(function (list) {
      var map = {};
      FILES.forEach(function (name, index) { map[name] = list[index]; });
      var bundle = normalize(map);
      // 记住配置目录：branding 渲染 logo / partnerLogo 时要把相对路径拼到这里，
      // 否则 app 页面（/apps/collector/）会把 "assets/logo.png" 解析成
      // /apps/collector/assets/logo.png 而 404，只能降级成文字标识。
      bundle.__baseDir = base;
      return bundle;
    });
  }

  /* ------------------------------------------------------------- 便捷 */

  /* 取字段定义（按 key） */
  function fieldByKey(bundle, key) {
    var fields = asArray(pick(bundle, "form.fields", []));
    for (var i = 0; i < fields.length; i += 1) {
      if (text(fields[i].key) === text(key)) return fields[i];
    }
    return null;
  }

  /* 可渲染字段（排除 forbidden） */
  function renderableFields(bundle) {
    return asArray(pick(bundle, "form.fields", [])).filter(function (field) {
      return isObj(field) && text(field.key) && field.sensitivity !== "forbidden";
    });
  }

  return {
    FILES: FILES,
    LEGACY_ENGINE_KEYS: LEGACY_ENGINE_KEYS,
    /** @deprecated 用 resolveEngineKeys(bundle)；无配置场景下等价于 LEGACY_ENGINE_KEYS */
    ENGINE_KEYS: LEGACY_ENGINE_KEYS,
    resolveEngineKeys: resolveEngineKeys,
    loadInline: loadInline,
    loadFromUrl: loadFromUrl,
    validate: validate,
    normalize: normalize,
    fieldByKey: fieldByKey,
    renderableFields: renderableFields
  };
});

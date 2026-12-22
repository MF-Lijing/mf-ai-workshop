/* 表单渲染器：form.json → 可填写的表单
 *
 * 与 scoring 引擎的契约（重要）：
 *   引擎读哪些字段，由 scoring.json 决定 ——
 *     fit.dimensions[] 的 field / customField（可任意个匹配维度）
 *     intent.fields 的 expectation / email / phone
 *   所以 getValues() 保证「这些键」一定存在（缺则空串），
 *   否则引擎读不到会静默算成 0 分而不报错。
 *   字段改名只需改配置，不用改这里的代码。
 *   调用方若没传配置（bundle/scoring），回退到旧的七键兜底。
 *
 * 设计：values 对象是唯一权威状态，DOM 只是它的视图。
 */
(function (root, factory) {
  if (typeof module !== "undefined" && module.exports) {
    module.exports = factory();
  } else {
    root.SurveyForm = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  /* 兜底：调用方没给配置时用的旧七键 */
  var LEGACY_ENGINE_KEYS = [
    "researchType", "researchCustom", "workType", "workCustom",
    "expectation", "email", "phone"
  ];

  /* 从配置推导「表单必须输出的键」（与 config-loader.js 的同名函数等价，
   * 这里自带一份，避免 form-renderer 必须依赖 config-loader 才能用）。 */
  function resolveEngineKeys(bundle) {
    var keys = [];
    function push(value) {
      var key = text(value);
      if (key && keys.indexOf(key) < 0) keys.push(key);
    }
    var scoringCfg = (isObj(bundle) && isObj(bundle.scoring)) ? bundle.scoring : {};
    var fitCfg = isObj(scoringCfg.fit) ? scoringCfg.fit : {};
    var dims = Array.isArray(fitCfg.dimensions) ? fitCfg.dimensions : [];
    var i;

    for (i = 0; i < dims.length; i += 1) {
      if (!isObj(dims[i])) continue;
      push(dims[i].field);
      push(dims[i].customField);
    }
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

  var EMAIL_PATTERN = "^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$";

  function text(value) {
    return value === null || value === undefined ? "" : String(value).trim();
  }

  function isObj(value) {
    return !!value && typeof value === "object" && !Array.isArray(value);
  }

  function el(tag, className, content) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (content !== undefined && content !== null) node.textContent = String(content);
    return node;
  }

  function optionValue(option) {
    if (isObj(option)) return text(option.value !== undefined ? option.value : option.label);
    return text(option);
  }

  function optionLabel(option) {
    if (isObj(option)) return text(option.label !== undefined ? option.label : option.value);
    return text(option);
  }

  function patternOf(field) {
    if (text(field.validationPattern)) return text(field.validationPattern);
    if (field.type === "email") return EMAIL_PATTERN;
    return "";
  }

  function matches(value, pattern) {
    if (!pattern) return true;
    try {
      return new RegExp("^(?:" + pattern + ")$").test(value);
    } catch (err) {
      return true; // 配置里的正则写错了不该把访客卡死
    }
  }

  function render(options) {
    var formCfg = (options && options.form) || {};
    var container = options && options.container;
    if (!container) throw new Error("SurveyForm.render 需要 container");

    var onChange = typeof options.onChange === "function" ? options.onChange : function () {};
    var onSubmit = typeof options.onSubmit === "function" ? options.onSubmit : null;
    var submitLabel = text(options.submitLabel) || "保存并评分";

    var fields = (Array.isArray(formCfg.fields) ? formCfg.fields : []).filter(function (field) {
      return isObj(field) && text(field.key) && field.sensitivity !== "forbidden";
    });

    // 引擎要读的键由配置决定：优先 options.bundle，其次 options.scoring，
    // 都没有（例如只渲染一个 form.json 试样子）则回退旧七键。
    var engineKeys = resolveEngineKeys(
      (options && options.bundle) ||
      ((options && options.scoring) ? { scoring: options.scoring } : null)
    );

    var groups = (Array.isArray(formCfg.groups) ? formCfg.groups : []).slice().sort(function (a, b) {
      return Number(a.order || 0) - Number(b.order || 0);
    });

    var values = {};
    var consents = {};
    var refs = {}; // key -> { input, custom, error, wrap, consent }
    var debounceTimer = null;

    fields.forEach(function (field) {
      var key = text(field.key);
      values[key] = field.type === "multiChoice" ? [] : "";
      if (isObj(field.customOption) && text(field.customOption.valueKey)) {
        values[text(field.customOption.valueKey)] = "";
      }
      if (field.sensitivity === "sensitive") consents[key] = false;
    });

    function emitChange() {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(function () {
        debounceTimer = null;
        onChange(getValues());
      }, 150);
    }

    /* ------------------------------------------------------ 单字段渲染 */

    function buildTextField(field, key) {
      var input;
      if (field.type === "textarea") {
        input = el("textarea", "field-input");
        input.rows = 3;
      } else {
        input = el("input", "field-input");
        input.type = field.type === "tel" ? "tel"
          : field.type === "email" ? "email"
            : field.type === "number" ? "number"
              : field.type === "date" ? "date" : "text";
      }
      input.id = "f-" + key;
      input.name = key;
      if (text(field.placeholder)) input.placeholder = text(field.placeholder);
      if (field.maxLength) input.maxLength = Number(field.maxLength);
      if (field.required) input.setAttribute("aria-required", "true");
      input.addEventListener("input", function () {
        values[key] = input.value;
        clearError(key);
        emitChange();
      });
      return input;
    }

    function buildChoiceField(field, key) {
      var wrap = el("div", "choices");
      wrap.setAttribute("role", "radiogroup");
      if (text(field.label)) wrap.setAttribute("aria-label", text(field.label));

      var options = (Array.isArray(field.options) ? field.options : []).slice();
      var custom = isObj(field.customOption) ? field.customOption : null;

      function addChoice(value, label, isCustom) {
        var item = el("label", "choice" + (isCustom ? " choice-custom" : ""));
        var radio = el("input", "choice-input");
        radio.type = "radio";
        radio.name = key;
        radio.value = value;
        var caption = el("span", "choice-text", label);
        item.appendChild(radio);
        item.appendChild(caption);
        radio.addEventListener("change", function () {
          if (!radio.checked) return;
          values[key] = value;
          syncChecked();
          syncCustomVisibility();
          clearError(key);
          emitChange();
        });
        wrap.appendChild(item);
        return radio;
      }

      options.forEach(function (option) {
        addChoice(optionValue(option), optionLabel(option), false);
      });
      if (custom) {
        addChoice(text(custom.value) || "自定义", text(custom.label) || "自定义", true);
      }

      var customBox = null;
      if (custom) {
        customBox = el("div", "field-custom");
        customBox.hidden = true;
        var customInput = el("input", "field-input");
        customInput.type = "text";
        customInput.id = "f-" + key + "-custom";
        customInput.placeholder = text(custom.placeholder) || "请输入具体内容";
        var valueKey = text(custom.valueKey);
        customInput.addEventListener("input", function () {
          if (valueKey) values[valueKey] = customInput.value;
          clearError(key);
          emitChange();
        });
        customBox.appendChild(customInput);
      }

      function syncCustomVisibility() {
        if (!customBox) return;
        var isCustom = values[key] === (text(custom.value) || "自定义");
        customBox.hidden = !isCustom;
        if (!isCustom) {
          var valueKey = text(custom.valueKey);
          if (valueKey) values[valueKey] = "";
          var input = customBox.querySelector("input");
          if (input) input.value = "";
        }
      }

      // 选中态高亮：给 label 加 is-checked。不依赖 :has()，兼容老旧 WebView。
      function syncChecked() {
        var items = wrap.querySelectorAll(".choice");
        for (var i = 0; i < items.length; i += 1) {
          var input = items[i].querySelector(".choice-input");
          if (input) items[i].classList.toggle("is-checked", !!input.checked);
        }
      }
      wrap.addEventListener("change", syncChecked);
      syncChecked();

      return {
        wrap: wrap,
        customBox: customBox,
        syncCustomVisibility: syncCustomVisibility,
        syncChecked: syncChecked
      };
    }

    function buildMultiChoiceField(field, key) {
      var wrap = el("div", "choices choices-multi");
      if (text(field.label)) wrap.setAttribute("aria-label", text(field.label));
      (Array.isArray(field.options) ? field.options : []).forEach(function (option) {
        var value = optionValue(option);
        var item = el("label", "choice");
        var box = el("input", "choice-input");
        box.type = "checkbox";
        box.name = key;
        box.value = value;
        item.appendChild(box);
        item.appendChild(el("span", "choice-text", optionLabel(option)));
        box.addEventListener("change", function () {
          var list = Array.isArray(values[key]) ? values[key].slice() : [];
          var at = list.indexOf(value);
          if (box.checked && at === -1) list.push(value);
          if (!box.checked && at !== -1) list.splice(at, 1);
          values[key] = list;
          clearError(key);
          emitChange();
        });
        wrap.appendChild(item);
      });

      function syncChecked() {
        var items = wrap.querySelectorAll(".choice");
        for (var i = 0; i < items.length; i += 1) {
          var input = items[i].querySelector(".choice-input");
          if (input) items[i].classList.toggle("is-checked", !!input.checked);
        }
      }
      wrap.addEventListener("change", syncChecked);
      syncChecked();

      return { wrap: wrap, syncChecked: syncChecked };
    }

    function buildStaticField(field, key) {
      // image / voice 等本轮不采集的类型：给出可读占位，不崩、不误导
      var wrap = el("div", "field-static");
      wrap.appendChild(el("span", "field-static-text",
        "该字段类型（" + text(field.type) + "）暂未开放录入，导出时留空。"));
      return { wrap: wrap };
    }

    function attachVoice(field, key, input) {
      if (!field.voice || !input) return;
      var Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!Recognition) return;

      var button = el("button", "voice-btn");
      button.type = "button";
      button.title = text(field.voiceHint) || "语音输入";
      button.setAttribute("aria-label", "语音输入");
      button.textContent = "语音";

      var recognition = null;
      button.addEventListener("click", function () {
        if (recognition) {
          recognition.stop();
          return;
        }
        recognition = new Recognition();
        recognition.lang = "zh-CN";
        recognition.interimResults = false;
        recognition.maxAlternatives = 1;
        button.classList.add("is-recording");
        button.textContent = "聆听中";
        recognition.onresult = function (event) {
          var said = "";
          for (var i = 0; i < event.results.length; i += 1) {
            said += event.results[i][0].transcript;
          }
          if (said) {
            input.value = (input.value ? input.value + " " : "") + said;
            values[key] = input.value;
            emitChange();
          }
        };
        recognition.onerror = function () { /* 用户取消或权限拒绝，静默 */ };
        recognition.onend = function () {
          recognition = null;
          button.classList.remove("is-recording");
          button.textContent = "语音";
        };
        try {
          recognition.start();
        } catch (err) {
          recognition = null;
          button.classList.remove("is-recording");
          button.textContent = "语音";
        }
      });

      var row = el("div", "field-voice-row");
      row.appendChild(button);
      if (text(field.voiceHint)) row.appendChild(el("span", "field-voice-hint", text(field.voiceHint)));
      input.parentNode.insertBefore(row, input.nextSibling);
      // 语音按钮放在输入框之后，视觉上跟随字段
    }

    /* ------------------------------------------------------ 组装字段 */

    function clearError(key) {
      var ref = refs[key];
      if (!ref || !ref.error) return;
      ref.error.textContent = "";
      ref.error.hidden = true;
      if (ref.wrap) ref.wrap.classList.remove("has-error");
    }

    function showError(key, message) {
      var ref = refs[key];
      if (!ref || !ref.error) return;
      ref.error.textContent = message;
      ref.error.hidden = false;
      if (ref.wrap) ref.wrap.classList.add("has-error");
    }

    function buildField(field) {
      var key = text(field.key);
      var wrap = el("div", "field");
      wrap.setAttribute("data-field", key);

      var labelText = text(field.label) || key;
      if (field.type === "choice" || field.type === "multiChoice") {
        var caption = el("div", "field-label");
        caption.appendChild(el("span", null, labelText));
        if (field.required) {
          var star = el("span", "field-required", "*");
          star.setAttribute("aria-hidden", "true");
          caption.appendChild(star);
        }
        wrap.appendChild(caption);
      } else {
        var label = el("label", "field-label");
        label.setAttribute("for", "f-" + key);
        label.appendChild(el("span", null, labelText));
        if (field.required) {
          var star2 = el("span", "field-required", "*");
          star2.setAttribute("aria-hidden", "true");
          label.appendChild(star2);
        }
        wrap.appendChild(label);
      }

      var input = null;
      var customBox = null;
      var syncCustom = null;

      if (field.type === "choice") {
        var built = buildChoiceField(field, key);
        wrap.appendChild(built.wrap);
        if (built.customBox) {
          wrap.appendChild(built.customBox);
          customBox = built.customBox;
          syncCustom = built.syncCustomVisibility;
        }
      } else if (field.type === "multiChoice") {
        var multi = buildMultiChoiceField(field, key);
        wrap.appendChild(multi.wrap);
      } else if (field.type === "image" || field.type === "voice") {
        var stat = buildStaticField(field, key);
        wrap.appendChild(stat.wrap);
      } else {
        input = buildTextField(field, key);
        wrap.appendChild(input);
        attachVoice(field, key, input);
      }

      if (text(field.hint)) wrap.appendChild(el("div", "field-hint", text(field.hint)));
      else if (text(field.validationHint)) wrap.appendChild(el("div", "field-hint", text(field.validationHint)));

      if (field.sensitivity === "sensitive") {
        var consent = el("label", "field-consent");
        var box = el("input", "consent-input");
        box.type = "checkbox";
        box.addEventListener("change", function () {
          consents[key] = box.checked;
          clearError(key);
        });
        consent.appendChild(box);
        consent.appendChild(el("span", null, text(field.consentText) || "我已阅读并同意该项信息的采集与使用"));
        wrap.appendChild(consent);
      }

      var error = el("div", "field-error");
      error.hidden = true;
      wrap.appendChild(error);

      refs[key] = { wrap: wrap, input: input, customBox: customBox, syncCustom: syncCustom, error: error, field: field };

      return wrap;
    }

    /* -------------------------------------------------------- 渲染主线 */

    container.innerHTML = "";
    var groupNodes = {};
    groups.forEach(function (group) {
      var section = el("section", "form-group");
      section.setAttribute("data-group", text(group.id));
      var heading = el("h2", "form-group-title", text(group.label) || text(group.id));
      section.appendChild(heading);
      var body = el("div", "form-group-body");
      section.appendChild(body);
      container.appendChild(section);
      groupNodes[text(group.id)] = body;
    });

    var orphanBox = null;
    fields.forEach(function (field) {
      var groupId = text(field.group);
      var target = groupNodes[groupId];
      if (!target) {
        if (!orphanBox) {
          var section = el("section", "form-group");
          section.appendChild(el("h2", "form-group-title", "其他"));
          orphanBox = el("div", "form-group-body");
          section.appendChild(orphanBox);
          container.appendChild(section);
        }
        target = orphanBox;
      }
      target.appendChild(buildField(field));
    });

    var submitButton = null;
    if (onSubmit) {
      var actions = el("div", "form-actions");
      submitButton = el("button", "btn-primary", submitLabel);
      submitButton.type = "button";
      submitButton.addEventListener("click", function () {
        var result = validate();
        if (!result.ok) {
          focusFirstError();
          if (typeof options.onInvalid === "function") options.onInvalid(result);
          return;
        }
        onSubmit(getValues(), result);
      });
      actions.appendChild(submitButton);
      container.appendChild(actions);
    }

    /* ---------------------------------------------------------- 取值 */

    function getValues() {
      var out = {};
      fields.forEach(function (field) {
        var key = text(field.key);
        var raw = values[key];
        if (field.type === "multiChoice") {
          out[key] = Array.isArray(raw) ? raw.slice() : [];
        } else {
          out[key] = text(raw);
        }
        if (isObj(field.customOption) && text(field.customOption.valueKey)) {
          var valueKey = text(field.customOption.valueKey);
          out[valueKey] = text(values[valueKey]);
        }
      });
      // 引擎契约：配置声明的键必须存在（缺则空串，避免静默 0 分）
      engineKeys.forEach(function (key) {
        if (!(key in out)) out[key] = "";
      });
      return out;
    }

    function setValues(patch) {
      if (!isObj(patch)) return;
      Object.keys(patch).forEach(function (key) {
        if (!(key in values)) return;
        var field = null;
        for (var i = 0; i < fields.length; i += 1) {
          if (text(fields[i].key) === key) { field = fields[i]; break; }
        }
        if (!field) return;
        var ref = refs[key];
        if (field.type === "multiChoice") {
          var list = Array.isArray(patch[key]) ? patch[key].slice() : [];
          values[key] = list;
          if (ref && ref.wrap) {
            var boxes = ref.wrap.querySelectorAll("input[type=checkbox]");
            for (var b = 0; b < boxes.length; b += 1) {
              boxes[b].checked = list.indexOf(boxes[b].value) !== -1;
            }
            if (ref.syncChecked) ref.syncChecked();
          }
        } else {
          values[key] = text(patch[key]);
          if (ref && ref.input) ref.input.value = values[key];
          if (ref && ref.wrap) {
            var radios = ref.wrap.querySelectorAll("input[type=radio]");
            for (var r = 0; r < radios.length; r += 1) {
              radios[r].checked = radios[r].value === values[key];
            }
            if (ref.syncCustom) ref.syncCustom();
            if (ref.syncChecked) ref.syncChecked();
          }
        }
      });
      // 自定义值单独回填
      fields.forEach(function (field) {
        if (!isObj(field.customOption)) return;
        var valueKey = text(field.customOption.valueKey);
        if (!valueKey || !(valueKey in patch)) return;
        values[valueKey] = text(patch[valueKey]);
        var ref = refs[text(field.key)];
        if (ref && ref.customBox) {
          var box = ref.customBox.querySelector("input");
          if (box) box.value = values[valueKey];
        }
      });
      emitChange();
    }

    /* ---------------------------------------------------------- 校验 */

    function validate() {
      var errors = {};
      fields.forEach(clearError);

      fields.forEach(function (field) {
        var key = text(field.key);
        var value = values[key];
        var label = text(field.label) || key;
        var pattern = patternOf(field);

        if (field.type === "multiChoice") {
          if (field.required && (!Array.isArray(value) || !value.length)) {
            errors[key] = "请至少选择一项";
          }
        } else if (field.required && !text(value)) {
          errors[key] = "请填写" + label;
        } else if (text(value) && field.maxLength && text(value).length > Number(field.maxLength)) {
          errors[key] = label + "最多 " + Number(field.maxLength) + " 个字";
        } else if (text(value) && !matches(text(value), pattern)) {
          errors[key] = text(field.validationHint) && field.validationHint.indexOf("格式") === -1
            ? "格式不正确"
            : "格式不正确，请检查" + label;
        }

        // 选了「自定义」但没填内容
        if (isObj(field.customOption)) {
          var customValue = text(field.customOption.value) || "自定义";
          var valueKey = text(field.customOption.valueKey);
          if (values[key] === customValue && field.required && valueKey && !text(values[valueKey])) {
            errors[key] = "请填写" + text(field.customOption.label || label);
          }
        }

        // 敏感字段必须单独同意
        if (field.sensitivity === "sensitive" && !consents[key]) {
          errors[key] = "请先勾选同意该项信息的采集";
        }
      });

      Object.keys(errors).forEach(function (key) {
        showError(key, errors[key]);
      });

      return { ok: Object.keys(errors).length === 0, errors: errors };
    }

    function focusFirstError() {
      var order = fields.map(function (f) { return text(f.key); });
      for (var i = 0; i < order.length; i += 1) {
        var ref = refs[order[i]];
        if (ref && ref.wrap && ref.wrap.classList.contains("has-error")) {
          var target = ref.wrap.querySelector("input, textarea");
          if (target) {
            target.focus();
            if (typeof target.scrollIntoView === "function") {
              target.scrollIntoView({ behavior: "smooth", block: "center" });
            }
          }
          return;
        }
      }
    }

    function reset() {
      fields.forEach(function (field) {
        var key = text(field.key);
        values[key] = field.type === "multiChoice" ? [] : "";
        if (isObj(field.customOption) && text(field.customOption.valueKey)) {
          values[text(field.customOption.valueKey)] = "";
        }
        var ref = refs[key];
        if (ref && ref.input) ref.input.value = "";
        if (ref && ref.customBox) {
          var box = ref.customBox.querySelector("input");
          if (box) box.value = "";
          ref.customBox.hidden = true;
        }
        if (ref && ref.wrap) {
          var inputs = ref.wrap.querySelectorAll("input");
          for (var i = 0; i < inputs.length; i += 1) {
            if (inputs[i].type === "radio" || inputs[i].type === "checkbox") inputs[i].checked = false;
          }
        }
        clearError(key);
      });
      consents = {};
      emitChange();
    }

    return {
      element: container,
      fields: fields,
      engineKeys: engineKeys.slice(),
      getValues: getValues,
      setValues: setValues,
      validate: validate,
      reset: reset,
      focusFirstError: focusFirstError,
      submitButton: submitButton
    };
  }

  return {
    render: render,
    resolveEngineKeys: resolveEngineKeys,
    /** @deprecated 用 resolveEngineKeys(bundle)；无配置场景下等价于 LEGACY_ENGINE_KEYS */
    ENGINE_KEYS: LEGACY_ENGINE_KEYS
  };
});

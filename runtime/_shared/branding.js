/* 品牌层：把 branding.json 变成 CSS 变量 + DOM 内容
 *
 * 设计原则：
 *   - 页面里任何颜色都不写死，一律用 --brand-* 变量，换主题色只改配置
 *   - logo 缺失时不能出现破图，降级为文字标识（短名前 1-2 字）
 *   - 文案缺失时留空，绝不把 undefined 渲染到界面上
 */
(function (root, factory) {
  if (typeof module !== "undefined" && module.exports) {
    module.exports = factory();
  } else {
    root.SurveyBranding = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var FALLBACK_PRIMARY = "#1F4E5F";

  function isObj(value) {
    return !!value && typeof value === "object" && !Array.isArray(value);
  }

  function text(value) {
    return value === null || value === undefined ? "" : String(value).trim();
  }

  /* ------------------------------------------------------------ 颜色 */

  function parseColor(input) {
    var raw = text(input);
    if (!raw) return null;
    var hex = raw.replace(/^#/, "");
    if (hex.length === 3) {
      hex = hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2];
    }
    if (!/^[0-9a-fA-F]{6}$/.test(hex)) return null;
    return {
      r: parseInt(hex.slice(0, 2), 16),
      g: parseInt(hex.slice(2, 4), 16),
      b: parseInt(hex.slice(4, 6), 16)
    };
  }

  function clamp(value) {
    return Math.max(0, Math.min(255, Math.round(value)));
  }

  function toHex(color) {
    function part(n) {
      var s = clamp(n).toString(16);
      return s.length < 2 ? "0" + s : s;
    }
    return "#" + (part(color.r) + part(color.g) + part(color.b)).toUpperCase();
  }

  /* 与目标色混合：ratio 是目标色占比，0=原色，1=目标色 */
  function mix(color, target, ratio) {
    var k = Math.max(0, Math.min(1, ratio));
    return {
      r: color.r + (target.r - color.r) * k,
      g: color.g + (target.g - color.g) * k,
      b: color.b + (target.b - color.b) * k
    };
  }

  var WHITE = { r: 255, g: 255, b: 255 };
  var INK = { r: 15, g: 23, b: 32 };

  function relativeLuminance(color) {
    var channels = [color.r, color.g, color.b].map(function (value) {
      var v = value / 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  }

  function contrastRatio(a, b) {
    var la = relativeLuminance(a);
    var lb = relativeLuminance(b);
    var lighter = Math.max(la, lb);
    var darker = Math.min(la, lb);
    return (lighter + 0.05) / (darker + 0.05);
  }

  /* 在主色上放什么颜色的文字最清楚 */
  function onColor(background) {
    return contrastRatio(background, WHITE) >= contrastRatio(background, INK) ? "#FFFFFF" : "#0F1720";
  }

  /* --------------------------------------------------------- CSS 变量 */

  function setVars(doc, primary, accent) {
    var target = doc.documentElement;
    var vars = {
      "--brand-primary": toHex(primary),
      "--brand-accent": toHex(accent),
      "--brand-on-primary": onColor(primary),
      // 浅底、描边、深字，都从主色派生，保证整页色系一致
      "--brand-primary-soft": toHex(mix(primary, WHITE, 0.93)),
      "--brand-primary-mist": toHex(mix(primary, WHITE, 0.96)),
      "--brand-primary-line": toHex(mix(primary, WHITE, 0.78)),
      "--brand-primary-ink": toHex(mix(primary, { r: 0, g: 0, b: 0 }, 0.3)),
      "--brand-accent-soft": toHex(mix(accent, WHITE, 0.9)),
      "--brand-shadow": "0 1px 2px " + toHex(mix(primary, WHITE, 0.9)) + ", 0 8px 24px rgba(15,23,32,0.06)"
    };
    Object.keys(vars).forEach(function (name) {
      target.style.setProperty(name, vars[name]);
    });
  }

  /* ------------------------------------------------------------- DOM */

  function textMark(doc, branding) {
    var mark = doc.createElement("span");
    mark.className = "brand-mark";
    var label = text(branding.shortName) || text(branding.appName) || "采集";
    // 中文取前两字，英文取首字母缩写
    var chars = /^[\x00-\x7F]+$/.test(label)
      ? label.split(/\s+/).map(function (w) { return w.charAt(0); }).join("").slice(0, 2).toUpperCase()
      : label.slice(0, 2);
    mark.textContent = chars;
    mark.setAttribute("aria-hidden", "true");
    return mark;
  }

  /* 图片路径必须相对「配置目录」解析，而不是页面 URL。
   *
   * 典型踩坑：配置里写 "assets/logo.png"，页面在 /apps/collector/，
   * 浏览器会去找 /apps/collector/assets/logo.png —— 404，然后静默降级成
   * 文字标识，看起来像「logo 没生效」。预览页因为构建期内联不受影响，
   * 所以这个问题只在真实 app 里暴露。
   *
   * data: / http(s):// / // / 以 / 开头的绝对路径一律原样返回。 */
  function resolveAsset(src, baseDir) {
    var value = text(src);
    if (!value) return "";
    if (/^(?:data:|https?:\/\/|\/\/|\/)/i.test(value)) return value;
    var base = text(baseDir).replace(/\/+$/, "");
    if (!base) return value;
    return base + "/" + value.replace(/^\.?\//, "");
  }

  function renderLogo(doc, branding, baseDir) {
    var slot = doc.querySelector("[data-brand-logo]");
    if (!slot) return;
    slot.innerHTML = "";
    var src = resolveAsset(isObj(branding.theme) ? (branding.theme.headerLogo || branding.theme.logo) : "", baseDir);
    if (!src) {
      slot.appendChild(textMark(doc, branding));
      slot.classList.add("is-text-mark");
      return;
    }
    slot.classList.remove("is-text-mark");
    var img = doc.createElement("img");
    img.className = "brand-logo-img";
    img.alt = text(branding.company) || text(branding.appName) || "标识";
    img.src = src;
    // 图挂了不要让用户看到破图，退回文字标识
    img.addEventListener("error", function () {
      slot.innerHTML = "";
      slot.appendChild(textMark(doc, branding));
      slot.classList.add("is-text-mark");
    });
    slot.appendChild(img);
  }

  function renderPartnerLogo(doc, branding, baseDir) {
    var slot = doc.querySelector("[data-brand-partner-logo]");
    if (!slot) return;
    var src = resolveAsset(isObj(branding.theme) ? branding.theme.partnerLogo : "", baseDir);
    slot.innerHTML = "";
    if (!src) {
      slot.hidden = true;
      slot.setAttribute("hidden", "");
      return;
    }
    slot.hidden = false;
    slot.removeAttribute("hidden");
    var img = doc.createElement("img");
    img.className = "brand-partner-img";
    img.alt = text(branding.partner) || "合作方";
    img.src = src;
    img.addEventListener("error", function () { slot.hidden = true; });
    slot.appendChild(img);
  }

  function slotValue(name, branding, bundle) {
    var texts = isObj(branding.texts) ? branding.texts : {};
    var activity = (bundle && bundle.activity) || {};
    switch (name) {
      case "appName": return text(branding.appName);
      case "shortName": return text(branding.shortName);
      case "event": return text(branding.event) || text(activity.name);
      case "subtitle": return text(texts.subtitle) || text(activity.theme);
      case "description": return text(texts.description) || text(activity.description);
      case "company": return text(branding.company);
      case "partner": return text(branding.partner);
      case "version": return text(branding.version) ? "v" + text(branding.version) : "";
      case "activityName": return text(activity.name);
      case "activityType": return text(activity.type);
      default: return "";
    }
  }

  function fillSlots(doc, branding, bundle) {
    var nodes = doc.querySelectorAll("[data-brand]");
    for (var i = 0; i < nodes.length; i += 1) {
      var name = nodes[i].getAttribute("data-brand");
      var value = slotValue(name, branding, bundle);
      nodes[i].textContent = value;
      // 空值的槽位直接隐藏，避免页面上出现一行空白
      if (!value && nodes[i].hasAttribute("data-brand-hide-empty")) {
        nodes[i].hidden = true;
      }
    }
  }

  function setTitle(doc, branding, bundle) {
    var appName = text(branding.appName);
    var event = slotValue("event", branding, bundle);
    if (appName && event) doc.title = appName + " — " + event;
    else if (appName) doc.title = appName;
    else if (event) doc.title = event;
  }

  function apply(bundle, options) {
    var doc = (options && options.root) || (typeof document !== "undefined" ? document : null);
    if (!doc) return null;

    var branding = isObj(bundle && bundle.branding) ? bundle.branding : {};
    var theme = isObj(branding.theme) ? branding.theme : {};

    var primary = parseColor(theme.primary) || parseColor(FALLBACK_PRIMARY);
    var accent = parseColor(theme.accent) || primary;

    setVars(doc, primary, accent);
    var assetBase = text(bundle && bundle.__baseDir);
    renderLogo(doc, branding, assetBase);
    renderPartnerLogo(doc, branding, assetBase);
    fillSlots(doc, branding, bundle);
    setTitle(doc, branding, bundle);

    return { primary: toHex(primary), accent: toHex(accent) };
  }

  return {
    apply: apply,
    parseColor: parseColor,
    toHex: toHex,
    mix: mix,
    onColor: onColor,
    contrastRatio: contrastRatio
  };
});

(function (root) {
  "use strict";

  const YTP = root.YTP || {};

  YTP.LANG_NAMES = {
    ru: "Русский", en: "Английский", uk: "Украинский", be: "Белорусский",
    kk: "Казахский", de: "Немецкий", fr: "Французский", es: "Испанский",
    it: "Итальянский", pt: "Португальский", pl: "Польский", tr: "Турецкий",
    zh: "Китайский", ja: "Японский", ko: "Корейский", ar: "Арабский",
    hi: "Хинди", nl: "Нидерландский", sv: "Шведский", cs: "Чешский",
    he: "Иврит", fa: "Персидский", vi: "Вьетнамский", th: "Тайский",
    id: "Индонезийский", ro: "Румынский", hu: "Венгерский", el: "Греческий",
    fi: "Финский", da: "Датский", no: "Норвежский", bg: "Болгарский",
    sr: "Сербский", hr: "Хорватский", sk: "Словацкий", lt: "Литовский",
    lv: "Латышский", et: "Эстонский", ka: "Грузинский", hy: "Армянский",
    az: "Азербайджанский", uz: "Узбекский", ky: "Киргизский", tg: "Таджикский"
  };

  YTP.FONTS = [
    { value: "Roboto, Arial, sans-serif", label: "Roboto / без засечек" },
    { value: "Georgia, 'Times New Roman', serif", label: "С засечками" },
    { value: "'Courier New', monospace", label: "Моноширинный" },
    { value: "Verdana, Geneva, sans-serif", label: "Verdana" },
    { value: "Tahoma, Geneva, sans-serif", label: "Tahoma" },
    { value: "'Trebuchet MS', sans-serif", label: "Trebuchet MS" },
    { value: "'Comic Sans MS', cursive", label: "Comic Sans" }
  ];

  YTP.WEIGHTS = [
    { value: "300", label: "Тонкий" },
    { value: "400", label: "Обычный" },
    { value: "500", label: "Средний" },
    { value: "600", label: "Полужирный" },
    { value: "700", label: "Жирный" }
  ];

  YTP.ALIGNS = [
    { value: "left", label: "По левому краю" },
    { value: "center", label: "По центру" },
    { value: "right", label: "По правому краю" },
    { value: "justify", label: "По ширине" }
  ];

  YTP.DEFAULT_TRACK = {
    font: "Roboto, Arial, sans-serif",
    size: 16,
    lineHeight: 1.6,
    weight: "400",
    color: "#f1f1f1",
    align: "left",
    timestamps: true,
    solid: false,
    maxWidth: 0
  };

  YTP.DEFAULTS = {
    enabled: true,
    uiLang: "auto",
    openOnLoad: true,
    primaryLang: "auto",
    secondaryLang: "",
    primary: Object.assign({}, YTP.DEFAULT_TRACK),
    secondary: Object.assign({}, YTP.DEFAULT_TRACK, { size: 14, color: "#cfd8dc" }),
    highlight: {
      enabled: true,
      color: "#ffd54f",
      opacity: 0.24,
      animation: "pulse",
      durationMs: 1400,
      textColorEnabled: true,
      textColor: "#ffd54f"
    }
  };

  YTP.cloneDefaults = function () {
    return JSON.parse(JSON.stringify(YTP.DEFAULTS));
  };

  YTP.deepMerge = function (base, patch) {
    const out = JSON.parse(JSON.stringify(base));
    if (!patch || typeof patch !== "object") return out;
    Object.keys(patch).forEach((k) => {
      const v = patch[k];
      if (v && typeof v === "object" && !Array.isArray(v) && out[k] && typeof out[k] === "object") {
        out[k] = YTP.deepMerge(out[k], v);
      } else if (v !== undefined) {
        out[k] = v;
      }
    });
    return out;
  };

  YTP.load = function () {
    return new Promise((resolve) => {
      try {
        browser.storage.local.get("ytpSettings").then((res) => {
          resolve(YTP.deepMerge(YTP.DEFAULTS, res && res.ytpSettings));
        }).catch(() => resolve(YTP.cloneDefaults()));
      } catch (e) {
        resolve(YTP.cloneDefaults());
      }
    });
  };

  YTP.save = function (data) {
    try {
      const p = browser.storage.local.set({ ytpSettings: data });
      if (p && typeof p.catch === "function") p.catch(() => {});
    } catch (e) {}
  };

  YTP.same = function (a, b) {
    function norm(v) {
      if (Array.isArray(v)) return v.map(norm);
      if (v && typeof v === "object") {
        const o = {};
        Object.keys(v).sort().forEach(function (k) { o[k] = norm(v[k]); });
        return o;
      }
      return v;
    }
    return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
  };

  YTP.onExternalChange = function (cb) {
    try {
      browser.storage.onChanged.addListener((changes, area) => {
        if (area !== "local") return;
        if (!changes.ytpSettings) return;
        const globalRaw = changes.ytpSettings ? changes.ytpSettings.newValue : undefined;
        if (globalRaw !== undefined) {
          cb(YTP.deepMerge(YTP.DEFAULTS, globalRaw), changes);
        } else {
          YTP.load().then((data) => cb(data, changes)).catch(() => {});
        }
      });
    } catch (e) {}
  };

  YTP.fmtTime = function (ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (n) => String(n).padStart(2, "0");
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
  };

  /* Сплошной текст: реплики склеиваем в предложения, предложения — в
     абзацы. Каждое предложение несёт своё время начала, чтобы подсветка
     и автоскролл вели по предложениям, а не по длинным абзацам. */
  YTP.mergeSolid = function (cues) {
    const items = [];
    for (const c of cues) {
      const t = String(c && c.text ? c.text : "").replace(/\s+/g, " ").trim();
      if (t) items.push({ text: t, start: Number(c.start) || 0 });
    }
    if (!items.length) return [];

    const sentences = [];
    let buf = "";
    let bufStart = null;
    const flush = () => {
      const t = buf.trim();
      if (t && bufStart !== null) sentences.push({ text: t, start: bufStart });
      buf = "";
      bufStart = null;
    };
    items.forEach((item) => {
      if (bufStart === null) bufStart = item.start;
      buf = buf ? buf + " " + item.text : item.text;
      if (/[.!?…]["»”']?$/.test(item.text) || buf.length > 520) flush();
    });
    flush();
    if (!sentences.length) return [];

    const paras = [];
    let parts = [];
    let len = 0;
    const flushPara = () => {
      if (!parts.length) return;
      paras.push({
        text: parts.map((p) => p.text).join(" "),
        start: parts[0].start,
        parts: parts
      });
      parts = [];
      len = 0;
    };
    sentences.forEach((s) => {
      if (parts.length && len + s.text.length + 1 > 520) flushPara();
      parts.push(s);
      len += s.text.length + 1;
    });
    flushPara();
    return paras;
  };

  YTP.styleString = function (cfg) {
    return [
      `font-family:${cfg.font}`,
      `font-size:${cfg.size}px`,
      `line-height:${cfg.lineHeight}`,
      `font-weight:${cfg.weight}`,
      `color:${cfg.color}`,
      `text-align:${cfg.align}`,
      cfg.maxWidth > 0 ? `max-width:${cfg.maxWidth}ch` : ""
    ].filter(Boolean).join(";");
  };

  YTP.langOptions = function () {
    return Object.keys(YTP.LANG_NAMES)
      .sort((a, b) => {
        const an = YTP.langLabel(a);
        const bn = YTP.langLabel(b);
        return an.localeCompare(bn, YTP.uiLang || "ru");
      })
      .map((c) => ({ value: c, label: `${YTP.langLabel(c)} (${c})` }));
  };

  /* ---------- язык интерфейса ---------- */
  if (YTP.I18N && YTP.I18N.en) {
    Object.assign(YTP.I18N.en, {
      "К текущей реплике": "Follow current line",
      "Слежение за текущей репликой включено": "Following the current line is on",
      "Слежение за текущей репликой выключено": "Following the current line is off",
      "Поиск по расшифровке": "Search transcript",
      "Переключить язык": "Switch language",
      "Язык 1": "Language 1",
      "Язык 2": "Language 2",
      "Настройки расширения": "Extension settings",
      "Загрузка расшифровки…": "Loading transcript…",
      "Перевод на «{lang}» загружается…": "Translating into {lang}…",
      "Сначала откройте расшифровку видео.": "Open the video transcript first.",
      "Поле поиска YouTube не найдено.": "YouTube search field not found.",
      "Вкладка YouTube не найдена.": "YouTube tab not found.",
      "Кнопка слежения YouTube не найдена.": "YouTube follow button not found.",
      "0 совпадений": "No matches",
      "Ничего не найдено": "Nothing found",
      "{n} из {m}": "{n} of {m}",
      "Предыдущее совпадение": "Previous match",
      "Следующее совпадение": "Next match",
      "Закрыть поиск": "Close search",
      "Разделы видео": "Video sections",
      "Сейчас: {label}. Нажмите, чтобы переключить на {next}.": "Now: {label}. Click to switch to {next}.",
      "Нет данных расшифровки.": "No transcript data.",
      "Расшифровка недоступна для этого видео.": "Transcript is unavailable for this video.",
      "Выделять по времени видео": "Highlight by video time",
      "Межстрочный": "Line height",
      "Насыщенность": "Intensity",
      "Тонкий": "Thin",
      "Обычный": "Regular",
      "Средний": "Medium",
      "Полужирный": "Semibold",
      "Жирный": "Bold",
      "С засечками": "Serif",
      "Моноширинный": "Monospace",
      "По левому краю": "Left",
      "По центру": "Center",
      "По правому краю": "Right",
      "По ширине": "Justify"
    });
  }
  YTP.uiLang = "ru";

  YTP.browserLang = function () {
    try {
      if (browser && browser.i18n && browser.i18n.getUILanguage) {
        return String(browser.i18n.getUILanguage() || "");
      }
    } catch (e) {}
    try {
      if (typeof navigator !== "undefined" && navigator.language) return navigator.language;
    } catch (e) {}
    return "ru";
  };

  YTP.resolveUILang = function (setting) {
    const dict = YTP.I18N || {};
    const raw = setting && setting !== "auto" ? setting : YTP.browserLang();
    const base = String(raw || "ru").toLowerCase().split("-")[0];
    if (dict[base]) return base;
    if (dict.en) return "en";
    if (dict.ru) return "ru";
    return base;
  };

  YTP.setUILang = function (setting) {
    YTP.uiLang = YTP.resolveUILang(setting);
    if (location.protocol.endsWith("-extension:")) document.documentElement.lang = YTP.uiLang;
    return YTP.uiLang;
  };

  YTP.t = function (text) {
    const dict = YTP.I18N && YTP.I18N[YTP.uiLang];
    if (dict && Object.prototype.hasOwnProperty.call(dict, text)) return dict[text];
    return text;
  };

  YTP.tf = function (text, vars) {
    const out = YTP.t(text);
    const values = Object.keys(vars || {}).map((key) => String(vars[key]));
    let index = 0;
    /* Переводчики иногда меняют имена внутри {…} (например, арабская
       раскладка). Подставляем значения по порядку появления. */
    return out.replace(/\{[^{}]+\}/g, (match) => {
      if (index < values.length) return values[index++];
      return match;
    });
  };

  YTP.langLabel = function (code) {
    if (!code) return "";
    try {
      if (typeof Intl !== "undefined" && Intl.DisplayNames) {
        const dn = new Intl.DisplayNames([YTP.uiLang || "ru"], { type: "language" });
        const label = dn.of(code);
        if (label && label !== code) return label;
      }
    } catch (e) {}
    return YTP.LANG_NAMES[code] || String(code).toUpperCase();
  };

  YTP.localizeDom = function (root) {
    if (!root || !YTP.I18N) return;
    const dict = YTP.I18N[YTP.uiLang];
    if (!dict) return;
    const translate = (value) => {
      const key = String(value || "").trim();
      if (!key || key.length < 2) return null;
      return Object.prototype.hasOwnProperty.call(dict, key) ? dict[key] : null;
    };
    try {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
          const parent = node.parentElement;
          if (!parent) return NodeFilter.FILTER_REJECT;
          if (/^(SCRIPT|STYLE|TEXTAREA)$/i.test(parent.tagName)) return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_ACCEPT;
        }
      });
      const nodes = [];
      while (walker.nextNode()) nodes.push(walker.currentNode);
      nodes.forEach((node) => {
        const raw = node.nodeValue || "";
        const replacement = translate(raw);
        if (replacement === null) return;
        const lead = raw.match(/^\s*/)[0];
        const tail = raw.match(/\s*$/)[0];
        node.nodeValue = lead + replacement + tail;
      });
      const elements = root.querySelectorAll ? [root].concat(Array.from(root.querySelectorAll("*"))) : [root];
      elements.forEach((node) => {
        if (!node.getAttribute) return;
        ["title", "aria-label", "placeholder"].forEach((attr) => {
          const value = node.getAttribute(attr);
          const replacement = translate(value);
          if (replacement !== null) node.setAttribute(attr, replacement);
        });
      });
    } catch (e) {}
  };

  YTP.el = function (tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach((k) => {
        const v = attrs[k];
        if (v === null || v === undefined || v === false) return;
        if (k === "class") node.className = v;
        else if (k === "text") node.textContent = v;
        else if (k === "style") node.setAttribute("style", v);
        else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
        else if (v === true) node.setAttribute(k, "");
        else node.setAttribute(k, String(v));
      });
    }
    (children || []).forEach((child) => {
      if (child == null) return;
      node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
    });
    return node;
  };

  function fieldWrap(label, control) {
    return YTP.el("div", { class: "ytp-field" }, [YTP.el("label", { text: label }), control]);
  }

  function toggleField(label, getter, set, afterChange) {
    const input = YTP.el("input", { type: "checkbox", "aria-label": label });
    input.checked = Boolean(getter());
    input.addEventListener("change", () => {
      set(input.checked);
      if (afterChange) afterChange(input.checked);
    });
    return fieldWrap(label, YTP.el("span", { class: "ytp-switch" }, [input, YTP.el("span")]));
  }

  function disableControls(node, disabled) {
    node.classList.toggle("is-disabled", Boolean(disabled));
    node.querySelectorAll("input, select, button").forEach((control) => {
      control.disabled = Boolean(disabled);
    });
  }

  function sliderField(label, min, max, step, getter, set, fmt) {
    const input = YTP.el("input", { type: "range", min, max, step });
    const val = YTP.el("span", { class: "ytp-value" });
    input.value = getter();
    val.textContent = fmt ? fmt(getter()) : getter();
    input.addEventListener("input", () => {
      set(Number(input.value));
      val.textContent = fmt ? fmt(Number(input.value)) : input.value;
    });
    return YTP.el("div", { class: "ytp-field" }, [YTP.el("label", { text: label }), input, val]);
  }

  function selectField(label, options, getter, set) {
    const sel = YTP.el("select");
    options.forEach((o) => sel.appendChild(YTP.el("option", { value: o.value, text: o.label })));
    sel.value = getter();
    sel.addEventListener("change", () => set(sel.value));
    return fieldWrap(label, sel);
  }

  /* Палитра внутри popup: системный <input type=color> в Firefox закрывает
     сам popup при открытии диалога, поэтому выбор делается здесь. */
  const PALETTE = [
    "#ffd54f", "#ffb300", "#ff8a65", "#ef5350", "#ec407a", "#ab47bc",
    "#7e57c2", "#5c6bc0", "#42a5f5", "#26c6da", "#26a69a", "#66bb6a",
    "#9ccc65", "#f1f1f1", "#bdbdbd", "#9e9e9e", "#616161", "#000000"
  ];

  YTP.normalizeHex = function (value) {
    const s = String(value == null ? "" : value).trim();
    let m = s.match(/^#?([0-9a-f]{6})$/i);
    if (m) return "#" + m[1].toLowerCase();
    m = s.match(/^#?([0-9a-f]{3})$/i);
    if (m) return "#" + m[1].split("").map((c) => c + c).join("").toLowerCase();
    return "";
  };

  function colorField(label, getter, set) {
    const start = YTP.normalizeHex(getter()) || "#ffffff";
    let current = start;

    const swatch = YTP.el("button", { type: "button", class: "ytp-swatch", title: "Показать палитру" });
    swatch.style.setProperty("background", current, "important");

    const hex = YTP.el("input", {
      type: "text", class: "ytp-hex", spellcheck: "false", autocomplete: "off", value: current
    });

    const palette = YTP.el("div", { class: "ytp-palette" });
    palette.hidden = true;

    const commit = (raw) => {
      const v = YTP.normalizeHex(raw);
      if (!v) { hex.value = current; return; }
      current = v;
      swatch.style.setProperty("background", v, "important");
      hex.value = v;
      set(v);
    };

    hex.addEventListener("change", () => commit(hex.value));
    hex.addEventListener("blur", () => commit(hex.value));
    hex.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); commit(hex.value); }
    });
    swatch.addEventListener("click", () => { palette.hidden = !palette.hidden; });

    PALETTE.forEach((c) => {
      const b = YTP.el("button", { type: "button", class: "ytp-swatch", title: c });
      b.style.setProperty("background", c, "important");
      b.addEventListener("click", () => commit(c));
      palette.appendChild(b);
    });

    return YTP.el("div", { class: "ytp-color" }, [
      YTP.el("div", { class: "ytp-field ytp-color-row" }, [
        YTP.el("label", { text: label }),
        hex,
        swatch
      ]),
      palette
    ]);
  }

  const HIGHLIGHT_ANIMATIONS = [
    { value: "none", label: "Без анимации" },
    { value: "pulse", label: "Мягкий пульс (свечение)" },
    { value: "bounce", label: "Bouncing glow (свечение)" },
    { value: "flicker", label: "Мерцание (свечение)" },
    { value: "wave", label: "Волна текста" },
    { value: "pop", label: "Пружина (увеличение)" },
    { value: "slide", label: "Выезд снизу" },
    { value: "swing", label: "Качели" },
    { value: "hue", label: "Перелив цвета" },
    { value: "blink", label: "Мигание" },
    { value: "shake", label: "Лёгкая дрожь" },
    { value: "text-bounce", label: "Подпрыгивание" }
  ];

  function displayGroup(data, mutate) {
    const g = YTP.el("div", { class: "ytp-group ytp-display-group" });
    g.appendChild(YTP.el("div", { class: "ytp-group-title", text: "Отображение текста" }));
    g.appendChild(toggleField("Таймкоды цифрами", () => data.primary.timestamps, (v) => {
      mutate((d) => {
        d.primary.timestamps = v;
        d.secondary.timestamps = v;
      });
    }));
    g.appendChild(toggleField("Сплошной текст", () => data.primary.solid, (v) => {
      mutate((d) => {
        d.primary.solid = v;
        d.secondary.solid = v;
      });
    }));
    return g;
  }

  YTP.buildStyleGroup = function (data, key, onChange) {
    const cfg = () => data[key];
    const upd = (field, value, immediate) => { cfg()[field] = value; onChange(immediate); };
    const g = YTP.el("div", { class: "ytp-group", "data-group": key });
    g.appendChild(YTP.el("div", { class: "ytp-group-title", text: key === "primary" ? "Основной текст (сверху)" : "Перевод (снизу)" }));
    g.appendChild(selectField("Шрифт", YTP.FONTS, () => cfg().font, (v) => upd("font", v)));
    g.appendChild(sliderField("Размер", 10, 40, 1, () => cfg().size, (v) => upd("size", v), (v) => v + " px"));
    g.appendChild(sliderField("Межстрочный", 1, 2.4, 0.1, () => cfg().lineHeight, (v) => upd("lineHeight", v), (v) => v.toFixed(1)));
    g.appendChild(selectField("Насыщенность", YTP.WEIGHTS, () => cfg().weight, (v) => upd("weight", v)));
    g.appendChild(colorField("Цвет", () => cfg().color, (v) => upd("color", v, true)));
    g.appendChild(selectField("Выравнивание", YTP.ALIGNS, () => cfg().align, (v) => upd("align", v)));
    g.appendChild(sliderField("Ширина", 0, 120, 5, () => cfg().maxWidth, (v) => upd("maxWidth", v), (v) => v === 0 ? "вся" : v + " симв."));
    return g;
  };

  function previewBlock(data) {
    const pr = YTP.el("div", { class: "ytp-preview" });
    ["primary", "secondary"].forEach((k) => {
      pr.appendChild(YTP.el("div", {
        text: k === "primary" ? "Пример текста расшифровки." : "Пример перевода строки.",
        style: YTP.styleString(data[k])
      }));
    });
    return pr;
  }

  function supportBlock() {
    const destinations = [
      { label: "Lava.top · USD", url: "https://app.lava.top/products/1baf812c-3e4a-4081-a2c9-b58097fd2879/4e774d99-df14-479d-99cd-3945061cec54?currency=USD" },
      { label: "Boosty +", url: "https://boosty.to/sldk" },
      { label: "Boosty", url: "https://boosty.to/sldk/donate" },
      { label: "CloudTips", url: "https://pay.cloudtips.ru/p/15cbcdcb" },
      { label: "DaLink", url: "https://dalink.to/taika_suru" },
      { label: "DonatePay", url: "https://donatepay.ru/don/sldk" }
    ];
    const links = destinations.map((item) => YTP.el("a", {
      class: "ytp-support-link",
      href: item.url,
      target: "_blank",
      rel: "noopener noreferrer",
      text: item.label
    }));
    return YTP.el("details", { class: "ytp-support" }, [
      YTP.el("summary", { text: "Поддержать проект" }),
      YTP.el("p", { text: "Расширение бесплатное. Если оно полезно — поддержать автора можно по желанию." }),
      YTP.el("nav", { class: "ytp-support-links", "aria-label": "Способы поддержки" }, links),
      YTP.el("a", {
        class: "ytp-support-contact",
        href: "https://t.me/yadoku",
        target: "_blank",
        rel: "noopener noreferrer",
        text: "Связаться с автором в Telegram"
      })
    ]);
  }

  YTP.buildSettings = function (getData, mutate, onReload, onRebuild) {
    const box = YTP.el("div", { class: "ytp-settings" });
    const data = getData();

    box.appendChild(YTP.el("h4", { text: "Настройки" }));
    box.appendChild(toggleField("Расширение", () => data.enabled !== false,
      (v) => mutate((d) => { d.enabled = v; }, true)));
    box.appendChild(selectField("Язык интерфейса",
      [{ value: "auto", label: "Как в браузере" }].concat(YTP.langOptions()),
      () => data.uiLang || "auto",
      (v) => {
        mutate((d) => { d.uiLang = v; }, true);
        YTP.setUILang(v);
        if (onRebuild) onRebuild();
      }));
    box.appendChild(YTP.el("h4", { text: "Языки" }));
    box.appendChild(selectField("Основной язык",
      [{ value: "auto", label: "Авто (как на видео)" }].concat(YTP.langOptions()),
      () => data.primaryLang,
      (v) => { mutate((d) => { d.primaryLang = v; }); if (onReload) onReload(); }));
    box.appendChild(selectField("Двойная расшифровка",
      [{ value: "", label: "— выключена —" }].concat(YTP.langOptions()),
      () => data.secondaryLang,
      (v) => { mutate((d) => { d.secondaryLang = v; }); if (onReload) onReload(); }));
    box.appendChild(YTP.el("p", { class: "ytp-hint", text: "Перевод: сервер YouTube (tlang), а если он ограничил запрос — резервный Google Переводчик." }));

    box.appendChild(YTP.el("h4", { text: "Режим отображения" }));
    box.appendChild(displayGroup(data, mutate));

    box.appendChild(YTP.el("h4", { text: "Подсветка текущей реплики" }));
    const glowControls = YTP.el("div", { class: "ytp-highlight-controls" });
    const glowColor = colorField("Цвет свечения",
      () => data.highlight.color,
      (v) => { mutate((d) => { d.highlight.color = v; }, true); });
    glowControls.appendChild(glowColor);
    glowControls.appendChild(sliderField("Насыщенность", 8, 50, 1,
      () => Math.round(data.highlight.opacity * 100),
      (v) => { mutate((d) => { d.highlight.opacity = v / 100; }); },
      (v) => v + "%"));
    glowControls.appendChild(selectField("Анимация", HIGHLIGHT_ANIMATIONS,
      () => data.highlight.animation || "pulse",
      (v) => { mutate((d) => { d.highlight.animation = v; }); }));
    glowControls.appendChild(sliderField("Длительность анимации", 200, 2400, 100,
      () => Number(data.highlight.durationMs) || 1400,
      (v) => { mutate((d) => { d.highlight.durationMs = v; }); },
      (v) => (v / 1000).toFixed(1) + " с"));

    const activeTextColor = colorField("Цвет активного текста",
      () => data.highlight.textColor || "#ffd54f",
      (v) => { mutate((d) => { d.highlight.textColor = v; }, true); });
    const activeTextControls = YTP.el("div", { class: "ytp-active-text-controls" }, [activeTextColor]);
    glowControls.appendChild(toggleField("Менять цвет активного текста",
      () => data.highlight.textColorEnabled,
      (v) => { mutate((d) => { d.highlight.textColorEnabled = v; }); },
      (v) => disableControls(activeTextControls, !v)));
    glowControls.appendChild(activeTextControls);
    disableControls(activeTextControls, !data.highlight.textColorEnabled);
    box.appendChild(toggleField("Выделять по времени видео",
      () => data.highlight.enabled,
      (v) => { mutate((d) => { d.highlight.enabled = v; }); },
      (v) => disableControls(glowControls, !v)));
    disableControls(glowControls, !data.highlight.enabled);
    box.appendChild(glowControls);
    box.appendChild(YTP.el("p", {
      class: "ytp-hint",
      text: "Анимация проигрывается один раз при переходе к новой реплике. Длительность можно настроить."
    }));

    box.appendChild(YTP.el("h4", { text: "Поведение" }));
    box.appendChild(toggleField("Открывать расшифровку автоматически", () => data.openOnLoad,
      (v) => mutate((d) => { d.openOnLoad = v; })));

    box.appendChild(YTP.el("h4", { text: "Стиль" }));
    box.appendChild(YTP.el("div", { class: "ytp-track-grid" }, [
      YTP.buildStyleGroup(data, "primary", (immediate) => mutate(() => {}, immediate)),
      YTP.buildStyleGroup(data, "secondary", (immediate) => mutate(() => {}, immediate))
    ]));

    const pw = YTP.el("div", { class: "ytp-group" }, [YTP.el("div", { class: "ytp-group-title", text: "Предпросмотр" }), previewBlock(data)]);
    box.appendChild(pw);

    box.appendChild(YTP.el("div", { class: "ytp-actions" }, [
      YTP.el("button", { class: "ytp-btn ytp-primary", type: "button", text: "Обновить", onclick: () => onReload && onReload() }),
      YTP.el("button", {
        class: "ytp-btn", type: "button", text: "Сбросить стили",
        onclick: () => {
          mutate((d) => {
            d.primary = Object.assign({}, YTP.DEFAULT_TRACK);
            d.secondary = Object.assign({}, YTP.DEFAULT_TRACK, { size: 14, color: "#cfd8dc" });
            d.highlight = Object.assign({}, YTP.DEFAULTS.highlight);
          }, true);
          /* Пересобрать панель, иначе поля цвета останутся со старыми значениями. */
          if (onRebuild) onRebuild();
        }
      }),
      YTP.el("button", {
        class: "ytp-btn", type: "button", text: "Закрыть",
        onclick: () => {
          box.hidden = true;
        }
      })
    ]));

    const support = supportBlock();
    if (document.body.classList.contains("ytp-options-page")) {
      support.open = true;
      box.prepend(support);
    } else box.appendChild(support);
    box.appendChild(YTP.el("a", { class: "ytp-support-contact", href: "privacy.html", target: "_blank", text: "Политика конфиденциальности" }));
    YTP.localizeDom(box);
    return box;
  };

  root.YTP = YTP;
})(typeof window !== "undefined" ? window : this);

(function () {
  "use strict";

  if (window.__ytpLoaded) return;
  window.__ytpLoaded = true;

  const YTP = window.YTP;
  if (!YTP) {
    console.error("[ytp] common.js не загрузился — расширение не работает");
    return;
  }

  const LN = YTP.LANG_NAMES;
  const el = YTP.el;

  const PANEL_SEL = "ytd-engagement-panel-section-list-renderer";
  const SEG_SEL = "transcript-segment-view-model, ytd-transcript-segment-renderer";
  const TS_SEL = ".ytwTranscriptSegmentViewModelTimestamp, .segment-timestamp";
  const TEXT_SEL = ".ytAttributedStringHost, [role='text'], .segment-text, yt-formatted-string";
  const A11Y_SEL = ".ytwTranscriptSegmentViewModelTimestampA11yLabel";

  const store = { data: YTP.cloneDefaults() };

  /* Текущие запросы перевода: ключ «видео|язык» → Promise.
     Не даёт запускать один и тот же перевод дважды. */
  const secondJobs = new Map();
  const highlightNodeIds = new WeakMap();
  let nextHighlightNodeId = 0;

  function highlightNodeKey(node) {
    let id = highlightNodeIds.get(node);
    if (!id) {
      id = ++nextHighlightNodeId;
      highlightNodeIds.set(node, id);
    }
    return id;
  }

  const state = {
    videoId: null,
    cues: [],
    second: [],
    secondLang: "",
    secondError: false,
    secondLoading: false,
    secondRetries: 0,
    secondRetryAt: 0,
    gtxFail: "",
    /* Язык видео (кэш по id) — для автоподмены языков сверху/снизу. */
    videoLangFor: "",
    videoLang: "",
    /* Момент последнего ручного скролла сплошного текста. */

    trDetail: "",
    lastStatus: 0,
    loading: false,
    note: "",
    token: 0,
    panel: null,
    own: null,
    toolbar: null,
    statusEl: null,
    statusText: null,
    searchOpen: false,
    searchButton: null,
    searchMode: "",
    searchFallback: null,
    searchFallbackInput: null,
    searchFallbackCount: null,
    searchMatches: [],
    searchMatchIndex: -1,
    hiddenNodes: null,
    transSig: "",
    processed: new WeakSet(),
    // основной язык: подменённый переводом текст реплик в панели
    primaryApplied: "",
    primarySig: "",
    primaryFailed: false,
    processedP: new WeakSet(),
    highlightNode: null,
    highlightNodes: [],
    highlightColorNodes: [],
    highlightSignature: "",
    highlightColorSignature: "",
    prevFirst: "",
    attempts: 0,
    opening: false,
    syncQueued: false,
    // для какого видео кнопка «Показать текст» уже нажималась — гарантия,
    // что мы не будем жать её повторно и панель не начнёт мигать
    pressedFor: null,
    lastExpandAt: 0,
    tracksFor: "",
    tracks: null,
    tracksHtmlFor: "",
    tracksHtml: null,
    solidLang: "primary",
    solidLanguageButton: null,

    syncCurrent: true,
    syncButton: null,
    tabsEl: null,
    tabs: { episodes: null, transcript: null },
    /* Панель когда-либо открывалась; можно открыть снова после
       сворачивания/разворачивания видео. */
    panelSeenAt: 0,
    lastReopenAt: 0,
    /* Видео, на котором пользователь сам закрыл панель, — не переоткрываем. */
    userClosedFor: null
  };

  const inlineStyleSnapshots = new WeakMap();
  const inlineStyleNodes = new Set();
  let renderTimer = null;

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  /* Сетевой запрос перевода без таймаута мог «зависнуть» навсегда —
     панель навсегда оставалась с надписью «загружается…». */
  function withTimeout(promise, ms, fallback) {
    return Promise.race([
      promise.catch(() => fallback),
      sleep(ms).then(() => fallback)
    ]);
  }

  /* Сетевые запросы YouTube без таймаута могли держать «Загрузка…»
     бесконечно. Ограничиваем каждый запрос по времени. */
  async function fetchWithTimeout(url, options, ms) {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), ms || 12000) : null;
    try {
      const opts = Object.assign({}, options || {});
      if (controller) opts.signal = controller.signal;
      return await fetch(url, opts);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function currentVideoId() {
    try {
      const u = new URL(location.href);
      if (u.pathname === "/watch") return u.searchParams.get("v") || null;
      if (u.pathname.startsWith("/shorts/")) return u.pathname.split("/")[2] || null;
      if (u.pathname.startsWith("/embed/")) return u.pathname.split("/")[2] || null;
    } catch (e) {}
    return null;
  }

  function visible(node) {
    if (!node) return false;
    const r = node.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function inOwnUi(node) {
    return Boolean(node.closest(".ytp-own"));
  }

  function press(node) {
    if (!node) return false;
    try { node.click(); return true; } catch (e) { return false; }
  }

  function panelOpen(panel) {
    if (!panel) return false;
    if (!panelMounted(panel)) return false;
    const r = panel.getBoundingClientRect();
    return r.height > 20 && r.width > 0;
  }

  /* Для подсветки достаточно, чтобы панель была смонтирована и не скрыта:
     getBoundingClientRect() может быть нулевым во время перерисовки YouTube,
     из-за чего подсветка гасла через мгновение после появления. */
  function panelMounted(panel) {
    if (!panel) return false;
    const vis = panel.getAttribute("visibility");
    if (vis === "ENGAGEMENT_PANEL_VISIBILITY_HIDDEN") return false;
    if (panel.hidden) return false;
    try {
      if (getComputedStyle(panel).display === "none") return false;
    } catch (e) {}
    return true;
  }

  /* Панель расшифровки бывает двух видов:
     1) отдельная панель с target-id «PAmodern_transcript_view» /
        «engagement-panel-searchable-transcript»;
     2) вкладка «Расшифровка видео» внутри общей панели «В этом видео» —
        у такого контейнера target-id вообще нет. Поэтому панель узнаём
        по признакам: нужный target-id, реплики внутри или выбранная
        вкладка расшифровки. */
  function isTranscriptPanel(p) {
    if (isEpisodesView(p)) return false;
    const tid = p.getAttribute("target-id") || "";
    if (/transcript/i.test(tid)) return true;
    if (p.querySelector(SEG_SEL)) return true;
    const tab = p.querySelector(
      "tp-yt-paper-tab[aria-selected='true'], [role='tab'][aria-selected='true']"
    );
    if (tab && /transcript|расшифров/i.test((tab.textContent || "") + " " + (tab.getAttribute("aria-label") || ""))) return true;
    return false;
  }

  function episodeControls(root = document) {
    const tabs = root.querySelectorAll("chip-view-model button, yt-chip-cloud-chip-renderer, tp-yt-paper-tab, [role='tab']:not(.ytp-tab-button)");
    if (tabs.length) return Array.from(tabs);
    return Array.from(root.querySelectorAll(
      "chip-view-model, yt-chip-shape, yt-chip-cloud-chip-renderer, yt-tab-shape, " +
      "tp-yt-paper-tab, button, [role='button'], [role='tab']"
    )).filter((node) => !inOwnUi(node) && !node.closest(".ytp-tools"));
  }

  function isEpisodesControl(node) {
    const labels = [
      node.getAttribute("aria-label"),
      node.getAttribute("title"),
      node.textContent
    ].filter(Boolean).map((value) => value.replace(/\s+/g, " ").trim().toLowerCase());
    return labels.some((label) =>
      /^(части|эпизоды|parts|episodes|chapters|главы)(?:$|\s|[(:])/.test(label)
    );
  }

  function isTranscriptControl(node) {
    const labels = [
      node.getAttribute("aria-label"),
      node.getAttribute("title"),
      node.textContent
    ].filter(Boolean).map((value) => value.replace(/\s+/g, " ").trim().toLowerCase());
    return labels.some((label) =>
      /^(расшифровка(\s+видео)?|transcript|video transcript)(?:$|\s|[(:])/.test(label)
    );
  }

  function episodesControlSelected(node) {
    let current = node;
    for (let i = 0; current && i < 3; i++, current = current.parentElement) {
      if (current.getAttribute("aria-selected") === "true" ||
          current.getAttribute("aria-pressed") === "true" ||
          current.getAttribute("aria-checked") === "true" ||
          current.getAttribute("aria-current") === "true") return true;
      if (/(^|\s)(selected|active|checked)(\s|$)/i.test(String(current.className || ""))) return true;
    }
    return false;
  }

  function findModeControl(kind) {
    if (!state.panel || !state.panel.isConnected || !panelMounted(state.panel)) return null;
    for (const node of episodeControls(state.panel)) {
      const match = kind === "episodes" ? isEpisodesControl(node) : isTranscriptControl(node);
      if (!match) continue;
      const action = node.matches("button, [role='button'], [role='tab']")
        ? node
        : node.querySelector("button, [role='button'], [role='tab']") ||
          node.closest("button, [role='button'], [role='tab']") ||
          node;
      if (action && !action.closest('[disabled], [aria-disabled="true"], [hidden], [inert], [aria-hidden="true"]')) return action;
    }
    return null;
  }

  function isEpisodesView(panel) {
    const selected = episodeControls(panel).find(node =>
      (isTranscriptControl(node) || isEpisodesControl(node)) && episodesControlSelected(node));
    if (selected) return isEpisodesControl(selected);
    const visibleTranscript = panel.querySelector(SEG_SEL);
    if (visibleTranscript) return false;
    /* Панель глав YouTube узнаём и по target-id: у неё бывают разные
       внутренние рендереры, поэтому одних классов недостаточно. */
    const tid = panel.getAttribute("target-id") || "";
    if (/macro-markers|chapters|chronology/i.test(tid)) return true;

    const visibleChapters = Array.from(panel.querySelectorAll(
      ".ytwMacroMarkersPanelItemViewModelHost, ytd-macro-markers-list-renderer, " +
      "ytd-macro-marker-renderer, ytd-macro-markers-list-item-renderer"
    )).some(visible);
    if (visibleChapters) return true;
    return false;
  }

  function findPanel() {
    const all = document.querySelectorAll(PANEL_SEL);
    let best = null;
    let bestSegs = -1;
    for (const p of all) {
      if (!panelOpen(p) || !isTranscriptPanel(p)) continue;
      const segs = p.querySelectorAll(SEG_SEL).length;
      if (segs > bestSegs) {
        best = p;
        bestSegs = segs;
      }
    }
    return best;
  }

  /* Панель «В этом видео» в режиме «Эпизоды». Нужна, чтобы шапка с нашими
     кнопками оставалась смонтированной при переключении вкладки и кнопки
     не прыгали с места на место. */
  function findEpisodesPanel() {
    const all = document.querySelectorAll(PANEL_SEL);
    for (const p of all) {
      if (!panelOpen(p)) continue;
      if (isTranscriptPanel(p)) continue;
      if (isEpisodesView(p)) return p;
    }
    return null;
  }

  function findShowButton() {
    const wanted = [
      "показать текст видео", "показать расшифровку", "показать текст",
      "show transcript", "show video transcript", "show text"
    ];
    const nodes = document.querySelectorAll("button, [role='button']");
    for (const node of nodes) {
      if (inOwnUi(node)) continue;
      const label = (node.getAttribute("aria-label") || node.getAttribute("title") || "")
        .replace(/\s+/g, " ").trim().toLowerCase();
      if (/hide|close|скрыть|закрыть|свернуть/.test(label)) continue;
      const t = ((node.textContent || "").replace(/\s+/g, " ").trim() || label).toLowerCase();
      if (!wanted.includes(t) && !wanted.includes(label)) continue;
      if (!visible(node)) continue;
      return node.closest("button") || node;
    }
    const bySect = document.querySelector(
      "ytd-video-description-transcript-section-renderer #primary-button button, " +
      "ytd-video-description-transcript-section-renderer yt-button-shape button"
    );
    if (bySect && visible(bySect)) return bySect.closest("button") || bySect;
    return null;
  }

  function expandDescription() {
    // В DOM бывает несколько кнопок #expand: часть — скрытые шаблоны.
    // Берём первую ВИДИМУЮ и только если она «развернуть», а не «свернуть»,
    // иначе повторное нажатие схлопнет описание.
    const now = Date.now();
    if (state.lastExpandAt && now - state.lastExpandAt < 5000) return false;
    const nodes = document.querySelectorAll(
      "ytd-text-inline-expander #expand, ytd-text-inline-expander yt-button-shape#expand button, tp-yt-paper-button#expand"
    );
    for (const node of nodes) {
      if (!visible(node)) continue;
      const t = (node.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
      if (/less|сверн|скрыть/.test(t)) return false;
      if (!/more|ещ|разверн|показать/.test(t)) return false;
      state.lastExpandAt = now;
      press(node);
      return true;
    }
    return false;
  }

  /* Разные копии расширения (старая и новая) работают в изолированных
     мирах и не видят переменные друг друга, но видят DOM. Метка на <html>
     не даёт им нажать кнопку-переключатель дважды подряд — именно это
     вызывало «открывается и закрывается». */
  function claimPress(id) {
    try {
      const raw = document.documentElement.getAttribute("data-ytp-press");
      if (raw) {
        const p = JSON.parse(raw);
        if (p && p.id === id && Date.now() - p.at < 8000) return false;
      }
      document.documentElement.setAttribute(
        "data-ytp-press",
        JSON.stringify({ id: id, at: Date.now() })
      );
    } catch (e) {}
    return true;
  }

  async function ensurePanel(timeoutMs) {
    let panel = findPanel();
    if (panel) return panel;

    const id = currentVideoId();
    const end = Date.now() + (timeoutMs || 15000);

    while (Date.now() < end) {
      panel = findPanel();
      if (panel) return panel;

      // Кнопку жмём не более одного раза на видео. Если панель не открылась
      // (нет субтитров, кнопка ещё не готова) — просто ждём, но НЕ жмём снова:
      // повторное нажатие по переключателю закрывает уже открытую панель.
      if (state.pressedFor !== id) {
        let btn = findShowButton();
        if (!btn) {
          if (expandDescription()) {
            await sleep(500);
            btn = findShowButton();
          }
        }
        if (btn) {
          panel = findPanel();
          if (panel) return panel;
          if (claimPress(id)) press(btn);
          state.pressedFor = id;
        }
      }
      await sleep(300);
    }
    return findPanel();
  }

  function parseTime(text) {
    if (!text) return null;
    const m = String(text).trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{2})$/);
    if (!m) return null;
    const h = m[1] ? Number(m[1]) : 0;
    return ((h * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000;
  }

  function segStart(node) {
    const ts = node.querySelector(TS_SEL);
    if (ts) {
      const v = parseTime(ts.textContent);
      if (v !== null) return v;
    }
    const divs = node.querySelectorAll("div[aria-hidden='true']");
    for (const d of divs) {
      const v = parseTime(d.textContent);
      if (v !== null) return v;
    }
    return null;
  }

  function segText(node) {
    const holder = node.querySelector(TEXT_SEL);
    if (holder) return (holder.textContent || "").replace(/\s+/g, " ").trim();
    const clone = node.cloneNode(true);
    clone.querySelectorAll(TS_SEL + ", " + A11Y_SEL + ", .ytp-trans").forEach((n) => n.remove());
    return (clone.textContent || "").replace(/\s+/g, " ").trim();
  }

  function readSegments(panel) {
    const out = [];
    panel.querySelectorAll(SEG_SEL).forEach((node) => {
      const text = segText(node);
      if (!text) return;
      out.push({ start: segStart(node), text });
    });
    return out;
  }

  /* ---------- источники субтитров ---------- */

  function extractJson(text, marker) {
    const i = text.indexOf(marker);
    if (i < 0) return null;
    const start = text.indexOf("{", i);
    if (start < 0) return null;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let k = start; k < text.length; k++) {
      const ch = text.charAt(k);
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          try { return JSON.parse(text.slice(start, k + 1)); } catch (e) { return null; }
        }
      }
    }
    return null;
  }

  function getCaptionTracks() {
    const id = currentVideoId();
    if (state.tracksFor === id) return state.tracks;
    state.tracksFor = id;
    state.tracks = null;

    // 1) глобальный объект страницы
    try {
      const g = window.ytInitialPlayerResponse;
      const vd = g && g.videoDetails;
      if (g && vd && (!id || vd.videoId === id)) {
        const renderer = g.captions && g.captions.playerCaptionsTracklistRenderer;
        if (renderer && renderer.captionTracks && renderer.captionTracks.length) {
          state.tracks = renderer.captionTracks;
          return state.tracks;
        }
      }
    } catch (e) {}

    // 2) разбор script-тегов
    const scripts = document.getElementsByTagName("script");
    for (let i = 0; i < scripts.length; i++) {
      const t = scripts[i].textContent || "";
      if (t.indexOf("captionTracks") < 0) continue;
      const data = extractJson(t, "ytInitialPlayerResponse");
      if (!data) continue;
      const vd = data.videoDetails || {};
      if (id && vd.videoId && vd.videoId !== id) continue;
      const renderer = data.captions && data.captions.playerCaptionsTracklistRenderer;
      if (renderer && renderer.captionTracks && renderer.captionTracks.length) {
        state.tracks = renderer.captionTracks;
        return state.tracks;
      }
    }
    return null;
  }

  async function fetchTracksFromHtml(videoId) {
    try {
      const res = await fetchWithTimeout("https://www.youtube.com/watch?v=" + encodeURIComponent(videoId) + "&hl=en", { credentials: "include" }, 12000);
      if (!res.ok) return null;
      const html = await res.text();
      const data = extractJson(html, "ytInitialPlayerResponse");
      if (!data) return null;
      const renderer = data.captions && data.captions.playerCaptionsTracklistRenderer;
      if (renderer && renderer.captionTracks && renderer.captionTracks.length) return renderer.captionTracks;
    } catch (e) {}
    return null;
  }

  async function resolveTracks(videoId) {
    const dom = getCaptionTracks();
    if (dom) return dom;
    if (state.tracksHtmlFor === videoId && state.tracksHtml) return state.tracksHtml;
    const web = await fetchTracksFromHtml(videoId);
    if (web) {
      state.tracksHtmlFor = videoId;
      state.tracksHtml = web;
    }
    return web;
  }

  function trackUrl(baseUrl, tlang) {
    let u = String(baseUrl || "");
    if (!u) return "";
    u = u.replace(/([?&])fmt=[^&]*/g, "$1");
    u = u.replace(/([?&])tlang=[^&]*/g, "$1");
    u = u.replace(/[?&]+$/, "");
    u += (u.indexOf("?") >= 0 ? "&" : "?") + "fmt=json3";
    if (tlang) u += "&tlang=" + encodeURIComponent(tlang);
    return u;
  }

  function parseJson3(text) {
    if (!text || !text.trim()) return null;
    let data;
    try { data = JSON.parse(text); } catch (e) { return null; }
    if (!data || !Array.isArray(data.events)) return null;
    const cues = [];
    data.events.forEach((ev) => {
      if (!ev.segs || !ev.segs.length) return;
      const t = ev.segs.map((s) => s.utf8 || "").join("").replace(/\s+/g, " ").trim();
      if (!t) return;
      cues.push({ start: ev.tStartMs || 0, duration: ev.dDurationMs || 0, text: t });
    });
    if (!cues.length) return null;
    cues.sort((a, b) => a.start - b.start);
    return cues;
  }

  async function fetchUrl(url) {
    if (!url) return null;
    try {
      const res = await fetchWithTimeout(url, { credentials: "include" }, 12000);
      state.lastStatus = res.status;
      if (!res.ok) return null;
      const cues = parseJson3(await res.text());
      if (!cues) state.lastStatus = state.lastStatus === 200 ? 0 : state.lastStatus;
      return cues;
    } catch (e) {
      state.lastStatus = -1;
      return null;
    }
  }

  function apiUrl(videoId, lang, tlang, kind) {
    const params = new URLSearchParams({ v: videoId, fmt: "json3" });
    if (lang) params.set("lang", lang);
    if (kind) params.set("kind", kind);
    if (tlang) params.set("tlang", tlang);
    return "https://www.youtube.com/api/timedtext?" + params.toString();
  }

  async function fetchList(videoId) {
    try {
      const res = await fetchWithTimeout("https://www.youtube.com/api/timedtext?type=list&v=" + encodeURIComponent(videoId), { credentials: "include" }, 8000);
      if (!res.ok) return [];
      const txt = await res.text();
      if (!txt.trim()) return [];
      const doc = new DOMParser().parseFromString(txt, "text/xml");
      return Array.from(doc.querySelectorAll("track"))
        .map((t) => ({ code: t.getAttribute("lang_code"), kind: t.getAttribute("kind") || "", url: t.getAttribute("url") || "" }))
        .filter((t) => t.code);
    } catch (e) {
      return [];
    }
  }

  async function fetchPrimaryByApi(videoId) {
    const pl = store.data.primaryLang;
    if (pl && pl !== "auto") {
      const direct = await fetchUrl(apiUrl(videoId, pl, null));
      if (direct) return direct;
    }
    const tracks = await resolveTracks(videoId);
    if (tracks) {
      for (const t of tracks) {
        const cues = await fetchUrl(trackUrl(t.baseUrl, null));
        if (cues) return cues;
      }
    }
    const list = await fetchList(videoId);
    for (const t of list) {
      const cues = await fetchUrl(apiUrl(videoId, t.code, null, t.kind));
      if (cues) return cues;
    }
    return null;
  }

  function langMatch(code, want) {
    if (!code || !want) return false;
    if (code === want) return true;
    return String(code).split("-")[0] === String(want).split("-")[0];
  }

  /* Язык самого видео: дорожка ASR (распознанная речь) надёжнее всего,
     иначе первая доступная дорожка субтитров. Результат кэшируется по id
     — но только когда язык реально найден: провал не кэшируем, иначе
     одна неудачная попытка отключала автоподмену языков на всё видео. */
  async function resolveVideoLang(videoId) {
    if (state.videoLangFor === videoId) return state.videoLang;
    let code = "";
    const cached = await localTrack(videoId, "");
    if (cached?.videoLang) {
      state.videoLangFor = videoId;
      state.videoLang = cached.videoLang;
      return cached.videoLang;
    }
    const tracks = await resolveTracks(videoId);
    if (tracks && tracks.length) {
      const asr = tracks.find((t) => t && t.kind === "asr" && t.languageCode);
      const plain = tracks.find((t) => t && t.languageCode);
      code = (asr && asr.languageCode) || (plain && plain.languageCode) || "";
    }
    if (!code) {
      const list = await fetchList(videoId);
      const asr = list.find((t) => t && t.kind === "asr");
      code = (asr && asr.code) || (list[0] && list[0].code) || "";
    }
    /* Резерв: спрашиваем переводчик об исходном языке первых реплик. */
    if (!code && state.cues.length) {
      const sample = state.cues.slice(0, 3).map((c) => c.text);
      const g = await withTimeout(translateLines(sample, "en"), 25000, null);
      if (g && g.src) code = g.src;
    }
    if (!code) return "";
    state.videoLangFor = videoId;
    state.videoLang = String(code).toLowerCase();
    return state.videoLang;
  }

  /* Настройки превращаются в пару «сверху / снизу».
     Если мой язык («Основной язык») отличается от языка видео — языки
     меняются местами: сверху остаётся язык видео, снизу уходит мой язык.
     Работает для любой пары языков. */
  async function effectiveTargets(videoId) {
    const pl = store.data.primaryLang;
    const sl = store.data.secondaryLang;
    if ((!pl || pl === "auto") && !sl) {
      return { swap: false, videoLang: "", top: pl || "auto", bottom: "" };
    }
    const videoLang = await resolveVideoLang(videoId);
    const swap = Boolean(pl && pl !== "auto" && videoLang && !langMatch(pl, videoLang));
    const top = swap ? videoLang : pl;
    let bottom = swap ? (pl || sl || "") : (sl || "");
    /* Перевод на язык самого видео не нужен: снизу дублировалось бы то,
       что уже написано сверху (частый случай — оба языка русские). */
    if (bottom && videoLang && langMatch(bottom, videoLang)) bottom = "";
    return { swap, videoLang, top, bottom };
  }

  /* Одинаковый ли текст у дорожки и у нативных реплик (первые ~80 символов).
     Нужно, чтобы в режиме автоподмены не подменять текст сам на себя. */
  function sameCues(a, b) {
    const head = (arr) => {
      let s = "";
      for (const c of arr || []) {
        s += (c && c.text ? c.text : "") + " ";
        if (s.length > 240) break;
      }
      return s.replace(/\s+/g, " ").trim().toLowerCase().slice(0, 80);
    };
    const x = head(a);
    const y = head(b);
    if (x.length < 30 || y.length < 30) return false;
    if (x === y) return true;
    return x.indexOf(y.slice(0, 40)) >= 0 || y.indexOf(x.slice(0, 40)) >= 0;
  }

  /* Дорожка субтитров именно на выбранном языке (если у видео есть). */
  async function fetchPrimaryTrack(videoId, lang) {
    const tracks = await resolveTracks(videoId);
    if (tracks) {
      for (const t of tracks) {
        if (!langMatch(t.languageCode, lang)) continue;
        const cues = await fetchUrl(trackUrl(t.baseUrl, null));
        if (cues && cues.length) return cues;
      }
    }
    const direct = await fetchUrl(apiUrl(videoId, lang, null));
    return direct && direct.length ? direct : null;
  }

  async function tryTranslation(videoId, target) {
    const tracks = await resolveTracks(videoId);
    if (tracks && tracks.length) {
      const src = tracks[0];
      if (src && src.languageCode !== target) {
        const cues = await fetchUrl(trackUrl(src.baseUrl, target));
        if (cues) return cues;
      }
      for (const t of tracks) {
        if (!t || t.languageCode === target) continue;
        const cues = await fetchUrl(trackUrl(t.baseUrl, target));
        if (cues) return cues;
      }
    }

    const sources = [];
    if (store.data.primaryLang && store.data.primaryLang !== "auto") {
      sources.push({ code: store.data.primaryLang, kind: "" });
    }
    const list = await fetchList(videoId);
    list.forEach((t) => sources.push({ code: t.code, kind: t.kind }));
    ["ru", "en", "de", "fr", "es"].forEach((c) => sources.push({ code: c, kind: "" }));

    const tried = new Set();
    for (const s of sources) {
      if (!s.code || s.code === target) continue;
      const key = s.code + "|" + s.kind;
      if (tried.has(key)) continue;
      tried.add(key);
      const cues = await fetchUrl(apiUrl(videoId, s.code, target, s.kind));
      if (cues) return cues;
    }
    return null;
  }

  async function localTrack(id, lang, cues, videoLang) {
    try {
      return await browser.runtime.sendMessage({ type: "ytp-track", id, lang, cues, videoLang });
    } catch { return null; }
  }

  function validTrack(cues) {
    return Array.isArray(cues) && cues.length > 0 && cues.every(c =>
      c && Number.isFinite(c.start) && typeof c.text === "string" && c.text.trim());
  }

  async function fetchTranslation(videoId, target, srcCues, videoLang) {
    const saved = await localTrack(videoId, target);
    if (validTrack(saved?.cues)) return saved.cues;
    const cues = await downloadTranslation(videoId, target, srcCues);
    if (validTrack(cues)) await localTrack(videoId, target, cues, videoLang);
    return cues;
  }

  async function downloadTranslation(videoId, target, srcCues) {
    state.trDetail = "";
    /* YouTube tlang отдаёт перевод целиком или ничего. Не ждём его
       десятки секунд: 10 секунд на попытку, затем сразу Google. */
    const cues = await withTimeout(tryTranslation(videoId, target), 10000, null);
    if (cues && cues.length) return cues;

    // Резерв: timedtext YouTube недоступен (429/пустой ответ) —
    // переводим текст реплик через Google Переводчик (gtx).
    const src = srcCues && srcCues.length ? srcCues : state.cues;
    if (src.length) {
      const g = await translateLines(src.map((c) => c.text), target);
      if (g && g.lines.length === src.length) {
        return src.map((c, i) => ({ start: c.start, text: g.lines[i] }));
      }
    }

    // Ничего не вышло — объясняем причину последней попытки.
    if (state.lastStatus === -1) state.trDetail = "net";
    else if (state.lastStatus === 429 || state.lastStatus === 403) state.trDetail = "blocked";
    else {
      const hasTracks = !!(await resolveTracks(videoId));
      if (!hasTracks && !(await fetchList(videoId)).length) state.trDetail = "no-tracks";
      else state.trDetail = "unavailable";
    }
    return null;
  }

  /* ---------- резервный переводчик (Google gtx) ----------
     YouTube timedtext периодически отвечает 429 или пустым ответом.
     Тогда переводим текст реплик через тот endpoint, что использует
     Google Переводчик. Работает прямо со страницы, без ключей. */

  function gtxBatches(texts) {
    const out = [];
    let cur = [];
    let len = 0;
    for (const t of texts) {
      const line = t || "";
      /* Ограничения Google: длиннее ~3000 символов или больше 30 строк
         в URL — отвечает HTTP 400. Держимся с запасом. */
      if (cur.length && (len + line.length > 2800 || cur.length >= 25)) {
        out.push(cur);
        cur = [];
        len = 0;
      }
      cur.push(line);
      len += line.length + 1;
    }
    if (cur.length) out.push(cur);
    return out;
  }

  async function gtxOne(lines, target, sl) {
    const url =
      "https://translate.googleapis.com/translate_a/single?client=gtx" +
      "&sl=" + encodeURIComponent(sl || "auto") +
      "&tl=" + encodeURIComponent(target) +
      "&dt=t&q=" + encodeURIComponent(lines.join("\n"));
    let data;
    try {
      const res = await fetchWithTimeout(url, {}, 12000);
      state.lastStatus = res.status;
      if (!res.ok) return null;
      data = await res.json();
    } catch (e) {
      state.lastStatus = -1;
      return null;
    }
    if (!data || !Array.isArray(data[0])) { state.gtxFail = "shape http=" + state.lastStatus; return null; }
    const joined = data[0].map((x) => (x && x[0] != null ? x[0] : "")).join("");
    const parts = joined.split("\n");
    // Число строк должно совпасть точно, иначе результат нельзя
    // поставить по месту — такую пачку не берём.
    if (parts.length !== lines.length) {
      state.gtxFail = "mismatch " + parts.length + "/" + lines.length + " http=" + state.lastStatus;
      return null;
    }
    state.gtxFail = "";
    return { lines: parts, src: typeof data[2] === "string" ? data[2] : "" };
  }

  /* Переводит массив строк. Возвращает { lines, src } или null:
     src — определённый переводчиком исходный язык (по первой пачке).
     Пустые строки не отправляем: Google их схлопывает, из-за чего
     число строк переставало совпадать и пачка отвергалась целиком. */
  async function gtxTranslate(texts, target) {
    state.gtxFail = "";
    const slots = [];
    const compact = [];
    texts.forEach((t, i) => {
      const s = String(t == null ? "" : t).replace(/\s+/g, " ").trim();
      if (s) {
        slots.push(i);
        compact.push(s);
      }
    });
    const filled = texts.map(() => "");
    if (!compact.length) return { lines: filled, src: "" };

    const batches = gtxBatches(compact);
    const done = [];
    let sl = "auto";
    let src = "";
    for (let i = 0; i < batches.length; i++) {
      let r = null;
      for (let attempt = 0; attempt < 3 && !r; attempt++) {
        if (attempt) await sleep(800 * attempt);
        r = await gtxOne(batches[i], target, sl);
      }
      if (!r) { state.gtxFail = state.gtxFail || "batch " + i + " http=" + state.lastStatus; return null; }
      if (!src && r.src) src = r.src;
      if (sl === "auto" && r.src) sl = r.src;
      for (const line of r.lines) done.push(line);
      if (i < batches.length - 1) await sleep(200);
    }
    if (done.length !== slots.length) return null;
    slots.forEach((at, i) => { filled[at] = done[i]; });
    return { lines: filled, src };
  }

  /* ---------- резервный переводчик (Google clients5) ----------
     translate.googleapis.com регулярно отвечает 429 (особенно после
     нескольких подряд запросов). Endpoint clients5 отдаёт тот же перевод
     отдельными q-параметрами: строки не склеиваются и не теряются. */

  function clients5Batches(texts) {
    const out = [];
    let cur = [];
    let len = 0;
    for (const t of texts) {
      const line = t || "";
      if (cur.length && (len + line.length > 1700 || cur.length >= 20)) {
        out.push(cur);
        cur = [];
        len = 0;
      }
      cur.push(line);
      len += line.length + 1;
    }
    if (cur.length) out.push(cur);
    return out;
  }

  async function clients5One(lines, target, sl) {
    const params = new URLSearchParams({
      client: "dict-chrome-ex",
      sl: sl || "auto",
      tl: target
    });
    lines.forEach((line) => params.append("q", line));
    let data;
    try {
      const res = await fetchWithTimeout(
        "https://clients5.google.com/translate_a/t?" + params.toString(),
        {},
        12000
      );
      state.lastStatus = res.status;
      if (!res.ok) return null;
      data = await res.json();
    } catch (e) {
      state.lastStatus = -1;
      return null;
    }
    if (!Array.isArray(data) || data.length !== lines.length) {
      state.gtxFail = "clients5 shape http=" + state.lastStatus;
      return null;
    }
    const out = data.map((item) => {
      if (Array.isArray(item)) return String(item[0] == null ? "" : item[0]);
      return String(item == null ? "" : item);
    });
    if (out.some((line) => !line)) return null;
    let src = "";
    if (Array.isArray(data[0]) && typeof data[0][1] === "string") src = data[0][1];
    state.gtxFail = "";
    return { lines: out, src };
  }

  async function clients5Translate(texts, target) {
    const slots = [];
    const compact = [];
    texts.forEach((t, i) => {
      const s = String(t == null ? "" : t).replace(/\s+/g, " ").trim();
      if (s) {
        slots.push(i);
        compact.push(s);
      }
    });
    const filled = texts.map(() => "");
    if (!compact.length) return { lines: filled, src: "" };

    const batches = clients5Batches(compact);
    const results = new Array(batches.length);
    let sl = "auto";
    let src = "";
    /* Три пачки параллельно: длинная расшифровка переводится заметно
       быстрее, но без десятков одновременных запросов. */
    const CONCURRENCY = 3;
    for (let start = 0; start < batches.length; start += CONCURRENCY) {
      const slice = batches.slice(start, start + CONCURRENCY);
      const part = await Promise.all(slice.map(async (batch) => {
        let r = null;
        for (let attempt = 0; attempt < 2 && !r; attempt++) {
          if (attempt) await sleep(400);
          r = await clients5One(batch, target, sl);
        }
        return r;
      }));
      for (let i = 0; i < part.length; i++) {
        const r = part[i];
        if (!r) return null;
        results[start + i] = r;
        if (!src && r.src) src = r.src;
        if (sl === "auto" && r.src) sl = r.src;
      }
      if (start + CONCURRENCY < batches.length) await sleep(100);
    }
    const done = [];
    for (const r of results) {
      for (const line of r.lines) done.push(line);
    }
    if (done.length !== slots.length) return null;
    slots.forEach((at, i) => { filled[at] = done[i]; });
    return { lines: filled, src };
  }

  /* Перевод одним вызовом: сначала надёжный clients5, затем gtx. */
  async function translateLines(texts, target) {
    const fast = await clients5Translate(texts, target);
    if (fast) return fast;
    return gtxTranslate(texts, target);
  }

  /* ---------- геометрия панели ---------- */

  function mountRoot(panel) {
    const content = panel.querySelector("#content");
    if (content) return content;
    const seg = panel.querySelector(SEG_SEL);
    if (seg) {
      let node = seg;
      while (node.parentElement && node.parentElement !== panel) node = node.parentElement;
      if (node.parentElement) return node.parentElement;
    }
    return panel;
  }

  function nativeList(panel) {
    const all = panel.querySelectorAll(SEG_SEL);
    if (!all.length) return null;

    const list = panel.querySelector("yt-section-list-renderer");
    if (list && list.querySelectorAll(SEG_SEL).length === all.length) return list;

    const contents = panel.querySelector(".ytSectionListRendererContents");
    if (contents && contents.querySelectorAll(SEG_SEL).length === all.length) return contents;

    const root = mountRoot(panel);
    let node = all[0];
    while (node.parentElement && node.parentElement !== panel && node.parentElement !== root) {
      const parent = node.parentElement;
      if (parent.querySelectorAll(SEG_SEL).length <= 1) break;
      node = parent;
    }
    return node;
  }

  function setNativeHidden(hidden) {
    const panel = state.panel;
    if (!panel) return;

    if (!hidden) {
      (state.hiddenNodes || []).forEach((n) => {
        removeInlineProperty(n, "display");
      });
      state.hiddenNodes = [];
      return;
    }

    const all = Array.from(panel.querySelectorAll(SEG_SEL));
    if (!all.length) return;

    const list = nativeList(panel);
    const root = mountRoot(panel);
    const covers = list && list !== root && list.querySelectorAll(SEG_SEL).length === all.length;

    if (covers) {
      const ls = st(list);
      if (ls) {
        const already = state.hiddenNodes && state.hiddenNodes.length === 1 && state.hiddenNodes[0] === list;
        if (already && ls.getPropertyValue("display") === "none") return;
        setInlineImportant(list, "display", "none");
        state.hiddenNodes = [list];
        return;
      }
    }

    const current = state.hiddenNodes || [];
    if (current.length === all.length && current.every((n) => {
      const s = st(n);
      return n.isConnected && s && s.getPropertyValue("display") === "none";
    })) return;
    state.hiddenNodes = [];
    all.forEach((n) => {
      if (!st(n) && !n.setAttribute) return;
      setInlineImportant(n, "display", "none");
      state.hiddenNodes.push(n);
    });
  }

  /* ---------- стили реплик (inline, приоритет important) ---------- */

  const TEXT_ALL =
    ".ytAttributedStringHost, .ytAttributedStringHost *, " +
    "[role='text'], [role='text'] *, " +
    ".segment-text, .segment-text *, " +
    "yt-formatted-string, yt-formatted-string *";

  /* У части элементов YouTube (например, yt-attributed-string) свойство
     style — не CSSStyleDeclaration, а Symbol: обращение к нему бросает
     TypeError и обрывает всю обработку. Поэтому каждый чужой узел
     проверяем через st(). */
  function st(n) {
    const s = n && n.style;
    return s && typeof s.setProperty === "function" ? s : null;
  }

  function readInlineDeclaration(node, property) {
    const style = st(node);
    if (style) {
      const value = style.getPropertyValue(property);
      return { present: value !== "", value, priority: style.getPropertyPriority(property) };
    }
    if (!node || !node.getAttribute) return { present: false, value: "", priority: "" };
    const escaped = property.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const found = (node.getAttribute("style") || "").match(
      new RegExp("(?:^|;)\\s*" + escaped + "\\s*:\\s*([^;]*)", "i")
    );
    if (!found) return { present: false, value: "", priority: "" };
    const raw = found[1].trim();
    const important = /\s*!important\s*$/i.test(raw);
    return {
      present: true,
      value: raw.replace(/\s*!important\s*$/i, "").trim(),
      priority: important ? "important" : ""
    };
  }

  function rememberInlineDeclaration(node, property) {
    if (!node) return;
    let snapshot = inlineStyleSnapshots.get(node);
    if (!snapshot) {
      snapshot = new Map();
      inlineStyleSnapshots.set(node, snapshot);
      inlineStyleNodes.add(node);
    }
    if (!snapshot.has(property)) snapshot.set(property, readInlineDeclaration(node, property));
  }

  function writeInlineDeclaration(node, property, declaration) {
    const style = st(node);
    if (style) {
      if (declaration.present) style.setProperty(property, declaration.value, declaration.priority);
      else style.removeProperty(property);
      return;
    }
    if (!node || !node.getAttribute || !node.setAttribute) return;
    const escaped = property.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp("(^|;)\\s*" + escaped + "\\s*:[^;]*", "gi");
    let text = (node.getAttribute("style") || "")
      .replace(pattern, "$1")
      .replace(/;;+/g, ";")
      .replace(/^\s*;|;\s*$/g, "")
      .trim();
    if (declaration.present) {
      const value = declaration.value + (declaration.priority ? " !" + declaration.priority : "");
      text = (text ? text + "; " : "") + property + ": " + value;
    }
    if (text) node.setAttribute("style", text);
    else node.removeAttribute("style");
  }

  function restoreInlineOverrides(panel) {
    Array.from(inlineStyleNodes).forEach((node) => {
      if (!node.isConnected) {
        inlineStyleNodes.delete(node);
        inlineStyleSnapshots.delete(node);
        return;
      }
      if (panel && node !== panel && !panel.contains(node)) return;
      const snapshot = inlineStyleSnapshots.get(node);
      if (snapshot) {
        snapshot.forEach((declaration, property) => {
          writeInlineDeclaration(node, property, declaration);
        });
      }
      inlineStyleNodes.delete(node);
      inlineStyleSnapshots.delete(node);
    });
  }

  function setInlineImportant(node, property, value) {
    const targetValue = String(value).trim().toLowerCase();
    const style = st(node);
    if (style) {
      if (
        style.getPropertyValue(property).trim().toLowerCase() === targetValue &&
        style.getPropertyPriority(property) === "important"
      ) return;
      rememberInlineDeclaration(node, property);
      style.setProperty(property, value, "important");
      return;
    }
    // У некоторых YouTube custom elements свойство .style — Symbol.
    // Запись через атрибут style сохраняет обычную CSS-каскадность.
    if (!node || !node.getAttribute || !node.setAttribute) return;
    const escaped = property.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp("(^|;)\\s*" + escaped + "\\s*:[^;]*", "gi");
    const currentText = node.getAttribute("style") || "";
    const found = currentText.match(new RegExp("(?:^|;)\\s*" + escaped + "\\s*:\\s*([^;]*)", "i"));
    if (found && found[1].trim().toLowerCase() === targetValue + " !important") return;
    rememberInlineDeclaration(node, property);
    let text = currentText.replace(pattern, "$1");
    text = text.replace(/;;+/g, ";").replace(/^\s*;|;\s*$/g, "").trim();
    node.setAttribute("style", (text ? text + "; " : "") + property + ": " + value + " !important");
  }

  function removeInlineProperty(node, property) {
    const snapshot = node && inlineStyleSnapshots.get(node);
    if (snapshot && snapshot.has(property)) {
      writeInlineDeclaration(node, property, snapshot.get(property));
      snapshot.delete(property);
      if (!snapshot.size) {
        inlineStyleSnapshots.delete(node);
        inlineStyleNodes.delete(node);
      }
      return;
    }
    const style = st(node);
    if (style) {
      style.removeProperty(property);
      return;
    }
    if (!node || !node.getAttribute || !node.setAttribute) return;
    const escaped = property.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp("(^|;)\\s*" + escaped + "\\s*:[^;]*", "gi");
    const text = (node.getAttribute("style") || "")
      .replace(pattern, "$1")
      .replace(/;;+/g, ";")
      .replace(/^\s*;|;\s*$/g, "")
      .trim();
    if (text) node.setAttribute("style", text);
    else node.removeAttribute("style");
  }

  // New segments inherit these rules before their first paint.
  function applyNativeStyles() {
    const panel = state.panel;
    if (!panel) return;
    const cfg = store.data.primary;
    const vars = {
      font: cfg.font, size: cfg.size + "px", weight: String(cfg.weight),
      height: String(cfg.lineHeight), color: cfg.color, align: cfg.align,
      width: cfg.maxWidth > 0 ? cfg.maxWidth + "ch" : "none"
    };
    for (const [key, value] of Object.entries(vars)) {
      const name = "--bt-" + key;
      if (panel.style.getPropertyValue(name) !== value) panel.style.setProperty(name, value);
    }
    panel.classList.toggle("bt-no-time", !cfg.timestamps);
  }

  function highlightRgba(hex, alpha) {
    const match = String(hex || "").match(/^#([0-9a-f]{6})$/i);
    if (!match) return "rgba(255, 213, 79, " + alpha + ")";
    const value = parseInt(match[1], 16);
    return "rgba(" + ((value >> 16) & 255) + ", " + ((value >> 8) & 255) + ", " + (value & 255) + ", " + alpha + ")";
  }

  function clearPlaybackHighlight() {
    (state.highlightNodes || []).forEach((n) => {
      try {
        n.classList.remove("ytp-current", "ytp-active-text-color");
        stripAnimClasses(n);
      } catch (e) {}
    });
    if (state.highlightNode) {
      try { state.highlightNode.classList.remove("ytp-current"); } catch (e) {}
    }
    const hadTextOverride = (state.highlightColorNodes || []).length > 0;
    (state.highlightColorNodes || []).forEach((n) => {
      try { removeInlineProperty(n, "color"); } catch (e) {}
    });
    state.highlightNodes = [];
    state.highlightColorNodes = [];
    state.highlightSignature = "";
    state.highlightColorSignature = "";
    state.highlightNode = null;
    if (hadTextOverride && state.panel && state.panel.isConnected &&
        !(store.data.primary && store.data.primary.solid)) {
      try { applyNativeStyles(); } catch (e) {}
    }
  }

  /* Анимации свечения (text-shadow) и анимации самого текста (transform/
     opacity/color). Держим списки отдельно, чтобы класс не смешивал эффекты. */
  const GLOW_ANIMS = ["pulse", "bounce", "flicker"];
  const TEXT_ANIMS = ["wave", "pop", "slide", "swing", "hue", "blink", "shake", "text-bounce"];
  const GLOW_CLASSES = ["ytp-glow-none", "ytp-glow-pulse", "ytp-glow-bounce", "ytp-glow-flicker"];
  const TEXT_CLASSES = TEXT_ANIMS.map((a) => "ytp-text-anim-" + a);

  function stripAnimClasses(node) {
    try {
      node.classList.remove.apply(node.classList, GLOW_CLASSES.concat(TEXT_CLASSES));
    } catch (e) {}
  }

  function applyHighlightPresentation(nodes, solid, cfg) {
    const animation = ["none"].concat(GLOW_ANIMS, TEXT_ANIMS).includes(cfg.animation)
      ? cfg.animation : "pulse";
    const textColor = YTP.normalizeHex(cfg.textColor) || "#ffd54f";
    const signature = [
      solid ? "solid" : "native",
      animation,
      cfg.textColorEnabled ? textColor : "normal",
      Number(cfg.durationMs) || 1400,
      nodes.map(highlightNodeKey).join(",")
    ].join("|");
    const changed = signature !== state.highlightSignature;

    if (changed) {
      const next = new Set(nodes);
      (state.highlightNodes || []).forEach((n) => {
        if (next.has(n)) return;
        try {
          n.classList.remove("ytp-current", "ytp-active-text-color");
          stripAnimClasses(n);
        } catch (e) {}
      });

      const removedColor = (state.highlightColorNodes || []).some((n) => !next.has(n) || !cfg.textColorEnabled);
      if (removedColor) {
        (state.highlightColorNodes || []).forEach((n) => {
          if (!next.has(n) || !cfg.textColorEnabled) removeInlineProperty(n, "color");
        });
        state.highlightColorNodes = state.highlightColorNodes.filter((n) => next.has(n) && cfg.textColorEnabled);
        if (removedColor && !solid) applyNativeStyles();
      }

      nodes.forEach((n) => {
        stripAnimClasses(n);
        n.classList.add("ytp-current");
        if (GLOW_ANIMS.includes(animation)) n.classList.add("ytp-glow-" + animation);
        else if (TEXT_ANIMS.includes(animation)) n.classList.add("ytp-text-anim-" + animation);
        if (cfg.textColorEnabled) n.classList.add("ytp-active-text-color");
        else n.classList.remove("ytp-active-text-color");
      });
      state.highlightNodes = nodes;
      state.highlightNode = nodes[0] || null;
      state.highlightSignature = signature;
    } else {
      /* YouTube мог пересоздать узел реплики — класс анимации теряется,
         а сигнатура не меняется. Возвращаем нужный класс и убираем
         устаревшие, чтобы не накладывались две анимации. */
      const all = GLOW_CLASSES.concat(TEXT_CLASSES);
      nodes.forEach((n) => {
        if (!n.classList.contains("ytp-current")) n.classList.add("ytp-current");
        const cls = GLOW_ANIMS.includes(animation)
          ? "ytp-glow-" + animation
          : (TEXT_ANIMS.includes(animation) ? "ytp-text-anim-" + animation : "");
        all.forEach((c) => {
          if (c !== cls && n.classList.contains(c)) n.classList.remove(c);
        });
        if (cls && !n.classList.contains(cls)) n.classList.add(cls);
      });
    }

    const duration = Math.max(200, Math.min(2400, Number(cfg.durationMs) || 1400));
    if (state.panel.style.getPropertyValue("--ytp-glow-duration") !== duration + "ms") {
      state.panel.style.setProperty("--ytp-glow-duration", duration + "ms");
    }
    if (state.panel.style.getPropertyValue("--ytp-anim-duration") !== duration + "ms") {
      state.panel.style.setProperty("--ytp-anim-duration", duration + "ms");
    }
    if (state.panel.style.getPropertyValue("--ytp-current-text-color") !== textColor) {
      state.panel.style.setProperty("--ytp-current-text-color", textColor);
    }

    if (cfg.textColorEnabled) {
      const targets = [];
      nodes.forEach((node) => {
        if (solid) {
          targets.push(node);
        } else {
          targets.push(node);
          node.querySelectorAll(TEXT_ALL).forEach((n) => {
            if (!n.closest || !n.closest(".ytp-trans")) targets.push(n);
          });
        }
      });
      const uniqueTargets = Array.from(new Set(targets));
      const targetSignature = signature + "|" + uniqueTargets.length;
      (state.highlightColorNodes || []).forEach((n) => {
        if (!uniqueTargets.includes(n)) removeInlineProperty(n, "color");
      });
      /* applyNativeStyles() reasserts the base color each tick. Reapply the
         optional active color too; the helper avoids redundant DOM writes. */
      uniqueTargets.forEach((n) => setInlineImportant(n, "color", textColor));
      state.highlightColorNodes = uniqueTargets;
      state.highlightColorSignature = targetSignature;
    } else if (state.highlightColorNodes.length) {
      state.highlightColorNodes.forEach((n) => removeInlineProperty(n, "color"));
      state.highlightColorNodes = [];
      state.highlightColorSignature = "";
      if (!solid) applyNativeStyles();
    }


  }

  /* ---------- автоскролл сплошного текста ---------- */

  function findScrollBox(node) {
    let n = node && node.parentElement;
    while (n && n !== document.body) {
      let oy = "";
      try { oy = getComputedStyle(n).overflowY; } catch (e) {}
      if ((oy === "auto" || oy === "scroll") && (n.scrollHeight > n.clientHeight + 4 || n.matches(".ytSectionListRendererContents,.ytp-own-solid"))) return n;
      n = n.parentElement;
    }
    return null;
  }

  let centeredBox = null;
  function clearCenter() {
    if (!centeredBox) return;
    centeredBox.classList.remove("ytp-centered");
    centeredBox.style.removeProperty("--ytp-edge");
    centeredBox = null;
  }

  function ensureCurrentVisible(nodes) {
    const node = nodes.find(n => n.getClientRects().length);
    if (!node) return;
    const box = findScrollBox(node);
    if (!box || !state.panel.contains(box) || box.clientHeight < 40) return;
    if (centeredBox !== box) {
      clearCenter();
      centeredBox = box;
      box.classList.add("ytp-centered");
    }
    const cfg = store.data.primary;
    const line = parseFloat(getComputedStyle(node).lineHeight) || cfg.size * cfg.lineHeight;
    const shift = Math.min(2 * line, Math.max(0, (box.clientHeight - node.getBoundingClientRect().height) / 2));
    const edge = Math.ceil(box.clientHeight / 2 + shift) + "px";
    if (box.style.getPropertyValue("--ytp-edge") !== edge) box.style.setProperty("--ytp-edge", edge);
    const rect = node.getBoundingClientRect();
    const delta = (rect.top + rect.bottom) / 2 - box.getBoundingClientRect().top - box.clientHeight / 2 + shift;
    if (Math.abs(delta) > 1) box.scrollTop += delta;
  }

  function highlightStart(node) {
    if (node.hasAttribute && node.hasAttribute("data-ytp-start")) {
      const v = Number(node.getAttribute("data-ytp-start"));
      return Number.isFinite(v) ? v : null;
    }
    return segStart(node);
  }

  /* Follow the playback head: native segments or solid-mode paragraphs. */
  function applyPlaybackHighlight() {
    const cfg = store.data.highlight || YTP.DEFAULTS.highlight;
    if (!cfg.enabled && !state.syncCurrent) {
      clearPlaybackHighlight();
      return;
    }
    let panel = state.panel;
    /* YouTube пересоздаёт панель при переключении вкладок/перерисовке —
       старый узел отваливается, и подсветка «залипала» выключенной. */
    if (!panel || !panel.isConnected) {
      if (!ensureMount()) {
        clearPlaybackHighlight();
        return;
      }
      panel = state.panel;
    }
    if (!panelMounted(panel)) {
      clearPlaybackHighlight();
      return;
    }

    const video = document.querySelector("video.html5-main-video, video");
    if (!video || !Number.isFinite(video.currentTime)) {
      clearPlaybackHighlight();
      return;
    }

    const solid = Boolean(store.data.primary && store.data.primary.solid);
    const now = video.currentTime * 1000;
    const actives = [];
    let refStart = -1;
    let refEnd = null;

    if (solid) {
      /* В сплошном тексте бывает два блока (язык видео и мой язык) —
         подсвечиваем активное предложение в каждом из них. */
      const boxes = Array.from(panel.querySelectorAll(".ytp-own-solid .ytp-text"));
      for (const box of boxes) {
        const spans = Array.from(box.querySelectorAll("span[data-ytp-start], p[data-ytp-start]"));
        let act = null;
        let s0 = -1;
        let e0 = null;
        for (let i = 0; i < spans.length; i++) {
          const s = highlightStart(spans[i]);
          if (s === null) continue;
          if (s <= now + 120) {
            act = spans[i];
            s0 = s;
            e0 = null;
            for (let j = i + 1; j < spans.length; j++) {
              const e = highlightStart(spans[j]);
              if (e !== null) { e0 = e; break; }
            }
          }
        }
        if (act) {
          actives.push(act);
          if (s0 > refStart) { refStart = s0; refEnd = e0; }
        }
      }
    } else {
      const nodes = Array.from(panel.querySelectorAll(SEG_SEL));
      const starts = nodes.map(highlightStart);
      for (let i = 0; i < nodes.length; i++) {
        const s = starts[i];
        if (s === null) continue;
        if (s <= now + 120) {
          actives.length = 0;
          actives.push(nodes[i]);
          refStart = s;
          refEnd = null;
          for (let j = i + 1; j < starts.length; j++) {
            if (starts[j] !== null) { refEnd = starts[j]; break; }
          }
        }
      }
    }

    if (!actives.length || refStart < 0) {
      clearPlaybackHighlight();
      return;
    }
    /* Дальше последнего абзаца/реплики подсветку не держим. */
    const limit = refEnd !== null ? refEnd + 400 : refStart + (solid ? 180000 : 12000);
    if (now > limit) {
      clearPlaybackHighlight();
      return;
    }

    if (state.syncCurrent && !state.searchOpen && !switching) ensureCurrentVisible(actives);
    if (!cfg.enabled) return clearPlaybackHighlight();
    applyHighlightPresentation(actives, solid, cfg);

    /* Глоу на тексте: два свечения разной плотности, заливки блока нет. */
    const opacity = Math.max(0.08, Math.min(0.5, Number(cfg.opacity) || 0.24));
    const tight = highlightRgba(cfg.color, Math.min(0.95, opacity * 3));
    const soft = highlightRgba(cfg.color, opacity);
    if (panel.style.getPropertyValue("--ytp-current-glow") !== tight) {
      panel.style.setProperty("--ytp-current-glow", tight);
    }
    if (panel.style.getPropertyValue("--ytp-current-glow-soft") !== soft) {
      panel.style.setProperty("--ytp-current-glow-soft", soft);
    }
    panel.style.setProperty("--ytp-current-text-color", YTP.normalizeHex(cfg.textColor) || "#ffd54f");
    /* Убираем переменные старой заливки, если они остались. */
    if (panel.style.getPropertyValue("--ytp-current-bg")) {
      panel.style.removeProperty("--ytp-current-bg");
    }
    if (panel.style.getPropertyValue("--ytp-current-outline")) {
      panel.style.removeProperty("--ytp-current-outline");
    }
  }

  /* ---------- свой текст (режим «сплошной») ---------- */

  function styleBlock(box, cfg) {
    box.style.setProperty("font-family", cfg.font, "important");
    box.style.setProperty("font-size", cfg.size + "px", "important");
    box.style.setProperty("font-weight", String(cfg.weight), "important");
    box.style.setProperty("line-height", String(cfg.lineHeight), "important");
    box.style.setProperty("color", cfg.color, "important");
    box.style.setProperty("text-align", cfg.align, "important");
    box.style.setProperty("white-space", "pre-wrap", "important");
    box.style.setProperty("word-break", "break-word", "important");
    if (cfg.maxWidth > 0) box.style.setProperty("max-width", cfg.maxWidth + "ch", "important");
    else box.style.removeProperty("max-width");
  }

  function buildSolidBlock(cues, cfg) {
    const box = el("div", { class: "ytp-text", dir: "auto" });
    styleBlock(box, cfg);
    YTP.mergeSolid(cues).forEach((p) => {
      const node = el("p");
      const parts = (p.parts && p.parts.length) ? p.parts : [{ text: p.text, start: p.start }];
      parts.forEach((s, i) => {
        if (i) node.appendChild(document.createTextNode(" "));
        const span = el("span", { text: s.text });
        span.setAttribute("data-ytp-start", String(s.start));
        node.appendChild(span);
      });
      box.appendChild(node);
    });
    return box;
  }

  /* ---------- перевод ---------- */

  function styleTrans(holder, cfg) {
    holder.style.setProperty("display", "block", "important");
    holder.style.setProperty("margin", "2px 0 6px", "important");
    holder.style.setProperty("font-family", cfg.font, "important");
    holder.style.setProperty("font-size", cfg.size + "px", "important");
    holder.style.setProperty("font-weight", String(cfg.weight), "important");
    holder.style.setProperty("line-height", String(cfg.lineHeight), "important");
    holder.style.setProperty("color", "var(--bt-active-color, " + cfg.color + ")", "important");
    holder.style.setProperty("text-align", cfg.align, "important");
    holder.style.setProperty("white-space", "pre-wrap", "important");
    holder.style.setProperty("word-break", "break-word", "important");
    if (cfg.maxWidth > 0) holder.style.setProperty("max-width", cfg.maxWidth + "ch", "important");
    else holder.style.removeProperty("max-width");
  }

  function transTarget(node) {
    const host = node.querySelector(TEXT_SEL);
    if (host && host.parentElement) return host.parentElement;
    return node;
  }

  function joinRange(cues, start, end) {
    if (start === null || !cues.length) return "";
    const limit = end === null ? start + 12000 : end;

    let lo = 0;
    let hi = cues.length;
    const target = start - 250;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cues[mid].start < target) lo = mid + 1;
      else hi = mid;
    }

    const parts = [];
    for (let i = lo; i < cues.length && cues[i].start < limit - 150; i++) parts.push(cues[i].text);

    if (!parts.length) {
      let best = null;
      let bestDiff = 4000;
      const from = Math.max(0, lo - 2);
      const to = Math.min(cues.length, lo + 2);
      for (let i = from; i < to; i++) {
        const d = Math.abs(cues[i].start - start);
        if (d < bestDiff) { bestDiff = d; best = cues[i]; }
      }
      if (best) parts.push(best.text);
    }
    return parts.join(" ").replace(/\s+/g, " ").trim();
  }

  function injectTranslations(force) {
    const panel = state.panel;
    if (!panel) return;
    const nodes = Array.from(panel.querySelectorAll(SEG_SEL));
    if (!nodes.length) return;

    const sec = state.second;
    if (!sec.length && !panel.querySelector(".ytp-trans")) return;
    const cfg2 = store.data.secondary;
    const sig = state.secondLang + "|" + sec.length + "|" + [cfg2.font, cfg2.size, cfg2.weight, cfg2.lineHeight, cfg2.color, cfg2.align, cfg2.maxWidth].join("~");
    if (force || sig !== state.transSig) {
      state.transSig = sig;
      state.processed = new WeakSet();
    }

    const starts = nodes.map((n) => segStart(n));

    nodes.forEach((node, i) => {
      if (!force && state.processed.has(node)) return;
      state.processed.add(node);

      let holder = node.querySelector(".ytp-trans");
      if (!sec.length) {
        if (holder) holder.remove();
        return;
      }
      const start = starts[i];
      const nextStart = i + 1 < starts.length ? starts[i + 1] : null;
      const end = nextStart !== null && nextStart > start ? nextStart : (start !== null ? start + 12000 : null);
      const text = start === null ? "" : joinRange(sec, start, end);
      if (!text) {
        if (holder) holder.remove();
        return;
      }
      const target = transTarget(node);
      if (!holder || holder.parentElement !== target) {
        if (holder) holder.remove();
        holder = el("div", { class: "ytp-trans" });
        target.appendChild(holder);
      }
      if (holder.textContent !== text) holder.textContent = text;
      styleTrans(holder, cfg2);
    });
  }

  /* ---------- подмена основного текста на выбранном языке ----------
     Родные реплики YouTube не трогаем: их текст скрывается
     (data-ytp-prim), рядом показывается наш блок с переведённым
     текстом. Поэтому «Авто» всегда можно вернуть без потерь. */

  function clearPrimary() {
    const panel = state.panel;
    state.primaryApplied = "";
    state.primarySig = "";
    if (!panel) return;
    panel.querySelectorAll(".ytp-prim").forEach((n) => n.remove());
    panel.querySelectorAll("[data-ytp-prim]").forEach((n) => {
      n.removeAttribute("data-ytp-prim");
      removeInlineProperty(n, "display");
    });
  }

  function injectPrimary(force) {
    const panel = state.panel;
    if (!panel) return;
    if (!state.primaryApplied) {
      if (panel.querySelector(".ytp-prim")) clearPrimary();
      return;
    }

    const nodes = Array.from(panel.querySelectorAll(SEG_SEL));
    if (!nodes.length) return;
    const cfg = store.data.primary;
    const sig = state.primaryApplied + "|" + state.cues.length + "|" +
      [cfg.font, cfg.size, cfg.weight, cfg.lineHeight, cfg.color, cfg.align, cfg.maxWidth].join("~");
    if (force || sig !== state.primarySig) {
      state.primarySig = sig;
      state.processedP = new WeakSet();
    }

    const starts = nodes.map((n) => segStart(n));
    nodes.forEach((node, i) => {
      if (!force && state.processedP.has(node)) return;
      state.processedP.add(node);

      const start = starts[i];
      if (start === null) return;
      const nextStart = i + 1 < starts.length ? starts[i + 1] : null;
      const end = nextStart !== null && nextStart > start ? nextStart : start + 12000;
      const text = joinRange(state.cues, start, end);
      if (!text) return;

      const target = transTarget(node);
      let holder = node.querySelector(".ytp-prim");
      if (!holder || holder.parentElement !== target) {
        if (holder) holder.remove();
        holder = el("div", { class: "ytp-prim" });
        target.appendChild(holder);
      }
      if (holder.textContent !== text) holder.textContent = text;
      styleTrans(holder, cfg);

      const host = node.querySelector(TEXT_SEL);
      if (host && !host.hasAttribute("data-ytp-prim")) {
        host.setAttribute("data-ytp-prim", "1");
        const s = st(host);
        if (s) s.setProperty("display", "none", "important");
      }
    });
  }

  /* ---------- монтирование ---------- */

  /* Панель-оверлей расшифровки в норме стоит у верхнего края окна.
     При переключении на вкладку «Эпизоды» YouTube переставляет её в конец
     второй колонки — она оказывается целиком ниже видимой области, под
     блоком рекомендаций. findPanel() при этом продолжает её возвращать
     (в новом эпизоде есть свои реплики), поэтому по одному лишь «панели
     нет» наши узлы не снимались и «уезжали» вниз вместе с ней. Ловим это
     по геометрии: если панель целиком ниже окна — считаем её «упавшей». */
  function isPanelFallen(panel) {
    try {
      const h = window.innerHeight || 0;
      if (h <= 0) return false;
      return panel.getBoundingClientRect().top > h + 240;
    } catch (e) {
      return false;
    }
  }

  /* При переключении вкладки на «Эпизоды» панель расшифровки перестаёт
     быть панелью расшифровки (findPanel() === null), а YouTube при этом
     пересобирает #content. Наши узлы оставались внутри пересобранного
     поддерева, оно оказывалось в отдельном контексте наложения ниже блока
     рекомендаций — содержимое «уходило под рекомендации». Поэтому при
     уходе расшифровки снимаем наши узлы из панели: YouTube чистит свой
     DOM сам, а мы монтируем заново, когда вкладка расшифровки вернётся. */
  function unmountOwn() {
    closeChapters();
    clearCenter();
    if (!state.panel && !state.own && !state.toolbar) return;
    try { closeTranscriptSearch(); } catch (e) {}
    /* Восстанавливаем родной список (в сплошном режиме он был скрыт),
       иначе после возврата на расшифровку реплики останутся невидимыми. */
    try { setNativeHidden(false); } catch (e) {}
    try { clearPlaybackHighlight(); } catch (e) {}
    const primaryApplied = state.primaryApplied;
    try { clearPrimary(); } catch (e) {}
    state.primaryApplied = primaryApplied;
    state.primarySig = "";
    state.transSig = "";
    state.processed = new WeakSet();
    state.processedP = new WeakSet();
    const previousPanel = state.panel;
    if (previousPanel) {
      try {
        previousPanel.querySelectorAll(".ytp-trans").forEach((n) => n.remove());
        const searchHost = transcriptSearchHost(previousPanel);
        if (searchHost) searchHost.classList.remove("ytp-search-host", "ytp-search-collapsed");
        restoreInlineOverrides(previousPanel);
      } catch (e) {}
    }
    if (state.own && state.own.parentNode) state.own.remove();
    if (state.toolbar && state.toolbar.parentNode) state.toolbar.remove();
    if (previousPanel) {
      try {
        previousPanel.classList.remove("ytp-ext-panel", "bt-no-time");
        for (const key of ["font", "size", "weight", "height", "color", "align", "width"])
          previousPanel.style.removeProperty("--bt-" + key);
        [
          "--ytp-glow-duration",
          "--ytp-anim-duration",
          "--ytp-current-text-color",
          "--ytp-current-glow",
          "--ytp-current-glow-soft"
        ].forEach((property) => previousPanel.style.removeProperty(property));
      } catch (e) {}
    }
    state.panel = null;
    state.hiddenNodes = null;
    state.own = null;
    state.toolbar = null;
    state.statusEl = null;
    state.statusText = null;
    state.searchButton = null;
    state.solidLanguageButton = null;
    state.syncButton = null;
    state.tabsEl = null;
    state.tabs = { episodes: null, transcript: null };
    state.searchFallback = null;
    state.searchFallbackInput = null;
    state.searchFallbackCount = null;
    state.searchOpen = false;
    state.searchMode = "";
    state.solidLang = "primary";
    state.loading = false;
    state.secondLoading = false;
  }

  /* YouTube при переключении «Эпизоды → Транскрипция» иногда оставляет в
     #content две копии списка реплик (440 + 440 = 880) — текст «двоится».
     Оставляем только первый список с репликами, лишние дубликаты удаляем. */
  function resetToolbar() {
    closeChapters();
    if (state.toolbar && state.toolbar.parentNode) state.toolbar.remove();
    state.toolbar = null;
    state.statusEl = null;
    state.statusText = null;
    state.searchButton = null;
    state.syncButton = null;
    state.solidLanguageButton = null;
    state.tabsEl = null;
    state.tabs = { episodes: null, transcript: null };
    state.searchFallback = null;
    state.searchFallbackInput = null;
    state.searchFallbackCount = null;
    state.searchOpen = false;
    state.searchMode = "";
  }

  function dedupeTranscriptLists(root) {
    try {
      const lists = Array.from(root.children).filter(
        (c) => c.tagName === "YT-SECTION-LIST-RENDERER" &&
          c.querySelectorAll(SEG_SEL).length > 0
      );
      if (lists.length < 2) return;
      const firstCount = lists[0].querySelectorAll(SEG_SEL).length;
      for (let i = 1; i < lists.length; i++) {
        if (lists[i].querySelectorAll(SEG_SEL).length === firstCount && lists[i].parentNode) {
          lists[i].remove();
        }
      }
    } catch (e) {}
  }

  function ensureMount() {
    if (store.data.enabled === false) return false;
    /* Шапка живёт в панели и в «Эпизодах»: иначе при переключении вкладки
       она исчезает, а после возврата появляется на другом месте. */
    const panel = findPanel() || findEpisodesPanel();
    if (!panel || isPanelFallen(panel)) {
      if (switching) return false;
      if (state.panel || (state.own && state.own.isConnected) ||
          (state.toolbar && state.toolbar.isConnected)) {
        unmountOwn();
      }
      return false;
    }
    state.panel = panel;
    panel.classList.add("ytp-ext-panel");
    applyNativeStyles();

    /* Скрываем шапку панели вместе с обёртками: иначе над нашей строкой
       остаётся пустая серая полоса, а у части раскладок — и сам заголовок.
       Поднимаемся вверх, пока родитель содержит только этот узел. */
    const nativeHeader = panel.querySelector("ytd-engagement-panel-title-header-renderer");
    if (nativeHeader) {
      let node = nativeHeader;
      for (let i = 0; i < 4 && node && node !== panel; i++) {
        node.style.setProperty("display", "none", "important");
        const parent = node.parentElement;
        if (!parent || parent === panel) break;
        if (parent.children.length !== 1) break;
        node = parent;
      }
    }

    const root = mountRoot(panel);
    ensureToolbar(panel, root);
    refreshTabs();
    const transcript = isTranscriptPanel(panel);
    if (transcript) {
      if (!state.own) state.own = el("div", { class: "ytp-own" });
      if (state.own.parentNode !== root || !state.own.isConnected) {
        root.insertBefore(state.own, state.toolbar && state.toolbar.parentNode === root
          ? state.toolbar.nextSibling
          : root.firstChild);
      }
      if (state.own.previousElementSibling !== state.toolbar &&
          state.toolbar.parentNode === root) {
        root.insertBefore(state.own, state.toolbar.nextSibling);
      }
    } else if (state.own && state.own.parentNode) {
      /* В «Эпизодах» наш текстовый блок не нужен — убираем, шапку оставляем. */
      state.own.remove();
    }
    dedupeTranscriptLists(root);
    syncSearchVisibility(panel);
    renderToolbarStatus();
    /* Панель открыта — значит её можно открыть снова, если YouTube
       закроет её при разворачивании/сворачивании видео. */
    state.panelSeenAt = Date.now();
    if (state.userClosedFor !== currentVideoId()) state.userClosedFor = null;
    return true;
  }

  /* Панель пропала без нашего участия (например, после смены режима
     плеера) — открываем её обратно. Если пользователь закрыл сам,
     не трогаем. */
  function maybeReopenPanel() {
    if (!store.data.openOnLoad) return;
    const id = currentVideoId();
    if (!id) return;
    if (state.userClosedFor === id) return;
    if (!state.panelSeenAt) return;
    if (findPanel() || findEpisodesPanel()) return;
    const now = Date.now();
    if (now - state.lastReopenAt < 1200) return;
    state.lastReopenAt = now;
    state.pressedFor = null;
    const btn = findShowButton();
    if (btn) { press(btn); return; }
    if (expandDescription()) {
      setTimeout(() => {
        const again = findShowButton();
        if (again) press(again);
      }, 700);
    }
  }

  const ICONS = {
    search: "M20 20l-4.3-4.3M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 0 1 13 0Z",
    current: "M12 4v16m0-16-4 4m4-4 4 4m-4 12-4-4m4 4 4-4",
    language: "M7 7h13l-3-3m3 3-3 3M17 17H4l3-3m-3 3 3 3",
    previous: "m15 18-6-6 6-6",
    next: "m9 18 6-6-6-6",
    close: "M18 6 6 18M6 6l12 12",
    settings:
      "M19.14 12.94a7.07 7.07 0 0 0 0-1.88l2.03-1.58a.5.5 0 0 0 .12-.64l-1.92-3.32" +
      "a.5.5 0 0 0-.6-.22l-2.39.96a7.03 7.03 0 0 0-1.62-.94l-.36-2.54" +
      "a.5.5 0 0 0-.5-.42h-3.84a.5.5 0 0 0-.5.42l-.36 2.54c-.58.24-1.12.55-1.62.94" +
      "l-2.39-.96a.5.5 0 0 0-.6.22L2.7 8.84a.5.5 0 0 0 .12.64l2.03 1.58" +
      "a7.07 7.07 0 0 0 0 1.88L2.82 14.5a.5.5 0 0 0-.12.64l1.92 3.32" +
      "c.13.22.4.3.6.22l2.39-.96c.5.39 1.04.7 1.62.94l.36 2.54" +
      "c.04.24.25.42.5.42h3.84c.25 0 .46-.18.5-.42l.36-2.54" +
      "c.58-.24 1.12-.55 1.62-.94l2.39.96c.2.08.47 0 .6-.22l1.92-3.32" +
      "a.5.5 0 0 0-.12-.64l-2.03-1.58ZM12 15.5A3.5 3.5 0 1 1 12 8.5a3.5 3.5 0 0 1 0 7Z"
  };

  function makeIcon(name) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", ICONS[name]);
    svg.appendChild(path);
    return svg;
  }

  function makeToolButton(icon, label, className) {
    const button = el("button", {
      type: "button",
      class: "ytp-tool-button " + (className || ""),
      title: label,
      "aria-label": label
    });
    button.appendChild(makeIcon(icon));
    /* Только иконка: подпись остаётся в title/aria-label. */
    return button;
  }

  function transcriptSearchHost(panel) {
    const selector =
      'textarea[placeholder*="Поиск в расшифровке"], textarea[placeholder*="Search transcript"], ' +
      'input[placeholder*="Поиск в расшифровке"], input[placeholder*="Search transcript"]';
    const roots = [];
    if (panel) roots.push(panel);
    roots.push(document);
    for (const root of roots) {
      const inputs = Array.from(root.querySelectorAll(selector));
      if (!inputs.length) continue;
      const input = inputs.find((n) => n.closest(".ytSearchInputViewModelHost")) || inputs[0];
      return input.closest(".ytSearchInputViewModelHost") ||
        input.closest("yt-search-input-view-model-host") ||
        input.closest("yt-search-input-view-model") ||
        input.closest("form") ||
        input.parentElement;
    }
    return null;
  }

  function syncSearchVisibility(panel) {
    const host = transcriptSearchHost(panel);
    if (!host) return false;
    host.classList.add("ytp-search-host");
    host.classList.toggle(
      "ytp-search-collapsed",
      !(state.searchOpen && state.searchMode === "native")
    );
    return true;
  }

  function setSearchButtonState(open) {
    state.searchOpen = open;
    if (state.searchButton) {
      state.searchButton.setAttribute("aria-expanded", open ? "true" : "false");
      state.searchButton.classList.toggle("ytp-tool-active", open);
    }
  }

  function clearSearchHighlights() {
    (state.searchMatches || []).forEach((node) => {
      node.classList.remove("ytp-search-match", "ytp-search-current");
    });
    state.searchMatches = [];
    state.searchMatchIndex = -1;
  }

  function searchTargetText(node, solid) {
    if (solid) return (node.textContent || "").replace(/\s+/g, " ").trim();
    const primary = node.querySelector(".ytp-prim");
    return primary ? (primary.textContent || "").replace(/\s+/g, " ").trim() : segText(node);
  }

  function updateFallbackSearch() {
    const panel = findPanel() || (state.panel && state.panel.isConnected ? state.panel : null);
    const input = state.searchFallbackInput;
    if (!panel || !input) return;
    state.panel = panel;
    const query = String(input.value || "").trim().toLocaleLowerCase();
    clearSearchHighlights();
    if (!query) {
      if (state.searchFallbackCount) state.searchFallbackCount.textContent = YTP.t("0 совпадений");
      if (state.searchFallback) {
        state.searchFallback.querySelectorAll(".ytp-search-nav").forEach((button) => {
          button.disabled = true;
        });
      }
      return;
    }

    const solid = Boolean(store.data.primary && store.data.primary.solid);
    const targets = solid
      ? Array.from(panel.querySelectorAll(".ytp-own-solid .ytp-text span[data-ytp-start]"))
      : Array.from(panel.querySelectorAll(SEG_SEL));
    targets.forEach((node) => {
      if (searchTargetText(node, solid).toLocaleLowerCase().includes(query)) {
        node.classList.add("ytp-search-match");
        state.searchMatches.push(node);
      }
    });

    if (state.searchMatches.length) {
      state.searchMatchIndex = 0;
      state.searchMatches[0].classList.add("ytp-search-current");
      scrollNodeToCenter(state.searchMatches[0], true);
    }
    if (state.searchFallbackCount) {
      state.searchFallbackCount.textContent = state.searchMatches.length
        ? YTP.tf("{n} из {m}", { n: 1, m: state.searchMatches.length })
        : YTP.t("Ничего не найдено");
    }
    const navButtons = state.searchFallback &&
      state.searchFallback.querySelectorAll(".ytp-search-nav");
    if (navButtons) navButtons.forEach((button) => { button.disabled = !state.searchMatches.length; });
  }

  function moveFallbackSearch(delta) {
    const matches = state.searchMatches || [];
    if (!matches.length) return;
    if (state.searchMatchIndex >= 0 && matches[state.searchMatchIndex]) {
      matches[state.searchMatchIndex].classList.remove("ytp-search-current");
    }
    state.searchMatchIndex = (state.searchMatchIndex + delta + matches.length) % matches.length;
    const current = matches[state.searchMatchIndex];
    current.classList.add("ytp-search-current");
    if (state.searchFallbackCount) {
      state.searchFallbackCount.textContent = YTP.tf("{n} из {m}", {
        n: state.searchMatchIndex + 1,
        m: matches.length
      });
    }
    scrollNodeToCenter(current, true);
  }

  function closeTranscriptSearch() {
    const panel = state.panel && state.panel.isConnected ? state.panel : findPanel();
    const host = transcriptSearchHost(panel);
    if (host) {
      host.classList.add("ytp-search-host", "ytp-search-collapsed");
    }
    if (state.searchFallback) {
      state.searchFallback.hidden = true;
      state.searchFallback.style.setProperty("display", "none", "important");
    }
    if (state.searchFallbackInput) state.searchFallbackInput.value = "";
    if (state.searchFallbackCount) state.searchFallbackCount.textContent = YTP.t("0 совпадений");
    clearSearchHighlights();
    state.searchMode = "";
    setSearchButtonState(false);
  }

  function openFallbackSearch(panel) {
    state.searchMode = "fallback";
    setSearchButtonState(true);
    const host = transcriptSearchHost(panel);
    if (host) {
      host.classList.add("ytp-search-host", "ytp-search-collapsed");
    }
    if (!state.searchFallback) return;
    state.searchFallback.hidden = false;
    state.searchFallback.style.setProperty("display", "flex", "important");
    requestAnimationFrame(() => {
      try { state.searchFallbackInput.focus({ preventScroll: true }); }
      catch (e) { state.searchFallbackInput.focus(); }
    });
  }

  function bindSearchEscape(field) {
    if (!field || field.dataset.ytpEscBound) return;
    field.dataset.ytpEscBound = "1";
    field.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        closeTranscriptSearch();
        if (state.searchButton) {
          try { state.searchButton.focus({ preventScroll: true }); }
          catch (err) { state.searchButton.focus(); }
        }
      } else if (e.key === "Enter" && state.searchMode === "fallback") {
        e.preventDefault();
        moveFallbackSearch(e.shiftKey ? -1 : 1);
      }
    });
  }

  function toggleTranscriptSearch() {
    if (state.searchOpen) {
      closeTranscriptSearch();
      return;
    }
    const panel = findPanel() || (state.panel && state.panel.isConnected ? state.panel : null);
    if (!panel) {
      showToolbarMessage("Сначала откройте расшифровку видео.");
      return;
    }
    state.panel = panel;
    const host = transcriptSearchHost(panel);
    const field = host && (host.matches("textarea, input") ? host : host.querySelector("textarea, input"));
    if (host && field) {
      host.classList.add("ytp-search-host");
      host.classList.remove("ytp-search-collapsed");
      if (visible(field)) {
        state.searchMode = "native";
        setSearchButtonState(true);
        if (state.searchFallback) {
          state.searchFallback.hidden = true;
          state.searchFallback.style.setProperty("display", "none", "important");
        }
        bindSearchEscape(field);
        requestAnimationFrame(() => {
          try { field.focus({ preventScroll: true }); }
          catch (e) { field.focus(); }
        });
        return;
      }
      host.classList.add("ytp-search-collapsed");
    }
    openFallbackSearch(panel);
  }
  function scrollNodeToCenter(node, smooth) {
    const box = findScrollBox(node);
    if (!box || !node) return;
    const br = box.getBoundingClientRect();
    const nr = node.getBoundingClientRect();
    const delta = nr.top - br.top - (br.height - nr.height) / 2;
    const max = Math.max(0, box.scrollHeight - box.clientHeight);
    const top = Math.max(0, Math.min(box.scrollTop + delta, max));
    if (typeof box.scrollTo === "function") {
      box.scrollTo({ top, behavior: smooth ? "smooth" : "auto" });
    } else {
      box.scrollTop = top;
    }
  }

  function updateSyncButton() {
    const button = state.syncButton;
    if (!button) return;
    button.setAttribute("aria-pressed", state.syncCurrent ? "true" : "false");
    button.classList.toggle("ytp-sync-on", state.syncCurrent);
    button.title = YTP.t(state.syncCurrent
      ? "Слежение за текущей репликой включено"
      : "Слежение за текущей репликой выключено");
    button.setAttribute("aria-label", button.title);
  }

  // Keep the transcript mounted. YouTube already supplies headings for these sections.
  let chapters = null;
  function closeChapters() {
    if (!chapters) return;
    chapters.list.remove();
    chapters = null;
  }

  // Chapter boundaries may precede the first spoken words by several seconds.
  let chapterTimes;
  function getChapterTimes(headers) {
    const id = currentVideoId();
    if (chapterTimes?.id === id && chapterTimes.times.length === headers.length) return chapterTimes.times;
    const times = [...new Set(Array.from(document.querySelectorAll("#description-inline-expander a, #description a"))
      .map(link => parseTime(link.textContent)).filter(ms => ms !== null))];
    if (times.length === headers.length && times[0] === 0 && times.every((t,i) => !i || t > times[i-1])) {
      chapterTimes = { id, times };
      return times;
    }
    for (const script of document.scripts) {
      const text = script.textContent;
      if (!text.includes('"chapterRenderer":')) continue;
      const records = Array.from(text.matchAll(/"chapterRenderer":/g),
        match => extractJson(text.slice(match.index, match.index + 16000), '"chapterRenderer":'));
      if (records.length !== headers.length || !records.every((r,i) =>
          Number.isFinite(r?.timeRangeStartMillis) && r.title?.simpleText &&
          headers[i].textContent.includes(r.title.simpleText))) continue;
      chapterTimes = { id, times: records.map(r => r.timeRangeStartMillis) };
      return chapterTimes.times;
    }
    return [];
  }

  function showChapters() {
    const headers = state.panel.querySelectorAll("timeline-chapter-view-model h3, .ytwTimelineChapterViewModelTitle");
    if (!headers.length || !state.toolbar) return false;
    const list = el("div", { class: "bt-chapters", role: "region", "aria-label": YTP.t("Части") });
    const video = document.querySelector("video.html5-main-video, video");
    let current = null;
    const times = getChapterTimes(headers);
    for (const [index, header] of headers.entries()) {
      const section = header.closest("yt-item-section-renderer");
      const segment = section && section.querySelector(SEG_SEL);
      const target = header.closest("[role='button'], button");
      if (!segment || !target) return false;
      const start = times[index] ?? segStart(segment);
      const label = header.textContent.trim().replace(/^[^:]*?\d+\s*:\s*/, "");
      const row = el("button", { type: "button", class: "bt-chapter" }, [
        el("span", { text: start === null ? "" : YTP.fmtTime(start) }),
        el("strong", { text: label || header.textContent })
      ]);
      if (start !== null && video && video.currentTime * 1000 >= start) current = row;
      row.addEventListener("click", () => {
        if (video && start !== null) video.currentTime = start / 1000;
        else if (target.isConnected) press(target);
        closeChapters();
        refreshTabs();
        applyPlaybackHighlight();
      });
      list.appendChild(row);
    }
    if (state.searchOpen) closeTranscriptSearch();
    if (current) current.setAttribute("aria-current", "true");
    chapters = { video: currentVideoId(), list };
    state.toolbar.appendChild(list);
    refreshTabs();
    if (current) list.scrollTop = current.offsetTop - list.clientHeight / 2;
    return true;
  }

  function sizeChapters() {
    const height = state.panel.getBoundingClientRect().bottom - state.toolbar.getBoundingClientRect().bottom;
    const px = Math.max(0, Math.floor(height)) + "px";
    if (chapters.list.style.height !== px) chapters.list.style.height = px;
  }

  let switching = null;

  function refreshTabs() {
    if (!state.panel || !state.tabs.episodes) return;
    for (const button of state.panel.querySelectorAll("button:not(.bt-chapter), [role='button']:not(macro-markers-panel-item-view-model)")) {
      if (/^(показывать комментарии к текущему моменту|show comments.*current)/i.test(button.textContent.trim()))
        button.classList.add("ytp-duplicate-sync");
    }
    if (chapters && (chapters.video !== currentVideoId() || !chapters.list.isConnected)) closeChapters();
    if (chapters) sizeChapters();
    const active = chapters || isEpisodesView(state.panel) ? "episodes" : "transcript";
    if (switching && switching.kind !== active) return;

    for (const kind of ["episodes", "transcript"]) {
      const button = state.tabs[kind];
      const selected = active === kind;
      const available = selected || !!chapters || !!findModeControl(kind);
      if (kind === "episodes" && button.hidden === available) button.hidden = !available;
      if (button.disabled === available) button.disabled = !available;
      button.classList.toggle("ytp-tab-unavailable", !available);
      if (button.getAttribute("aria-selected") !== String(selected))
        button.setAttribute("aria-selected", String(selected));
      button.classList.toggle("ytp-tab-current", selected);
    }
  }

  async function activateNativeTab(kind) {
    if (chapters) {
      if (kind === "transcript") {
        closeChapters();
        refreshTabs();
      }
      return;
    }
    if (switching || !state.panel || isEpisodesView(state.panel) === (kind === "episodes")) return;
    const control = findModeControl(kind);
    if (!control || episodesControlSelected(control)) return;
    if (kind === "episodes") {
      if (showChapters()) return;
      clearCenter();
      setNativeHidden(false);
    }
    const pending = { kind, video: currentVideoId() };
    switching = pending;
    try {
      press(control);
      for (let i = 0; i < 24 && pending.video === currentVideoId(); i++) {
        await sleep(50);
        const panel = kind === "episodes" ? findEpisodesPanel() : findPanel();
        if (panel) {
          if (ensureMount() && kind === "transcript") {
            if (store.data.primary.solid) { renderSolid(); break; }
            applyNativeStyles();
            injectTranslations(false);
            injectPrimary(false);
          }
          break;
        }
      }
    } finally {
      switching = null;
      refreshTabs();
      if (state.panel && !isEpisodesView(state.panel)) applyPlaybackHighlight();
    }
  }

  function setFollow(enabled) {
    if (!enabled && centeredBox) {
      const box = centeredBox;
      const offset = box.scrollTop - (parseFloat(box.style.getPropertyValue("--ytp-edge")) || 0);
      clearCenter();
      box.scrollTop = Math.max(0, offset);
    }
    state.syncCurrent = enabled;
    updateSyncButton();
    if (enabled && state.panel && !isEpisodesView(state.panel)) {
      applyPlaybackHighlight();
    }
  }

  function toggleSyncCurrent() {
    setFollow(!state.syncCurrent);
    browser.storage.local.set({ ytpFollow: state.syncCurrent }).catch(() => {});
  }

  function openSettingsTab() {
    try {
      browser.runtime.sendMessage({ type: "ytp-open-options" }).catch((e) => {
        console.warn("[ytp] open settings:", e);
      });
    } catch (e) {
      console.warn("[ytp] open settings:", e);
    }
  }

  function refreshSolidLanguageButton() {
    const button = state.solidLanguageButton;
    if (!button) return;
    const hasSecond = Boolean(state.secondLang && state.second.length);
    const enabled = Boolean(store.data.primary.solid && hasSecond);
    button.hidden = !enabled;
    button.disabled = !enabled;
    button.style.setProperty("display", enabled ? "inline-flex" : "none", "important");
    if (!enabled) return;

    const isSecond = state.solidLang === "secondary";
    const label = YTP.t(isSecond ? "Язык 2" : "Язык 1");
    const next = YTP.t(isSecond ? "Язык 1" : "Язык 2");
    const languageName = isSecond ? YTP.langLabel(state.secondLang) : "";
    const span = button.querySelector(".ytp-solid-language-label");
    if (span) span.textContent = label;
    button.title = YTP.tf("Сейчас: {label}. Нажмите, чтобы переключить на {next}.", {
      label: label + (languageName ? " (" + languageName + ")" : ""),
      next: next
    });
    button.setAttribute("aria-label", button.title);
    button.setAttribute("aria-pressed", isSecond ? "true" : "false");
  }

  function toggleSolidLanguage() {
    if (!state.secondLang || !state.second.length) return;
    state.solidLang = state.solidLang === "primary" ? "secondary" : "primary";
    renderSolid();
    refreshSolidLanguageButton();
  }

  function ensureToolbar(panel, root) {
    if (!state.toolbar) {
      const bar = el("div", { class: "ytp-tools", role: "toolbar", "aria-label": "Управление расшифровкой" });

      /* YouTube CSS перебивает часть наших селекторов, а раскладку шапки
         лучше держать инлайново — как и остальные стили расширения. */
      bar.style.setProperty("display", "flex", "important");
      bar.style.setProperty("flex-direction", "column", "important");
      bar.style.setProperty("align-items", "stretch", "important");
      bar.style.setProperty("gap", "6px", "important");

      /* 1) Статус загрузки — самая верхняя строка, над поиском. */
      const status = el("div", { class: "ytp-status", hidden: true, role: "status", "aria-live": "polite" });
      /* Обычный строчный поток: он не зависит от flex-раскладки, которую
         перебивает CSS YouTube, и spinner гарантированно стоит слева. */
      status.style.setProperty("display", "none", "important");
      status.style.setProperty("min-height", "20px", "important");
      status.style.setProperty("line-height", "20px", "important");
      status.style.setProperty("white-space", "nowrap", "important");
      const spinner = el("span", { class: "ytp-load-spinner", "aria-hidden": "true" });
      spinner.style.setProperty("display", "inline-block", "important");
      spinner.style.setProperty("vertical-align", "middle", "important");
      spinner.style.setProperty("width", "15px", "important");
      spinner.style.setProperty("height", "15px", "important");
      spinner.style.setProperty("margin-right", "8px", "important");
      spinner.style.setProperty("border", "2px solid rgba(255,255,255,0.22)", "important");
      spinner.style.setProperty("border-top-color", "#ff4e45", "important");
      spinner.style.setProperty("border-radius", "50%", "important");
      const statusText = el("span", { class: "ytp-status-text" });
      statusText.style.setProperty("display", "inline-block", "important");
      statusText.style.setProperty("vertical-align", "middle", "important");
      statusText.style.setProperty("max-width", "calc(100% - 26px)", "important");
      statusText.style.setProperty("overflow", "hidden", "important");
      statusText.style.setProperty("text-overflow", "ellipsis", "important");
      statusText.style.setProperty("white-space", "nowrap", "important");
      status.append(spinner, statusText);

      /* 2) Единая строка управления: лупа слева, кнопка «К текущей реплике»
            по центру (растягивается на остаток), шестерёнка справа. */
      const toolsRow = el("div", { class: "ytp-tools-row ytp-main-row" });
      toolsRow.style.setProperty("display", "flex", "important");
      toolsRow.style.setProperty("align-items", "center", "important");
      toolsRow.style.setProperty("gap", "6px", "important");
      toolsRow.style.setProperty("flex-wrap", "nowrap", "important");

      const search = makeToolButton("search", "Поиск по расшифровке", "ytp-icon-button");
      search.setAttribute("aria-expanded", state.searchOpen ? "true" : "false");
      state.searchButton = search;
      search.addEventListener("click", () => {
        if (chapters) { closeChapters(); refreshTabs(); }
        toggleTranscriptSearch();
      });

      const jump = makeToolButton("current", "К текущей реплике", "ytp-jump-button");
      jump.setAttribute("aria-pressed", "true");
      jump.addEventListener("click", toggleSyncCurrent);
      state.syncButton = jump;
      updateSyncButton();

      /* Вкладки YouTube переносим в строку управления, справа от
         «К текущей реплике». Родную строку вкладок скрываем только пока
         смонтирована наша панель. */
      const tabs = el("div", { class: "ytp-tabs", role: "tablist", "aria-label": "Разделы видео" });
      const episodesTab = el("button", {
        class: "ytp-tab-button",
        type: "button",
        role: "tab",
        "aria-selected": "false"
      });
      episodesTab.appendChild(el("span", { class: "ytp-tab-label", text: "Части" }));
      episodesTab.addEventListener("click", () => { activateNativeTab("episodes").catch(() => {}); });
      const transcriptTab = el("button", {
        class: "ytp-tab-button",
        type: "button",
        role: "tab",
        "aria-selected": "true"
      });
      transcriptTab.appendChild(el("span", { class: "ytp-tab-label", text: "Расшифровка видео" }));
      transcriptTab.addEventListener("click", () => { activateNativeTab("transcript").catch(() => {}); });
      tabs.append(episodesTab, transcriptTab);
      state.tabsEl = tabs;
      state.tabs = { episodes: episodesTab, transcript: transcriptTab };

      const solidLanguage = makeToolButton("language", "Переключить язык", "ytp-solid-language-button");
      solidLanguage.appendChild(el("span", { class: "ytp-solid-language-label", text: "Язык 1" }));
      solidLanguage.addEventListener("click", toggleSolidLanguage);
      state.solidLanguageButton = solidLanguage;
      refreshSolidLanguageButton();

      const gear = makeToolButton("settings", "Настройки расширения", "ytp-icon-button ytp-gear-button");
      gear.addEventListener("click", openSettingsTab);

      const closeBtn = el("button", {
        type: "button",
        class: "ytp-icon-button ytp-close-button",
        title: "Закрыть панель",
        "aria-label": "Закрыть панель"
      });
      closeBtn.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6L6 18M6 6l12 12"/></svg>';
      closeBtn.addEventListener("click", () => {
        const nativeClose = document.querySelector(
          "ytd-engagement-panel-section-list-renderer[visibility='ENGAGEMENT_PANEL_VISIBILITY_EXPANDED'] ytd-engagement-panel-title-header-renderer #visibility-button button"
        );
        if (nativeClose) nativeClose.click();
      });

      /* Порядок как просили: вкладки («Эпизоды», «Расшифровка видео»),
         справа от них — «К текущей реплике», затем шестерёнка и крестик.
         Поиск — первым, он есть только в расшифровке. */
      toolsRow.append(search, tabs, jump, solidLanguage, gear, closeBtn);


      const searchFallback = el("div", {
        class: "ytp-search-fallback",
        role: "search",
        hidden: true
      });
      const fallbackInput = el("input", {
        class: "ytp-search-fallback-input",
        type: "search",
        placeholder: "Поиск по расшифровке",
        "aria-label": "Поиск по тексту расшифровки"
      });
      const fallbackCount = el("span", {
        class: "ytp-search-count",
        role: "status",
        "aria-live": "polite",
        text: "0 совпадений"
      });
      const previousMatch = el("button", {
        class: "ytp-search-nav",
        type: "button",
        title: "Предыдущее совпадение",
        "aria-label": "Предыдущее совпадение",
        disabled: true
      });
      previousMatch.appendChild(makeIcon("previous"));
      previousMatch.addEventListener("click", () => moveFallbackSearch(-1));
      const nextMatch = el("button", {
        class: "ytp-search-nav",
        type: "button",
        title: "Следующее совпадение",
        "aria-label": "Следующее совпадение",
        disabled: true
      });
      nextMatch.appendChild(makeIcon("next"));
      nextMatch.addEventListener("click", () => moveFallbackSearch(1));
      const closeSearch = el("button", {
        class: "ytp-search-close",
        type: "button",
        title: "Закрыть поиск",
        "aria-label": "Закрыть поиск"
      });
      closeSearch.appendChild(makeIcon("close"));
      closeSearch.addEventListener("click", closeTranscriptSearch);
      fallbackInput.addEventListener("input", updateFallbackSearch);
      bindSearchEscape(fallbackInput);
      searchFallback.append(fallbackInput, fallbackCount, previousMatch, nextMatch, closeSearch);

      /* Статус — под строкой поиска и кнопкой текущей реплики, как просили:
         сначала управление, под ним загрузка/перевод. */
      bar.append(toolsRow, searchFallback, status);
      state.toolbar = bar;
      state.statusEl = status;
      state.statusText = statusText;
      state.searchFallback = searchFallback;
      state.searchFallbackInput = fallbackInput;
      state.searchFallbackCount = fallbackCount;
      YTP.localizeDom(bar);
    }
    /* YouTube при перерисовке вставляет список в начало #content, из-за чего
       шапка уезжала вниз. Каждый тик восстанавливаем порядок:
       сначала наши кнопки, сразу под ними — наш блок. */
    /* Если YouTube пересобрал #content, он выкинул и нашу шапку (isConnected
       === false). Запоминаем это, чтобы сбросить состояние поиска: родное
       поле поиска пересоздаётся закрытым, а наш прежний флаг searchOpen
       заставлял его снова раскрываться — отсюда «открывается/закрывается». */
    const wasConnected = state.toolbar.isConnected;
    if (state.toolbar.parentNode !== root || !state.toolbar.isConnected) {
      root.insertBefore(state.toolbar, root.firstChild);
    } else if (root.firstElementChild !== state.toolbar) {
      root.insertBefore(state.toolbar, root.firstChild);
    }
    if (state.own && state.own.parentNode === root &&
        state.own.previousElementSibling !== state.toolbar) {
      root.insertBefore(state.own, state.toolbar.nextSibling);
    }
    if (!wasConnected && state.searchOpen) {
      closeTranscriptSearch();
    }
    /* Защита от «двоения»: если в #content оказались лишние копии наших
       узлов (например, расширение загружено дважды) — оставляем только
       текущие state.toolbar / state.own. */
    root.querySelectorAll(".ytp-tools").forEach((n) => {
      if (n !== state.toolbar && n.parentNode) n.remove();
    });
    if (state.own) {
      root.querySelectorAll(".ytp-own").forEach((n) => {
        if (n !== state.own && n.parentNode) n.remove();
      });
    }
  }

  function isLoadingText(text) {
    return /загружается|загрузка/i.test(String(text || ""));
  }

  /* Статус загрузки живёт в шапке панели, над строкой поиска —
     в теле текста он выглядел обрезанным и мешал чтению. */
  function renderToolbarStatus() {
    const box = state.statusEl;
    if (!box) return;
    let text = "";
    if (state.loading) {
      text = YTP.t("Загрузка расшифровки…");
    } else if (state.secondLang && state.secondLoading && !state.second.length) {
      text = YTP.tf("Перевод на «{lang}» загружается…", {
        lang: YTP.langLabel(state.secondLang)
      });
    }
    box.hidden = !text;
    box.style.setProperty("display", text ? "block" : "none", "important");
    if (state.statusText && state.statusText.textContent !== text) {
      state.statusText.textContent = text;
    }
  }

  function showToolbarMessage(text) {
    if (!state.statusEl || !state.statusText) return;
    const localized = YTP.t(text);
    state.statusText.textContent = localized;
    state.statusEl.hidden = false;
    state.statusEl.style.setProperty("display", "block", "important");
    setTimeout(() => {
      if (state.statusText && state.statusText.textContent === localized) renderToolbarStatus();
    }, 2800);
  }

  function setNote(text) {
    if (!state.own) return;
    state.own.textContent = "";
    if (!text || isLoadingText(text)) return;
    state.own.appendChild(noteNode(text));
  }

  function noteNode(text) {
    const node = el("div", { class: "ytp-note" });
    if (/загружается|загрузка/i.test(text)) {
      node.classList.add("ytp-loading-note");
      const spinner = el("span", { class: "ytp-load-spinner", "aria-hidden": true });
      node.append(spinner, el("span", { text }));
      node.setAttribute("role", "status");
    } else {
      node.textContent = text;
    }
    return node;
  }

  /* ---------- отрисовка ---------- */

  /* Понятные сообщения: основной язык не перевёлся / второй язык не пришёл. */
  function buildNotes() {
    const notes = [];
    const pl = store.data.primaryLang;
    if (state.primaryFailed && pl && pl !== "auto") {
      const name = LN[pl] || pl;
      notes.push("Не удалось перевести основной текст на «" + name + "» — показан текст видео.");
    }
    if (state.secondLang && state.secondLoading && !state.second.length) {
      const name = LN[state.secondLang] || state.secondLang;
      notes.push("Перевод на «" + name + "» загружается…");
    } else if (state.secondLang && state.secondError) {
      const name = LN[state.secondLang] || state.secondLang;
      const d = state.trDetail;
      let msg;
      if (d === "no-tracks") {
        msg = "У этого видео нет субтитров — перевод на «" + name + "» невозможен.";
      } else if (d === "blocked") {
        msg = "Перевод недоступен: YouTube ограничил запрос (HTTP 429), а резервный переводчик Google тоже не ответил. Подождите немного и нажмите «Обновить».";
      } else if (d === "net") {
        msg = "Не удалось связаться с переводчиками (ошибка сети).";
      } else {
        msg = "Перевод на «" + name + "» недоступен для этого видео: ни YouTube, ни резервный переводчик не отдали данные.";
      }
      if (state.secondRetries < 3) {
        msg += " Попробую ещё раз автоматически.";
      }
      if (state.gtxFail) {
        msg += " (" + state.gtxFail + ")";
      }
      notes.push(msg);
    }
    return notes;
  }

  function renderSolid() {
    setNativeHidden(true);
    const own = state.own;
    refreshSolidLanguageButton();
    if (!own) return;
    own.classList.add("ytp-own-solid");
    own.textContent = "";

    if (state.loading) {
      /* «Загрузка расшифровки…» показывается в шапке панели. */
      return;
    }
    if (!state.cues.length) {
      own.appendChild(el("div", { class: "ytp-note", text: state.note || "Нет данных расшифровки." }));
      return;
    }

    const showSecond = state.solidLang === "secondary" &&
      state.secondLang && state.second.length;
    if (showSecond) {
      own.appendChild(buildSolidBlock(state.second, store.data.secondary));
    } else {
      state.solidLang = "primary";
      own.appendChild(buildSolidBlock(state.cues, store.data.primary));
    }

    buildNotes().filter((t) => !isLoadingText(t)).forEach((t) => own.appendChild(noteNode(t)));
    refreshSolidLanguageButton();
  }

  function renderNative() {
    setNativeHidden(false);
    if (state.own) state.own.classList.remove("ytp-own-solid");

    if (state.loading) {
      setNote("Загрузка расшифровки…");
      return;
    }
    if (!state.cues.length) {
      setNote(state.note || "Расшифровка недоступна для этого видео.");
      return;
    }
    setNote(buildNotes().join(" "));

    applyNativeStyles();
    injectTranslations(true);
    injectPrimary(true);
  }

  function render() {
    try {
      if (!ensureMount()) return;
      if (isEpisodesView(state.panel)) return;
      if (store.data.primary.solid) renderSolid();
      else renderNative();
      refreshSolidLanguageButton();
      updateSyncButton();
      renderToolbarStatus();
      if (state.toolbar) YTP.localizeDom(state.toolbar);
    } catch (e) {
      console.warn("[ytp] render:", e);
    }
  }

  function scheduleRender() {
    clearTimeout(renderTimer);
    renderTimer = setTimeout(render, 120);
  }

  /* ---------- загрузка ---------- */

  async function loadData(id, panel) {
    const token = ++state.token;
    state.loading = true;
    state.note = "";
    state.cues = [];
    state.second = [];
    state.secondLang = store.data.secondaryLang || "";
    state.secondError = false;
    state.secondLoading = false;
    state.solidLang = "primary";
    state.secondRetries = 0;
    state.secondRetryAt = 0;
    state.trDetail = "";
    state.primaryApplied = "";
    state.primaryFailed = false;
    clearPrimary();
    render();

    let segs = [];
    let stale = 0;
    for (let i = 0; i < 60; i++) {
      if (token !== state.token) return;
      const live = findPanel() || panel;
      segs = readSegments(live);
      const first = segs.length ? segs[0].text : "";
      if (segs.length > 1) {
        if (!state.prevFirst || first !== state.prevFirst) break;
        stale++;
        if (stale > 8) break;
      }
      await sleep(250);
    }
    if (token !== state.token) return;
    if (segs.length) state.prevFirst = segs[0].text;

    let cues = segs;
    if (!cues.length) {
      const saved = await localTrack(id, "original");
      cues = validTrack(saved?.cues) ? saved.cues : await withTimeout(fetchPrimaryByApi(id), 15000, null);
    }
    if (token !== state.token) return;

    state.cues = cues || [];
    state.loading = false;

    if (!state.cues.length) {
      state.note = "Не удалось прочитать расшифровку. Откройте панель вручную или нажмите «Обновить».";
      render();
      return;
    }

    render();

    /* Языки сверху/снизу. Если мой язык отличается от языка видео —
       они меняются местами: сверху язык видео, снизу мой язык. */
    const tg = await withTimeout(effectiveTargets(id), 20000, {
      swap: false, videoLang: "",
      top: store.data.primaryLang || "auto",
      bottom: store.data.secondaryLang || ""
    });
    if (token !== state.token) return;
    const plSetting = store.data.primaryLang;
    const slSetting = store.data.secondaryLang;
    state.secondLang = tg.bottom;
    if (tg.swap) {
      console.log("[ytp] lang swap: video=" + tg.videoLang +
        " top=" + tg.top + " bottom=" + tg.bottom);
    }

    // Основной и второй язык запрашиваем одновременно.
    // src — исходные реплики (текст видео), их и переводим.
    const src = state.cues.map((c) => ({ start: c.start, text: c.text }));
    const jobs = [];
    if ((tg.bottom || (tg.top && tg.top !== "auto")) && validTrack(src)) {
      jobs.push(localTrack(id, "original", src, tg.videoLang));
    }

    const pl = tg.top;
    if (pl && pl !== "auto") {
      jobs.push((async () => {
        let next = null;
        let applied = "";
        let failed = false;
        // 1) своя дорожка YouTube на нужном языке (если видео есть)
        const saved = await localTrack(id, pl);
        const hit = validTrack(saved?.cues);
        const ownTrack = hit ? saved.cues : await withTimeout(fetchPrimaryTrack(id, pl), 12000, null);
        let gtxInfo = "";
        if (ownTrack && ownTrack.length) {
          /* В режиме автоподмены нативный текст может уже быть на языке
             видео — тогда подмена не нужна (и не портится разметка). */
          if (tg.swap && sameCues(ownTrack, state.cues)) {
            gtxInfo = "same-as-native";
          } else {
            next = ownTrack;
            applied = pl;
          }
        } else {
          // 2) резерв — Google Переводчик по тексту реплик
          const g = await translateLines(src.map((c) => c.text), pl);
          if (g && g.lines.length === src.length) {
            gtxInfo = "ok src=" + g.src;
            if (g.src !== pl) {
              next = src.map((c, i) => ({ start: c.start, text: g.lines[i] }));
              applied = pl;
            }
            // g.src === pl — видео уже на нужном языке, подмена не нужна
          } else {
            /* Если мой язык совпадает с языком видео — нативный текст уже
               на нём, и неудача переводчика не повод пугать сообщением. */
            failed = !(tg.videoLang && langMatch(pl, tg.videoLang));
            gtxInfo = "fail status=" + state.lastStatus;
          }
        }
        console.log(
          "[ytp] primary " + pl + ": track=" + (ownTrack ? ownTrack.length : "no") +
          " gtx=" + (gtxInfo || "-") + " cues=" + src.length
        );
        // Результат применяем, даже если параллельно стартовала новая
        // загрузка: это то же видео и тот же запрошенный язык. Иначе
        // служебные события YouTube (yt-navigate-finish, смена ?t= при
        // перемотке) отбрасывали готовый перевод — и язык «не менялся».
        const relevant = currentVideoId() === id && store.data.primaryLang === plSetting;
        if (token !== state.token && !relevant) {
          console.log("[ytp] primary " + pl + ": результат отброшен (сменилось видео)");
          return;
        }
        if (!hit && !failed && validTrack(next || src) && (next || ownTrack || gtxInfo.startsWith("ok")))
          await localTrack(id, pl, next || src, tg.videoLang);
        if (currentVideoId() !== id || store.data.primaryLang !== plSetting) return;
        if (next) state.cues = next;
        state.primaryApplied = applied;
        state.primaryFailed = failed;
        render();
      })());
    }

    if (tg.bottom) {
      jobs.push((async () => {
        const sl = tg.bottom;
        const key = id + "|" + sl;
        /* Показываем «загружается…» сразу, не дожидаясь ответа переводчика:
           иначе выбранный язык выглядит как «ничего не произошло». */
        state.secondLoading = true;
        state.secondError = false;
        render();
        /* Один и тот же перевод не запрашиваем дважды: смена языка приходит
           и событием storage, и сообщением из popup — два параллельных
           запроса приводили к 429 и «пустому» второму языку. */
        let pending = secondJobs.get(key);
        if (!pending) {
          pending = (async () => {
            return await withTimeout(fetchTranslation(id, sl, src, tg.videoLang), Math.max(25000, src.length * 150), null);
          })();
          secondJobs.set(key, pending);
          const clear = () => { if (secondJobs.get(key) === pending) secondJobs.delete(key); };
          pending.then(clear, clear);
        }
        const tr = await pending;
        const relevant = currentVideoId() === id &&
          (tg.swap ? store.data.primaryLang === plSetting : store.data.secondaryLang === slSetting);
        state.secondLoading = false;
        console.log(
          "[ytp] secondary " + sl + ": got=" + (tr ? tr.length : 0) +
          " detail=" + (state.trDetail || "-") + " status=" + state.lastStatus
        );
        if (!relevant || state.secondLang !== sl) return;
        if (tr && tr.length) {
          state.second = tr;
          state.secondError = false;
          state.secondRetries = 0;
          state.secondRetryAt = 0;
        } else if (relevant) {
          state.second = [];
          state.secondError = true;
          state.secondRetryAt = Date.now() + 45000;
        }
        render();
      })());
    }

    if (jobs.length) await Promise.all(jobs);
  }

  /* Смена только второго языка: основной текст не перезагружаем —
     сразу запрашиваем перевод и показываем «загружается…».
     Иначе loadData() обнулял всю панель и перевод «пропадал». */
  async function loadSecondaryOnly() {
    const id = currentVideoId();
    const panel = findPanel() || state.panel;
    if (!id || !panel) return;
    const prevBottom = state.secondLang;
    const tg = await withTimeout(effectiveTargets(id), 20000, {
      swap: false, videoLang: "",
      top: store.data.primaryLang || "auto",
      bottom: store.data.secondaryLang || ""
    });
    const plSetting = store.data.primaryLang;
    const slSetting = store.data.secondaryLang;
    state.secondLang = tg.bottom;
    state.secondError = false;
    state.trDetail = "";
    if (!state.secondLang) {
      state.second = [];
      state.secondLoading = false;
      render();
      return;
    }
    if (!state.cues.length) {
      loadData(id, panel);
      return;
    }
    /* Язык снизу не изменился (например, смена второго языка в режиме
       автоподмены) — повторно ничего не запрашиваем. */
    if (state.second.length && !state.secondError && prevBottom === tg.bottom) {
      render();
      return;
    }
    state.second = [];
    state.secondLoading = true;
    render();

    const sl = tg.bottom;
    const key = id + "|" + sl;
    let pending = secondJobs.get(key);
    if (!pending) {
      const src = state.cues.map((c) => ({ start: c.start, text: c.text }));
      pending = (async () => {
        const r = await withTimeout(fetchTranslation(id, sl, src, tg.videoLang), Math.max(25000, src.length * 150), null);
        return r;
      })();
      secondJobs.set(key, pending);
      const clear = () => { if (secondJobs.get(key) === pending) secondJobs.delete(key); };
      pending.then(clear, clear);
    }
    const tr = await pending;
    state.secondLoading = false;
    const stillWanted = tg.swap
      ? store.data.primaryLang === plSetting
      : store.data.secondaryLang === slSetting;
    if (currentVideoId() !== id || !stillWanted) return;
    if (tr && tr.length) {
      state.second = tr;
      state.secondError = false;
      state.secondRetries = 0;
      state.secondRetryAt = 0;
    } else {
      state.second = [];
      state.secondError = true;
      state.secondRetryAt = Date.now() + 45000;
    }
    console.log("[ytp] secondary " + sl + ": got=" + (tr ? tr.length : 0) +
      " detail=" + (state.trDetail || "-") + " status=" + state.lastStatus);
    render();
  }

  async function sync() {
    if (store.data.enabled === false) return false;
    const id = currentVideoId();
    if (!id) return;
    if (state.videoId === id && state.cues.length) {
      render();
      return;
    }
    const prevId = state.videoId;
    state.videoId = id;
    state.attempts = 0;
    state.tracksFor = "";
    if (prevId !== id) {
      state.pressedFor = null;
      state.lastExpandAt = 0;
    }
    // анти-мигание: если уже идёт процесс открытия, не начинаем новый,
    // но запоминаем, что после него нужно проверить видео ещё раз
    if (state.opening) { state.syncQueued = true; return; }
    state.opening = true;
    state.panel = null;

    try {
      if (!store.data.openOnLoad) {
        const p = findPanel();
        if (!p) return;
        ensureMount();
        await loadData(id, p);
        return;
      }

      const panel = await ensurePanel(15000);
      if (!panel) {
        // Панель не открылась (нет субтитров или кнопка не нашлась).
        // Повторно кнопку не жмём — иначе она начнёт закрывать панель.
        return;
      }
      ensureMount();
      await loadData(id, panel);
    } finally {
      state.opening = false;
      if (state.syncQueued) {
        state.syncQueued = false;
        setTimeout(sync, 300);
      }
    }
  }

  function hardReload() {
    state.cues = [];
    state.second = [];
    state.tracksFor = "";
    state.tracksHtmlFor = "";
    state.tracksHtml = null;
    state.prevFirst = "";
    state.attempts = 0;
    state.videoId = null;
    // если панель уже открыта — повторно кнопку не нажимаем
    if (findPanel()) state.pressedFor = currentVideoId();
    sync();
  }

  function onMessage(msg) {
    if (!msg) return;
    if (msg.type !== "ytp-reload") return;
    const id = currentVideoId();
    if (!id) return;
    // мягкое обновление: язык меняем с перезагрузкой текста, а стиль
    // (шрифт, размер, таймкоды, цвета) применяем к уже загруженному тексту
    // без повторного запроса — иначе панель мигала «без стиля».
    YTP.load().then((data) => {
      const primaryChanged = data.primaryLang !== store.data.primaryLang;
      const secondaryChanged = data.secondaryLang !== store.data.secondaryLang;
      const uiChanged = data.uiLang !== store.data.uiLang;
      store.data = data;
      if (data.enabled === false) return unmountOwn();
      if (uiChanged) {
        YTP.setUILang(data.uiLang || "auto");
        resetToolbar();
      }
      const p = findPanel();
      if (primaryChanged && p) {
        state.pressedFor = id;
        state.attempts = 0;
        loadData(id, p);
      } else if (secondaryChanged) {
        state.secondRetries = 0;
        state.secondRetryAt = 0;
        loadSecondaryOnly();
      } else {
        render();
      }
    });
  }

  function watch() {
    // Служебные события YouTube (yt-navigate-finish, смена ?t= при перемотке)
    // приходят и когда видео НЕ менялся. Раньше это сбрасывало загрузку
    // посреди перевода — язык «не применялся». Поэтому сбрасываем состояние
    // только при смене самого видео.
    window.addEventListener("yt-navigate-finish", () => {
      const id = currentVideoId();
      if (id && id === state.videoId && state.cues.length) return;
      state.videoId = null;
      state.cues = [];
      state.primaryApplied = "";
      state.primaryFailed = false;
      state.tracksFor = "";
      state.tracksHtmlFor = "";
      state.tracksHtml = null;
      state.pressedFor = null;
      state.lastExpandAt = 0;
      setTimeout(sync, 700);
    });
    window.addEventListener("yt-page-data-updated", () => {
      if (state.videoId !== currentVideoId()) {
        state.videoId = null;
        state.cues = [];
        state.primaryApplied = "";
        state.primaryFailed = false;
        state.tracksFor = "";
        state.pressedFor = null;
        setTimeout(sync, 900);
      }
    });

    let lastVid = currentVideoId();
    setInterval(() => {
      const v = currentVideoId();
      if (v === lastVid) return;
      lastVid = v;
      state.videoId = null;
      state.cues = [];
      state.primaryApplied = "";
      state.primaryFailed = false;
      state.tracksFor = "";
      state.pressedFor = null;
      state.lastExpandAt = 0;
      setTimeout(sync, 800);
    }, 1200);

    setInterval(() => {
      if (store.data.enabled === false || !currentVideoId()) return;
      try {
        /* В «Эпизодах» панель расшифровки уже не находится, но шапку с
           кнопками оставляем: иначе при переключении вкладки кнопки
           исчезают и появляются на других местах. */
        const panel = findPanel() || findEpisodesPanel();
        if (!panel || !panelMounted(panel) || isPanelFallen(panel)) {
          if (switching) return;
          clearPlaybackHighlight();
          /* Панели нет вовсе либо она «упала» под рекомендации — снимаем
             наши узлы, чтобы они не оставались в пересобранном поддереве.
             ensureMount() смонтирует их, когда панель вернётся. */
          unmountOwn();
          /* Панель могла закрыться при разворачивании/сворачивании
             видео — пробуем вернуть её на место. */
          maybeReopenPanel();
          return;
        }
        if (state.videoId !== currentVideoId()) {
          state.videoId = currentVideoId();
          state.panelSeenAt = 0;
          state.userClosedFor = null;
        }
        ensureMount();
        updateSyncButton();
        if (isEpisodesView(panel)) return;
        if (store.data.primary.solid) {
          setNativeHidden(true);
          if (state.own && !state.own.firstChild && state.cues.length) renderSolid();
        } else {
          applyNativeStyles();
          injectTranslations(false);
          injectPrimary(false);
        }
        applyPlaybackHighlight();
        if (!state.cues.length && !state.loading && state.attempts < 3) {
          state.attempts++;
          loadData(state.videoId, panel);
        }
        /* Перевод не пришёл (например, 429 у переводчиков) — пробуем
           сами, с паузой, без действий пользователя. */
        if (state.secondLang && state.secondError && !state.secondLoading &&
            state.cues.length && state.secondRetries < 3 &&
            Date.now() >= state.secondRetryAt) {
          state.secondRetries++;
          state.secondRetryAt = Date.now() + 45000;
          loadSecondaryOnly();
        }
      } catch (e) {
        console.warn("[ytp] tick:", e);
      }
    }, 700);

    window.addEventListener("keydown", (e) => {
      if (store.data.enabled !== false && e.altKey && (e.key === "r" || e.key === "R") && currentVideoId() && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        const panel = findPanel();
        if (panel && panelOpen(panel)) {
          const close = panel.querySelector("ytd-engagement-panel-title-header-renderer #visibility-button");
          if (close) press(close);
        } else {
          sync();
        }
      }
    }, true);
  }

  function init() {
    console.log("[ytp] content script v1.4.21 запущен:", location.href);
    /* Пользователь закрыл панель сам (крестик наш или родной) — после
       этого не открываем её автоматически, пока не сменится видео. */
    document.addEventListener("click", (e) => {
      const t = e.target;
      if (t && t.closest && t.closest("ytd-engagement-panel-title-header-renderer #visibility-button")) {
        state.userClosedFor = currentVideoId();
        state.panelSeenAt = 0;
      }
    }, true);
    try {
      browser.runtime.onMessage.addListener(onMessage);
    } catch (e) {}
    browser.storage.local.get("ytpFollow").then(res => setFollow(res.ytpFollow !== false)).catch(() => {});
    browser.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && changes.ytpFollow) setFollow(changes.ytpFollow.newValue !== false);
    });
    YTP.onExternalChange((next) => {
        if (YTP.same(next, store.data)) return;
        const primaryChanged = next.primaryLang !== store.data.primaryLang;
        const secondaryChanged = next.secondaryLang !== store.data.secondaryLang;
        const uiChanged = next.uiLang !== store.data.uiLang;
        const wasDisabled = store.data.enabled === false;
        store.data = next;
        if (next.enabled === false) return unmountOwn();
        if (wasDisabled) {
          YTP.setUILang(next.uiLang || "auto");
          state.cues = [];
          state.pressedFor = null;
          return sync();
        }
        if (uiChanged) {
          YTP.setUILang(next.uiLang || "auto");
          resetToolbar();
        } else {
          /* Применяем перевод интерфейса к уже созданным узлам. */
          if (state.toolbar) YTP.localizeDom(state.toolbar);
        }
        console.log("[ytp] settings changed" + (primaryChanged || secondaryChanged ? ", reloading text" : ", applying styles"));
        const id = currentVideoId();
        const panel = findPanel();
        if (primaryChanged && id && panel) {
          state.pressedFor = id;
          state.attempts = 0;
          loadData(id, panel);
        } else if (secondaryChanged && id) {
          state.secondRetries = 0;
          state.secondRetryAt = 0;
          loadSecondaryOnly();
        } else {
          render();
        }
    });

    YTP.load().then((data) => {
      store.data = data;
      YTP.setUILang(data.uiLang || "auto");
      watch();
      if (currentVideoId() && store.data.openOnLoad) setTimeout(sync, 1200);
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();

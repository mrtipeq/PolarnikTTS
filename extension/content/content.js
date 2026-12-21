// Content script (isolated world): the voice-over pipeline for the current YouTube video.
//   captions (sniffed /api/timedtext, json3) -> sentences -> translation (YouTube tlang or
//   server) -> look-ahead synthesis (server /tts) -> scheduled playback synced with the
//   video, with ducking of the original audio. Player-bar button toggles it.

(async () => {
  const TAG = "[PolarnikTTS]";
  const { ServerClient } = await import(chrome.runtime.getURL("lib/api.js"));
  const { loadSettings, saveSettings, onSettingsChanged, RESTART_KEYS } = await import(chrome.runtime.getURL("lib/settings.js"));
  const { createPanel } = await import(chrome.runtime.getURL("content/panel.js"));
  const { eventsToLines, linesToSentences, isPolishLike, parseTimedtext } = await import(chrome.runtime.getURL("content/captions.js"));
  const { initI18n, resolveTargetLang, normalizeLangTag, youtubeTlang, TARGET_LANGS } = await import(chrome.runtime.getURL("lib/i18n.js"));
  const { speakable } = await import(chrome.runtime.getURL("lib/pronounce.js"));

  // Diagnostic log: console + an in-memory ring buffer the popup can copy ("Copy log").
  const LOG = [];
  const t0 = Date.now();
  function remember(level, args) {
    const text = args.map((a) => {
      if (typeof a === "string") return a;
      try { return JSON.stringify(a); } catch { return String(a); }
    }).join(" ");
    LOG.push(`${new Date().toISOString().slice(11, 23)} +${((Date.now() - t0) / 1000).toFixed(1)}s ${level} ${text}`);
    while (LOG.length > 400) LOG.shift();
    persistLogSoon();
  }
  // The log is also kept in chrome.storage.local (last few YouTube tabs), so the options page
  // can show it even when the tab cannot be reached any more (closed, extension reloaded).
  const PAGE_ID = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  let persistTimer = null;
  function persistLogSoon() {
    if (persistTimer) return;
    persistTimer = setTimeout(async () => {
      persistTimer = null;
      try {
        const { diagLogs = {} } = await chrome.storage.local.get("diagLogs");
        diagLogs[PAGE_ID] = { updated: Date.now(), url: location.href, title: document.title, text: logText() };
        const keep = Object.entries(diagLogs).sort((a, b) => b[1].updated - a[1].updated).slice(0, 5);
        await chrome.storage.local.set({ diagLogs: Object.fromEntries(keep) });
      } catch { /* extension reloaded - this tab is orphaned */ }
    }, 1500);
  }
  const log = (...a) => { remember("INFO", a); console.info(TAG, ...a); };
  const warn = (...a) => { remember("WARN", a); console.warn(TAG, ...a); };
  function logText() {
    const m = chrome.runtime.getManifest();
    const head = [
      `PolarnikTTS ${m.version} diagnostic log`,
      `page: ${location.href}`,
      `browser: ${navigator.userAgent}`,
      `settings: enabled=${settings?.enabled} uiLang=${settings?.uiLang} targetLang=${settings?.targetLang} translator=${settings?.translator || "-"} engine=${settings?.engine || "default"} voice=${settings?.voice || "default"} server=${settings?.serverUrl}`,
      `session: ${session ? `${session.status} mode=${session.mode || "-"} translator=${session.translatorOverride || settings?.translator || "-"} sentences=${session.sentences?.length || 0} cursor=${session.cursor || 0} error=${session.lastError || "-"}` : "none"}`,
      `video time: ${(() => { const v = document.querySelector("video.html5-main-video"); return v ? v.currentTime.toFixed(1) + " s" : "-"; })()}`,
      "----",
    ];
    return head.concat(LOG).join("\n");
  }
  /** Short description of a timedtext URL for the log (no tokens). */
  const describeUrl = (url) => {
    try {
      const q = new URL(url, location.origin).searchParams;
      return `v=${q.get("v")} lang=${q.get("lang") || "-"} kind=${q.get("kind") || "-"} tlang=${q.get("tlang") || "-"} fmt=${q.get("fmt") || "-"} pot=${q.get("pot") ? "yes" : "NO"}`;
    } catch { return String(url).slice(0, 80); }
  };

  // ---- bridge to page.js (MAIN world) ------------------------------------------------
  let reqId = 0;
  const pending = new Map();
  window.addEventListener("message", (ev) => {
    if (ev.source !== window || ev.data?.__polarnik !== "resp") return;
    const p = pending.get(ev.data.id);
    if (p) { pending.delete(ev.data.id); p(ev.data.result); }
  });
  function page(cmd, args = {}, timeoutMs = 3000) {
    return new Promise((resolve) => {
      const id = ++reqId;
      pending.set(id, resolve);
      window.postMessage({ __polarnik: "req", id, cmd, args }, "*");
      setTimeout(() => { if (pending.delete(id)) resolve({ error: "page bridge timeout" }); }, timeoutMs);
    });
  }

  // ---- state ----------------------------------------------------------------------
  let settings = await loadSettings();
  let t = await initI18n(settings);
  const targetLang = () => resolveTargetLang(settings);
  let session = null;      // active VoiceOverSession for the current video
  let notice = "";           // user-visible remark for the current video (cleared on restart)

  // Server translators that just failed for a reason that will not go away in a minute (quota
  // used up, key rejected, rate limit, captcha) are skipped for a while - in every tab, so the
  // next video does not run into the same wall. { id: untilMs } in chrome.storage.local.
  const COOLDOWN_KEY = "translatorCooldown";
  async function cooledDown() {
    try {
      const { [COOLDOWN_KEY]: m = {} } = await chrome.storage.local.get(COOLDOWN_KEY);
      const now = Date.now();
      return new Set(Object.entries(m).filter(([, until]) => until > now).map(([id]) => id));
    } catch { return new Set(); }
  }
  async function coolDown(id, ms) {
    try {
      const { [COOLDOWN_KEY]: m = {} } = await chrome.storage.local.get(COOLDOWN_KEY);
      const now = Date.now();
      for (const [k, until] of Object.entries(m)) if (until <= now) delete m[k];
      m[id] = now + ms;
      await chrome.storage.local.set({ [COOLDOWN_KEY]: m });
    } catch { /* extension reloaded */ }
  }
  /** Why a translator failed, for the user and for how long to skip it (0 = transient). */
  function translatorFailure(msg) {
    const m = String(msg || "");
    if (/\b456\b|quota|limit exceeded|character limit/i.test(m)) return { why: t("err.translatorQuota"), ms: 6 * 3600e3 };
    if (/\b(401|403)\b|unauthori[sz]ed|forbidden|invalid (api )?key|not configured/i.test(m)) return { why: t("err.translatorAuth"), ms: 3600e3 };
    if (/\b429\b|too many requests|rate.?limit/i.test(m)) return { why: t("err.rateLimited"), ms: 15 * 60e3 };
    if (/blocked (requests from this network|by Google)/i.test(m)) return { why: t("err.googleBlocked"), ms: 15 * 60e3 };
    return { why: m.replace(/^\/translate: (HTTP \d+ )?/, "").slice(0, 160), ms: 0 };
  }
  let button = null;       // player-bar button element
  let panel = null;        // in-player settings panel

  onSettingsChanged((s) => {
    const needsRestart = RESTART_KEYS.some((k) => s[k] !== settings[k]);
    const wasEnabled = settings.enabled;
    const uiChanged = s.uiLang !== settings.uiLang;
    settings = s;
    if (uiChanged) initI18n(settings).then((tt) => { t = tt; updateButton(); panel?.rerender(); });
    updateButton();
    panel?.rerender();
    session?.applyLiveSettings();
    if (!s.enabled) { session?.destroy(); session = null; }
    else if (!session || needsRestart || !wasEnabled) restartSession();
  });
  // slider being dragged in the panel: preview the voice volume without saving
  window.addEventListener("polarnik-live", (ev) => {
    if (ev.detail?.voiceVolume !== undefined && session?.current) session.current.el.volume = ev.detail.voiceVolume;
  });

  // ---- player-bar button ----------------------------------------------------------
  const ICON = `<svg viewBox="0 0 36 36" width="100%" height="100%"><rect x="6" y="6" width="24" height="24" rx="5" fill="currentColor" opacity=".18"/><text x="18" y="25" text-anchor="middle" font-family="Arial,sans-serif" font-weight="700" font-size="17" fill="currentColor">P</text><circle class="polarnik-dot" cx="27" cy="9" r="4"/></svg>`;

  function ensureButton() {
    if (button && document.contains(button)) return button;
    const controls = document.querySelector(".ytp-right-controls");
    if (!controls) return null;
    button = document.createElement("button");
    button.className = "ytp-button polarnik-btn";
    button.innerHTML = ICON;
    button.addEventListener("click", () => {
      if (session?.status === "nocaptions") restartSession();   // check again right away
      if (!panel) {
        const host = document.querySelector(".html5-video-player") || controls.parentElement;
        panel = createPanel({
          container: host,
          getSettings: () => settings,
          saveSettings,
          client: () => new ServerClient(settings.serverUrl, settings.serverToken),
          onServerStarted: () => restartSession(),
          t: (key, subs) => t(key, subs),
          targetLang,
        });
      }
      panel.toggle();
    });
    controls.insertBefore(button, controls.firstChild);
    updateButton();
    return button;
  }

  function modeLabel(mode) {
    return { native: t("mode.native"), youtube: t("mode.youtube"), server: t("mode.server") }[mode] || "…";
  }

  function updateButton(status, detail) {
    if (!button) return;
    const st = !settings.enabled ? "off" : (status || session?.status || "idle");
    button.dataset.status = st;
    const engine = settings.engine || t("panel.default");
    const voice = settings.voice ? ` / ${settings.voice}` : "";
    const msgs = {
      off: `PolarnikTTS: ${t("status.off")}`,
      idle: `PolarnikTTS: ${t("status.idle")} – ${engine}${voice}`,
      loading: `PolarnikTTS: ${t("status.loading")}`,
      working: session?.hold ? `PolarnikTTS: ${t("status.holding")}`
        : `PolarnikTTS: ${t("status.working", { mode: modeLabel(session?.mode) })} – ${engine}${voice}` + (notice ? ` · ${notice}` : ""),
      nocaptions: `PolarnikTTS: ${t("status.nocaptions")}`,
      error: `PolarnikTTS: ${t("status.error", { error: detail || session?.lastError || "?" })}`,
    };
    button.title = msgs[st] || msgs.idle;
  }

  // ---- ducking of the original audio ----------------------------------------------
  class Ducker {
    constructor(video) {
      this.video = video;
      this.base = video.volume;
      this.ducked = false;
      this.ourValue = null;
      this.timer = null;
      video.addEventListener("volumechange", () => {
        if (this.ourValue !== null && Math.abs(video.volume - this.ourValue) < 0.005) return; // our own change
        this.base = video.volume;                  // user moved the slider
        if (this.ducked) this.apply(true);
      });
    }
    factor() { return Math.pow(10, settings.duckingDb / 20); }
    apply(on) {
      this.ducked = on;
      const target = on ? this.base * this.factor() : this.base;
      clearInterval(this.timer);
      const steps = 6, from = this.video.volume, step = (target - from) / steps;
      let i = 0;
      this.timer = setInterval(() => {
        i++;
        const v = i >= steps ? target : from + step * i;
        this.ourValue = Math.max(0, Math.min(1, v));
        this.video.volume = this.ourValue;
        if (i >= steps) clearInterval(this.timer);
      }, 25);
    }
    release() { clearInterval(this.timer); if (this.ducked) { this.ducked = false; this.ourValue = this.base; this.video.volume = this.base; } }
  }

  // ---- the session: one per video ------------------------------------------------
  class VoiceOverSession {
    constructor(videoId, video, forceYoutube = false) {
      this.videoId = videoId;
      this.video = video;
      this.status = "loading";
      this.lastError = "";
      this.sentences = [];
      this.audio = new Map();       // index -> {url, duration}
      this.inflight = new Set();    // indices being synthesized
      this.translating = new Set(); // indices being translated
      this.cursor = 0;
      this.current = null;          // {index, el}
      this.destroyed = false;
      this.translateFailures = 0;   // consecutive failed translation batches
      this.translatedCount = 0;
      this.forceYoutube = forceYoutube;
      this.hold = null;             // {until} while the video is paused waiting for the first LLM batch
      this.client = new ServerClient(settings.serverUrl, settings.serverToken);
      this.nativeSpeed = true;      // does the engine honour the speed setting itself?
      this.client.engines().then((list) => {
        const eng = list.find((x) => x.id === (settings.engine || "")) || list.find((x) => x.id === "edge_tts");
        if (eng && eng.native_speed === false) this.nativeSpeed = false;
      }).catch(() => {});
      this.ducker = new Ducker(video);
      this.lastTime = video.currentTime;
      this.tick = this.tick.bind(this);
      this.timer = setInterval(this.tick, 100);
      this.start().catch((e) => this.fail(String(e?.message || e)));
    }

    fail(msg) { this.lastError = msg; this.status = "error"; warn("session error:", msg); updateButton("error", msg); }

    async start() {
      updateButton("loading");
      const events = await this.loadCaptions();
      if (this.destroyed) return;
      if (!events) return;
      const lines = eventsToLines(events);
      this.sentences = linesToSentences(lines);
      log(`${this.sentences.length} sentences (${this.mode}) for ${this.videoId}`);
      if (!this.sentences.length) {
        // a track exists but its text came back empty (pot race, unexpected format) - this is
        // not "no captions": report it as an error so the user is not told the video has none
        warn(`caption track parsed to ${events.length} events / ${lines.length} lines - nothing to speak`);
        this.fail(t("err.noCaptionBody"));
        return;
      }
      if (this.mode !== "server") this.sentences.forEach((s) => { s.pl = s.text; });
      else if (!this.video.paused) {
        this.hold = { until: Date.now() + 20000 };
        // the user pressing play while we hold means "go on without waiting"
        this.video.addEventListener("play", () => { this.hold = null; }, { once: true });
      }
      this.status = "working";
      updateButton();
      // Reposition the cursor to the current playhead and let tick() drive everything.
      this.cursor = this.findCursor(this.video.currentTime * 1000, true);
    }

    /** Pick the best caption track: manual in the target language (spoken as is) > manual
     *  original (English first) > auto-generated in the target language > any auto (English first). */
    static pickTrack(tracks, target) {
      const base = (x) => normalizeLangTag(x.languageCode || "");
      return tracks.find((x) => base(x) === target && !x.kind)
        || tracks.find((x) => base(x) === "en" && !x.kind)
        || tracks.find((x) => !x.kind)
        || tracks.find((x) => base(x) === target)
        || tracks.find((x) => base(x) === "en")
        || tracks[0] || null;
    }

    /** Choose a track, have the player load it, capture the player's own response (or, as
     *  a fallback, re-fetch a sniffed URL that carries a proof-of-origin token). */
    async loadCaptions() {
      let info = await page("playerInfo");
      if (!info.ready) throw new Error("player not ready");
      // During a pre-roll ad the player (captions module, setOption) belongs to the ad: wait
      for (let i = 0; info.ad && i < 600 && !this.destroyed; i++) {
        if (i === 0) log("ad is playing - waiting for the video");
        await new Promise((res) => setTimeout(res, 500));
        info = await page("playerInfo");
      }
      // Right after navigation (and in a tab opened in the background, where YouTube defers
      // loading the player) the caption list can stay empty for a while. Poll for up to
      // ~12 s of *visible* time before concluding the video has no captions; the session
      // keeps watching afterwards and restarts as soon as a track shows up (watchForCaptions).
      let ct = null;
      for (let waited = 0; waited < 12000 && !this.destroyed;) {
        ct = await page("captionTracks");
        if (!ct.ok) throw new Error(ct.error);
        if (ct.tracks.length && (!ct.videoId || ct.videoId === this.videoId)) break;
        await new Promise((res) => setTimeout(res, 400));
        if (!document.hidden) waited += 400;
      }
      if (this.destroyed) return null;
      if (!ct.tracks.length || (ct.videoId && ct.videoId !== this.videoId)) {
        log("no caption tracks reported by the player", ct.diag || {}, "player video:", ct.videoId, "page video:", this.videoId);
        this.status = "nocaptions";
        updateButton();
        watchForCaptions(this);
        return null;
      }
      const target = targetLang();
      this.targetLang = target;
      const track = VoiceOverSession.pickTrack(ct.tracks, target);
      const wantLang = track.languageCode, wantKind = track.kind || "";
      this.srcLang = wantLang.split("-")[0].toLowerCase();
      if (normalizeLangTag(wantLang) === target) this.mode = "native";      // the track is already in the target language
      else this.mode = (settings.translator === "youtube" || this.forceYoutube) ? "youtube" : "server";
      const wantTlang = this.mode === "youtube" ? youtubeTlang(target) : "";
      log("caption tracks:", ct.tracks.map((t) => `${t.languageCode}${t.kind ? "/" + t.kind : ""} [${t.source}]`).join(", "),
        "-> using", wantLang, wantKind || "manual", wantTlang ? `translated to ${wantTlang} by YouTube` : "", `(${this.mode})`);

      let got = await this.fetchTrackBody(ct, wantLang, wantKind, wantTlang);
      if (!got.body && this.mode === "youtube" && !this.destroyed) {
        // YouTube refuses its own auto-translation surprisingly often (HTTP 429 "too many
        // requests" from the translation backend). Take the original track instead and let
        // the engine server translate it - with the built-in free Google Translate unless the
        // user has a server translator of their own.
        this.mode = "server";
        this.youtubeRefused = true;
        this.translatorOverride = (await this.pickFallbackTranslator()) || "google";
        const trName = this.translatorOverride === "google" ? "Google Translate" : this.translatorOverride;
        notice = t(got.rateLimited ? "notice.youtubeRateLimited" : "notice.youtubeTranslateFailed", { translator: trName });
        warn(`YouTube translation unavailable${got.rateLimited ? " (HTTP 429)" : ""} - using the original track and the server translator "${this.translatorOverride}"`);
        got = await this.fetchTrackBody(ct, wantLang, wantKind, "");
      }
      if (this.destroyed) return null;
      const body = got.body;
      if (!body) throw new Error(t(got.rateLimited ? "err.rateLimited" : "err.noCaptionBody"));

      const events = parseTimedtext(body);
      if (!events) throw new Error(t("err.captionFormat"));
      if (this.mode === "server" && events.length && target === "pl") {
        const sample = eventsToLines(events).slice(0, 20).map((l) => l.text).join(" ");
        if (isPolishLike(sample)) this.mode = "native";                       // mislabelled track
      }
      return events;
    }

    /** Translator to use when YouTube refuses its own translation or a server translator
     *  fails: one the user set up with their own key or a local model (they do not share the
     *  network's Google quota), the free built-in Google Translate as the last resort. Skips
     *  translators that failed recently (see coolDown) and those in `exclude`. null = none left. */
    async pickFallbackTranslator(exclude = []) {
      const order = ["deepl", "gemini", "openai", "anthropic", "ollama"];
      const skip = new Set([...exclude, ...(await cooledDown())]);
      try {
        const { items = [] } = await this.client.translators();
        log("server translators ready:", items.filter((x) => x.ready).map((x) => x.id).join(", ") || "none",
          skip.size ? `(skipping ${[...skip].join(", ")})` : "");
        const ready = items.filter((x) => x.ready && x.id !== "youtube" && !skip.has(x.id));
        const own = ready.filter((x) => x.id !== "google");
        own.sort((a, b) => (order.indexOf(a.id) + 1 || 99) - (order.indexOf(b.id) + 1 || 99));
        if (own.length) return own[0].id;
        if (ready.some((x) => x.id === "google")) return "google";
        if (!items.length && !skip.has("google")) return "google";   // old server without a list
        return null;
      } catch (e) {
        warn("could not list the server translators:", e.message);
        return skip.has("google") ? null : "google";
      }
    }

    /** Get the text of one caption track: what the player already loaded, a re-fetch of a URL
     *  it used, or a fresh load requested from the player. Returns {body, rateLimited}. */
    async fetchTrackBody(ct, wantLang, wantKind, wantTlang) {
      let rateLimited = false;
      const matches = (urlStr) => {
        try {
          const q = new URL(urlStr, location.origin).searchParams;
          if (q.get("v") && q.get("v") !== this.videoId) return false;
          return (q.get("lang") || "") === wantLang && (q.get("kind") || "") === wantKind && (q.get("tlang") || "") === wantTlang;
        } catch { return false; }
      };
      const usable = (c) => {
        if (!matches(c.url)) return false;
        if (c.status >= 400) { if (c.status === 429) rateLimited = true; return false; }
        return true;
      };

      // 1) maybe the player already loaded exactly this track (captured by page.js hooks)
      let body = null;
      const already = await page("capturedTimedtext", { afterSeq: 0 });
      log(`current player track: ${ct.current.languageCode || "off"}/${ct.current.kind || "-"} tlang=${ct.current.translationLanguage || "-"}; sources`, ct.diag || {});
      log(`want lang=${wantLang} kind=${wantKind || "-"} tlang=${wantTlang || "-"}; already captured: ${(already.items || []).length}`,
        (already.items || []).map((c) => `[${describeUrl(c.url)} HTTP ${c.status ?? "?"} ${c.body.length} chars]`).join(" "));
      const hit = (already.items || []).filter(usable).pop();
      if (hit) { body = hit.body; log("caption body: captured from the player"); }

      // 2) re-fetch a timedtext URL the player already used for this track (any translation):
      //    it carries the pot token, so YouTube answers with the real text
      const fetchKnown = async () => {
        const r = await page("fetchTimedtext", { videoId: this.videoId, lang: wantLang, kind: wantKind, tlang: wantTlang }, 20000);
        if (r.rateLimited) rateLimited = true;
        if (r.ok) log(`caption body: re-fetched a URL the player used (${r.body.length} chars)`);
        else if (r.error || r.candidates || r.urls) log(`re-fetch of known URLs: ${r.error || "no body"}; known timedtext URLs: ${r.urls ?? "?"}, matching with pot: ${r.candidates ?? "?"}`, (r.tries || []).join(" | "));
        return r.ok ? r.body : null;
      };
      if (!body) body = await fetchKnown();

      // 3) ask the player to load the track and take its response (hooks or Resource Timing).
      //    Switching captions off first makes the player request it even if this exact track
      //    is already selected (otherwise it serves it from memory and nothing is fetched).
      //    A 429 answer is final for this attempt: asking again only prolongs the block.
      if (!body && !rateLimited) {
        const wasOn = !!ct.current.languageCode;
        let seq = already.seq || 0;
        for (let attempt = 0; attempt < 3 && !body && !rateLimited && !this.destroyed; attempt++) {
          await page("hideCaptions");
          await new Promise((res) => setTimeout(res, 300));
          const r = await page("setCaptionTrack", { languageCode: wantLang, kind: wantKind, translationLanguage: wantTlang });
          if (!r.ok) throw new Error(r.error);
          const deadline = Date.now() + (attempt === 0 ? 10000 : 8000);   // a long auto-translated track can take a while
          let lastKnown = Date.now();
          while (Date.now() < deadline && !body && !rateLimited && !this.destroyed) {
            await new Promise((res) => setTimeout(res, 200));
            const got = await page("capturedTimedtext", { afterSeq: seq });
            if (got.error) log(`bridge: ${got.error}`);
            seq = got.seq || seq;
            for (const c of got.items || []) log(`player fetched: ${describeUrl(c.url)} HTTP ${c.status ?? "?"} ${c.body.length} chars${matches(c.url) ? " (wanted)" : " (other)"}`);
            const m = (got.items || []).filter(usable).pop();
            if (m) { body = m.body; log("caption body: captured after selecting the track"); break; }
            if (Date.now() - lastKnown > 1500) { lastKnown = Date.now(); body = await fetchKnown(); }
          }
          // 4) last resort: the URL sniffed by the service worker (webRequest)
          if (!body && !rateLimited) body = await this.refetchSniffed(wantLang, wantKind, wantTlang);
          if (!body) log(`no caption body yet (attempt ${attempt + 1})${rateLimited ? " - YouTube answered HTTP 429 (too many requests)" : ", retrying"}`);
        }
        // Leave the captions as the user had them: hidden, or their previous track.
        if (!wasOn) page("hideCaptions");
        else page("setCaptionTrack", { languageCode: ct.current.languageCode, kind: ct.current.kind, translationLanguage: ct.current.translationLanguage });
      }
      return { body, rateLimited };
    }

    /** Fallback: re-fetch the URL the player used, if it carries a proof-of-origin token. */
    async refetchSniffed(lang, kind, tlang) {
      const entry = await chrome.runtime.sendMessage({ type: "get_timedtext" });
      if (!entry) { log("service worker saw no timedtext request for this tab"); return null; }
      log(`service worker saw: ${describeUrl(entry.url)}`);
      let u;
      try { u = new URL(entry.url); } catch { return null; }
      const q = u.searchParams;
      if (q.get("v") && q.get("v") !== this.videoId) return null;
      if (!q.get("pot")) { log("sniffed timedtext URL has no pot token - skipping re-fetch"); return null; }
      if ((q.get("lang") || "") !== lang || (q.get("kind") || "") !== kind) return null;
      q.set("fmt", "json3");
      if (tlang) q.set("tlang", tlang); else q.delete("tlang");
      try {
        const r = await fetch(u.toString(), { headers: entry.headers, credentials: "include" });
        const text = await r.text();
        if (!r.ok || text.length < 20) { log(`sniffed re-fetch gave HTTP ${r.status}, ${text.length} bytes`); return null; }
        return text;
      } catch (e) {
        warn("re-fetch failed:", e.message);
        return null;
      }
    }

    /** First sentence worth speaking at tMs. After a seek, skip a sentence whose slot is mostly over. */
    findCursor(tMs, afterSeek = false) {
      let i = 0;
      while (i < this.sentences.length) {
        const s = this.sentences[i];
        if (s.slotEnd >= tMs) {
          if (!afterSeek) break;
          const remaining = (s.slotEnd - tMs) / Math.max(1, s.slotEnd - s.start);
          if (remaining >= 0.4 || s.start >= tMs) break;
        }
        i++;
      }
      return i;
    }

    // ---- translation (server mode) --------------------------------------------
    async ensureTranslated(fromIdx, toIdx) {
      if (this.mode !== "server") return;
      const batch = [];
      for (let i = fromIdx; i <= toIdx && i < this.sentences.length; i++) {
        const s = this.sentences[i];
        if (s.pl === undefined && !this.translating.has(i)) batch.push(i);
        if (batch.length >= 8) break;
      }
      if (!batch.length) return;
      batch.forEach((i) => this.translating.add(i));
      const first = batch[0], last = batch[batch.length - 1];
      const t0 = performance.now();
      try {
        const res = await this.client.translate({
          sentences: batch.map((i) => this.sentences[i].text),
          sourceLang: this.srcLang || "auto",
          contextBefore: this.sentences.slice(Math.max(0, first - 3), first).map((s) => s.pl || s.text),
          contextAfter: this.sentences.slice(last + 1, last + 4).map((s) => s.text),
          translator: this.translatorOverride || settings.translator,
          targetLang: this.targetLang,
        });
        res.translations.forEach((t, k) => { this.sentences[batch[k]].pl = t; });
        this.translatedCount += batch.length;
        this.translateFailures = 0;
        log(`translated ${batch.length} sentences (${first}-${last}) by ${res.translator || this.translatorOverride || settings.translator} in ${Math.round(performance.now() - t0)} ms: "${this.sentences[first].text.slice(0, 80)}" -> "${String(res.translations[0] || "").slice(0, 120)}"`);
      } catch (e) {
        if (this.destroyed) return;
        this.translateFailures++;
        warn(`translation failed (${this.translateFailures}):`, e.message);
        this.lastError = /translator not configured: google/.test(e.message) ? t("err.serverNoGoogle")
          : /blocked (requests from this network|by Google)/i.test(e.message) ? t("err.googleBlocked")
          : t("err.translation", { error: e.message });
        const current = this.translatorOverride || settings.translator;
        const failure = translatorFailure(e.message);
        if (failure.ms || this.translateFailures >= 2) {
          // This translator is out for now (DeepL quota, bad key, rate limit, captcha...):
          // switch to the next one the server offers instead of stopping the voice-over.
          if (failure.ms) await coolDown(current, failure.ms);
          this.triedTranslators = [...(this.triedTranslators || []), current];
          const next = await this.pickFallbackTranslator(this.triedTranslators);
          if (this.destroyed) return;
          if (next) {
            const name = (id) => (id === "google" ? "Google Translate" : id);
            notice = t("notice.translatorSwitched", { from: name(current), why: failure.why, to: name(next) });
            warn(`translator "${current}" failed (${failure.why}) - switching to "${next}"`);
            this.translatorOverride = next;
            this.translateFailures = 0;
            this.lastError = "";
            return;                          // the next tick retries these sentences with `next`
          }
          if (!this.youtubeRefused && !this.forceYoutube) {
            // no server translator left - YouTube's own auto-translate is the last option
            notice = t("notice.translatorFallback", { translator: current, error: failure.why });
            warn(notice);
            setTimeout(() => restartSession({ forceYoutube: true, notice }), 0);
            return;
          }
          this.fail(t("err.noTranslatorLeft", { why: failure.why }));
          return;
        }
        // leave the sentences untranslated so the next tick retries them after a short pause
        await new Promise((res) => setTimeout(res, 1500));
      } finally {
        batch.forEach((i) => this.translating.delete(i));
      }
    }

    // ---- synthesis ---------------------------------------------------------------
    async ensureSynthesized(fromIdx, toIdx) {
      let started = 0;
      for (let i = fromIdx; i <= toIdx && i < this.sentences.length; i++) {
        if (this.inflight.size >= 2 || started >= 2) break;
        const s = this.sentences[i];
        if (this.audio.has(i) || this.inflight.has(i) || s.pl === undefined || !s.pl) continue;
        this.inflight.add(i);
        started++;
        this.synthesize(i).finally(() => this.inflight.delete(i));
      }
    }

    async synthesize(i) {
      const s = this.sentences[i];
      try {
        // pronunciation exceptions: "6V" -> "sześć woltów", "w 2004 roku" -> "w dwa tysiące czwartym roku", user rules
        const text = speakable(s.pl, { lang: this.targetLang, builtin: settings.pronBuiltin !== false, rulesText: settings.pronRules });
        if (text !== s.pl && (this.pronLogged || 0) < 20) { this.pronLogged = (this.pronLogged || 0) + 1; log(`pronunciation #${i}: "${s.pl.slice(0, 100)}" -> "${text.slice(0, 140)}"`); }
        const res = await this.client.tts({ text, engine: settings.engine, voice: settings.voice, speed: settings.speed, lang: this.targetLang });
        if (this.destroyed) return;
        const url = URL.createObjectURL(res.blob);
        let duration = res.duration;
        if (!duration) duration = await probeDuration(url);
        this.audio.set(i, { url, duration });
      } catch (e) {
        warn(`tts failed for #${i}:`, e.message);
        this.lastError = /Failed to fetch/i.test(e.message) ? t("err.serverDown") : `TTS: ${e.message}`;
        this.audio.set(i, { url: null, duration: 0, error: e.message });
        updateButton("error", this.lastError);
      }
    }

    // ---- playback ----------------------------------------------------------------
    tick() {
      if (this.destroyed || this.status !== "working") return;
      const v = this.video;
      const tMs = v.currentTime * 1000 + settings.offsetMs;

      // seek detection
      if (Math.abs(v.currentTime - this.lastTime) > 1.5) {
        this.stopCurrent();
        this.cursor = this.findCursor(tMs, true);
      }
      this.lastTime = v.currentTime;

      // pause / resume
      if (this.current) {
        if (v.paused && !this.current.el.paused) this.current.el.pause();
        else if (!v.paused && this.current.el.paused && !this.current.el.ended) this.current.el.play().catch(() => {});
      }

      // LLM translation of the first batch takes a few seconds; hold the video until the
      // sentence at the playhead has its audio, so the user does not get a silent start.
      if (this.hold) {
        const idx = this.findCursor(tMs);
        const ready = idx >= this.sentences.length || this.sentences[idx].start > tMs + 3000 || this.audio.has(idx);
        if (ready || Date.now() > this.hold.until || this.translateFailures) {
          this.hold = null;
          if (v.paused) v.play().catch(() => {});
          updateButton();
        } else {
          if (!v.paused) v.pause();
          this.ensureTranslated(this.cursor, this.findCursor(tMs + settings.lookaheadS * 1000));
          this.ensureSynthesized(this.cursor, this.cursor + 1);
          return;
        }
      }
      if (v.paused) return;

      // keep the pipeline ahead of the playhead
      const horizon = tMs + settings.lookaheadS * 1000;
      const lastIdx = this.findCursor(horizon);
      this.ensureTranslated(this.cursor, lastIdx);
      this.ensureSynthesized(this.cursor, Math.max(this.cursor + 1, lastIdx));

      if (this.current) return;

      // skip sentences whose slot is over (we could not speak them in time)
      while (this.cursor < this.sentences.length && this.sentences[this.cursor].slotEnd < tMs - 300) {
        const a = this.audio.get(this.cursor);
        if (a?.url) { URL.revokeObjectURL(a.url); this.audio.delete(this.cursor); }
        this.cursor++;
      }
      if (this.cursor >= this.sentences.length) return;
      const s = this.sentences[this.cursor];
      if (s.start > tMs) return;                   // not yet time
      const a = this.audio.get(this.cursor);
      if (!a) return;                              // still synthesizing; tick again in 100 ms
      if (!a.url) { this.cursor++; return; }       // synthesis error - skip
      this.play(this.cursor, a, tMs);
    }

    play(index, a, tMs) {
      const s = this.sentences[index];
      const el = new Audio(a.url);
      el.preservesPitch = true;
      el.volume = Math.max(0, Math.min(1, settings.voiceVolume));
      // fit the audio into the remaining slot: speed the voice up (never slower than 1x),
      // or - in "video" lag mode - slow the video down instead when 1x would not fit
      // engines without a native speed parameter: apply the speaking-rate setting here
      const base = this.nativeSpeed ? 1.0 : Math.max(0.5, Math.min(2.0, settings.speed || 1.0));
      const available = Math.max(0.4, (s.slotEnd - tMs) / 1000);
      const needed = a.duration ? (a.duration / base) / available : 1.0;
      let rate = 1.0;
      if (needed > 1.0) {
        if (settings.lagMode === "video") {
          rate = Math.min(1.1, needed);
          if (needed > 1.1) this.slowVideo(Math.max(0.5, 1.1 / needed));
        } else {
          rate = Math.min(settings.maxRate, needed);
        }
      }
      el.playbackRate = rate * base;
      const late = (tMs - s.start) / 1000;
      if (late > 0.35 && a.duration && late < a.duration - 0.5) el.currentTime = late * 0.5; // catch up a bit
      this.current = { index, el };
      this.ducker.apply(true);
      const done = () => {
        if (this.current?.el !== el) return;
        this.current = null;
        this.cursor = index + 1;
        this.restoreVideoRate();
        URL.revokeObjectURL(a.url);
        this.audio.delete(index);
        // keep ducked if the next sentence is imminent
        const next = this.sentences[index + 1];
        if (!next || next.start - this.video.currentTime * 1000 > 800) this.ducker.apply(false);
      };
      el.addEventListener("ended", done);
      el.addEventListener("error", done);
      el.play().catch((e) => { warn("audio play failed:", e.message); done(); });
    }

    /** Live-applicable settings (volume, ducking) for the sentence being spoken. */
    applyLiveSettings() {
      if (this.current) this.current.el.volume = Math.max(0, Math.min(1, settings.voiceVolume));
      if (this.ducker.ducked) this.ducker.apply(true);
    }

    slowVideo(factor) {
      if (this.savedRate === undefined) this.savedRate = this.video.playbackRate;
      this.video.playbackRate = Math.round(factor * 20) / 20;
    }

    restoreVideoRate() {
      if (this.savedRate !== undefined) { this.video.playbackRate = this.savedRate; this.savedRate = undefined; }
    }

    stopCurrent() {
      if (!this.current) return;
      const { el, index } = this.current;
      this.current = null;
      this.restoreVideoRate();
      el.pause();
      const a = this.audio.get(index);
      if (a?.url) URL.revokeObjectURL(a.url);
      this.audio.delete(index);
      this.ducker.apply(false);
    }

    destroy() {
      this.destroyed = true;
      clearInterval(this.timer);
      this.stopCurrent();
      this.restoreVideoRate();
      for (const a of this.audio.values()) if (a.url) URL.revokeObjectURL(a.url);
      this.audio.clear();
      this.ducker.release();
      if (this.status === "working") this.status = "idle";
    }
  }

  function probeDuration(url) {
    return new Promise((resolve) => {
      const el = new Audio(url);
      el.addEventListener("loadedmetadata", () => resolve(isFinite(el.duration) ? el.duration : 0));
      el.addEventListener("error", () => resolve(0));
    });
  }

  // ---- page lifecycle ---------------------------------------------------------------
  function currentVideoId() {
    return location.pathname === "/watch" ? new URLSearchParams(location.search).get("v") : null;
  }

  let restartGen = 0;
  async function restartSession(opts = {}) {
    session?.destroy();
    session = null;
    stopCaptionWatch();
    notice = opts.notice || "";
    const gen = ++restartGen;
    const videoId = currentVideoId();
    if (!videoId || !settings.enabled) { updateButton(); return; }
    // YouTube does not build the player of a tab opened in the background until it is shown
    while (document.hidden && gen === restartGen) await new Promise((r) => setTimeout(r, 500));
    // wait for the player and the bridge to switch to this video (slow machines, many tabs)
    let video = null;
    for (let i = 0; i < 60 && gen === restartGen; i++) {
      video = document.querySelector("video.html5-main-video");
      const info = await page("playerInfo");
      if (video && info.ready && info.videoId === videoId) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    if (gen !== restartGen || videoId !== currentVideoId()) return;   // superseded by a newer restart
    if (!video) { updateButton(); return; }
    session = new VoiceOverSession(videoId, video, !!opts.forceYoutube);
  }

  // ---- "no captions" is not final -------------------------------------------------
  // Captions can appear later: the user turns CC on, the tab becomes visible, the player
  // finishes loading its caption module. While the status is "nocaptions", watch for that
  // and restart the session as soon as a track is listed.
  let captionWatch = null;
  function stopCaptionWatch() {
    if (!captionWatch) return;
    clearInterval(captionWatch.timer);
    window.removeEventListener("message", captionWatch.onMsg);
    document.removeEventListener("visibilitychange", captionWatch.check);
    captionWatch = null;
  }
  function watchForCaptions(forSession) {
    stopCaptionWatch();
    const started = Date.now();
    const w = { busy: false };
    w.check = async () => {
      if (w.busy || document.hidden) return;
      if (session !== forSession || forSession.status !== "nocaptions" || forSession.videoId !== currentVideoId()) { stopCaptionWatch(); return; }
      if (Date.now() - started > 10 * 60 * 1000) { stopCaptionWatch(); return; }
      w.busy = true;
      try {
        const ct = await page("captionTracks");
        if (ct.ok && ct.tracks.length && (!ct.videoId || ct.videoId === forSession.videoId)) {
          log("caption tracks appeared - restarting the voice-over", ct.tracks.map((t) => `${t.languageCode}/${t.kind || "manual"}`).join(", "));
          restartSession();
        }
      } finally { w.busy = false; }
    };
    w.onMsg = (ev) => { if (ev.source === window && ev.data?.__polarnik === "timedtext") setTimeout(w.check, 300); };
    w.timer = setInterval(w.check, 3000);
    window.addEventListener("message", w.onMsg);
    document.addEventListener("visibilitychange", w.check);
    captionWatch = w;
  }

  function onNavigate() {
    ensureButton();
    const videoId = currentVideoId();
    if (!videoId) { session?.destroy(); session = null; return; }
    if (session && session.videoId === videoId && !session.destroyed) return;
    restartSession();
  }

  document.addEventListener("yt-navigate-finish", onNavigate);
  document.addEventListener("yt-page-data-updated", () => ensureButton());
  // The player bar may appear after the script; poll briefly for it.
  const btnPoll = setInterval(() => { if (ensureButton()) clearInterval(btnPoll); }, 500);
  setTimeout(() => clearInterval(btnPoll), 30000);

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === "restart") { restartSession(); sendResponse({ ok: true }); return false; }
    if (msg?.type === "get_log") { sendResponse({ text: logText() }); return false; }
    if (msg?.type === "page_info") {
      sendResponse({
        videoId: currentVideoId(),
        status: session ? session.status : (settings.enabled ? "idle" : "off"),
        sentences: session?.sentences.length || 0,
        cursor: session?.cursor || 0,
        mode: session?.mode || null,
        lastError: session?.lastError || "",
        notice,
        translated: session?.translatedCount || 0,
        holding: !!session?.hold,
      });
    }
    return false;
  });

  log(`content script loaded (PolarnikTTS ${chrome.runtime.getManifest().version})`);
  onNavigate();
})();

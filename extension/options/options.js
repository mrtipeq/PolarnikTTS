import { ServerClient, isLocalUrl, originPattern } from "../lib/api.js";
import { loadSettings, saveSettings } from "../lib/settings.js";
import { createManager } from "./manage.js";
import { speakable, parseRules } from "../lib/pronounce.js";
import { showStartDialog } from "../lib/startdialog.js";
import { rankTranslators, cooledDown, coolDown, clearCoolDown, translatorFailure, translatorName } from "../lib/translators.js";
import { initI18n, localizeDom, resolveTargetLang, systemLang, UI_LANGS, TARGET_LANGS } from "../lib/i18n.js";

const $ = (id) => document.getElementById(id);
let settings;
let t = (k) => k;
const targetLang = () => resolveTargetLang(settings);
let enginesCache = [];
let manager = null;
let lastClient = null;

function setStatus(el, text, cls = "") {
  el.textContent = text;
  el.className = `status ${cls}`;
}

function bindRange(inputId, outputId, format = (v) => v) {
  const input = $(inputId), out = $(outputId);
  const update = () => (out.textContent = format(input.value));
  input.addEventListener("input", update);
  update();
}

// chrome.permissions.request() needs a user gesture, so the automatic connect on page
// load only checks; the "Connect" button (interactive) can actually ask.
async function ensureHostPermission(url, interactive) {
  if (isLocalUrl(url)) return true;
  const pattern = originPattern(url);
  if (!pattern) return false;
  if (await chrome.permissions.contains({ origins: [pattern] })) return true;
  if (!interactive) throw new Error(t("opt.errClickConnect"));
  return chrome.permissions.request({ origins: [pattern] });
}

let warmupGen = 0;

function fillEngines(engines) {
  enginesCache = engines;
  const sel = $("engine");
  sel.innerHTML = `<option value="">${t("opt.engineServerDefault")}</option>`;
  const lang = targetLang();
  for (const e of engines) {
    const opt = document.createElement("option");
    opt.value = e.id;
    const cannot = e.langs?.length && !e.langs.includes(lang);
    opt.textContent = e.loading ? `${e.name} [${e.id}] – ${t("common.engineLoading")}`
      : !e.ready ? `${e.name} [${e.id}] – ${t("opt.unavailable")}: ${e.reason}`
      : cannot ? `${e.name} [${e.id}] – ${t("panel.engineNoLang", { name: TARGET_LANGS[lang] || lang })}` : `${e.name} [${e.id}]`;
    opt.disabled = !e.ready || cannot;
    sel.appendChild(opt);
  }
  sel.value = engines.some((e) => e.id === settings.engine && (e.ready || e.loading)) ? settings.engine : "";
  fillVoices();
}

function fillVoices() {
  const engine = enginesCache.find((e) => e.id === $("engine").value);
  const sel = $("voice");
  sel.innerHTML = `<option value="">${t("opt.voiceEngineDefault")}</option>`;
  const lang = targetLang();
  for (const v of (engine?.voices || []).filter((v) => !v.lang || v.lang === lang)) {
    const opt = document.createElement("option");
    opt.value = v.id;
    opt.textContent = v.name === v.id ? v.id : `${v.name} (${v.id})`;
    sel.appendChild(opt);
  }
  sel.value = (engine?.voices || []).some((v) => v.id === settings.voice) ? settings.voice : "";
}

function fillTranslators(data) {
  const sel = $("translator");
  sel.innerHTML = "";
  for (const tr of data.items) {
    const opt = document.createElement("option");
    opt.value = tr.id;
    opt.textContent = tr.id === "youtube"
      ? t("opt.youtubeAuto")
      : `${t.has(`opt.tr_${tr.id}`) ? t(`opt.tr_${tr.id}`) : tr.name} [${tr.id}]${tr.ready ? "" : ` – ${t("opt.unavailable")}: ${tr.reason}`}${tr.restores_punctuation ? ` – ${t("panel.restoresPunctuation")}` : ""}`;
    opt.disabled = !tr.ready;
    sel.appendChild(opt);
  }
  sel.value = data.items.some((x) => x.id === settings.translator && x.ready) ? settings.translator : "youtube";
}

async function connect(interactive = false) {
  const url = $("serverUrl").value.trim() || "http://127.0.0.1:8765";
  const token = $("serverToken").value;
  setStatus($("serverStatus"), t("opt.connecting"));
  $("btnConnect").disabled = true;
  try {
    if (!(await ensureHostPermission(url, interactive))) throw new Error(t("opt.errNoPermission"));
    const client = new ServerClient(url, token);
    const health = await client.health();
    const [engines, translators] = await Promise.all([client.engines(), client.translators()]);
    fillEngines(engines);
    fillTranslators(translators);
    const cuda = health.cuda?.available ? `CUDA: ${health.cuda.device} (${health.cuda.vram_gb} GB)` : `CUDA: ${t("opt.noCuda")}`;
    const info = $("serverInfo");
    info.classList.remove("hidden");
    const engineLines = (list) => list.map((e) => e.loading ? `<span class="muted">⏳ ${e.id}: ${t("common.engineLoading")}</span>`
      : e.ready ? `✔ ${e.id}` : `<span class="bad">✘ ${e.id}: ${e.reason}</span>`).join("<br>");
    info.innerHTML = `PolarnikTTS ${health.version}, ${cuda}<br>` + engineLines(engines);
    if (engines.some((e) => e.loading)) {
      // heavy engines (Chatterbox/XTTS: torch import) finish loading after the server is up
      const gen = ++warmupGen;
      client.engines(90).then((full) => {
        if (gen !== warmupGen) return;
        fillEngines(full);
        info.innerHTML = `PolarnikTTS ${health.version}, ${cuda}<br>` + engineLines(full);
        manager?.refresh();
      }).catch(() => {});
    }
    setStatus($("serverStatus"), t("opt.connected"), "ok");
    $("btnStart").classList.add("hidden");
    $("btnStop").classList.toggle("hidden", !isLocalUrl(url));
    lastClient = client;
    if (!manager) manager = createManager({ root: $("manageRoot"), getClient: () => lastClient, onChanged: () => reloadLists(), t, targetLang });
    manager.refresh();
    $("aboutStats").textContent = `${t("about.server")} ${health.version} · ${t("about.enginesReady")}: ${health.engines_ready.join(", ") || "–"} · ${cuda}`;
  } catch (e) {
    const down = /Failed to fetch/i.test(e.message);
    setStatus($("serverStatus"), down ? t("opt.errServerDown") : t("common.error", { error: e.message }), "err");
    $("btnStop").classList.add("hidden");
    if (down && isLocalUrl(url)) {
      $("btnStart").classList.remove("hidden");
      checkLauncher();     // first run after installing from the store: show how to install the server
    }
    $("manageRoot").innerHTML = `<p class="muted">${t("opt.startToManage")}</p>`;
  } finally {
    $("btnConnect").disabled = false;
  }
}

// Re-read engines/translators after a management change (keeps the selects in sync).
async function reloadLists() {
  if (!lastClient) return;
  try {
    const [engines, translators] = await Promise.all([lastClient.engines(), lastClient.translators()]);
    fillEngines(engines);
    fillTranslators(translators);
  } catch { /* server restarting */ }
}

// ---- settings transfer (extension settings + server config + voice samples) ----
async function exportSettings() {
  setStatus($("transferStatus"), t("opt.preparing"));
  try {
    const bundle = { format: "polarnik-settings", version: 1, exported_at: new Date().toISOString(),
                     extension: await loadSettings(), server: null };
    if (lastClient) {
      try { bundle.server = await lastClient.manageExport(); }
      catch (e) { setStatus($("transferStatus"), t("opt.serverSkipped", { error: e.message }), "err"); }
    }
    const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `PolarnikTTS-settings-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    setStatus($("transferStatus"), bundle.server ? t("opt.exportedFull") : t("opt.exportedExtOnly"), "ok");
  } catch (e) {
    setStatus($("transferStatus"), t("common.error", { error: e.message }), "err");
  }
}

async function importSettings(file) {
  setStatus($("transferStatus"), t("opt.importing"));
  try {
    const bundle = JSON.parse(await file.text());
    if (bundle.format !== "polarnik-settings") throw new Error(t("opt.errNotSettingsFile"));
    const ext = { ...bundle.extension };
    // keep this machine's server address unless the file points at a LAN server
    if (!ext.serverUrl || isLocalUrl(ext.serverUrl)) ext.serverUrl = settings.serverUrl;
    settings = await saveSettings(ext);
    let serverMsg = "";
    if (bundle.server && lastClient) {
      const r = await lastClient.manageImport(bundle.server);
      serverMsg = t("opt.importedServer", { n: r.samples_imported });
    } else if (bundle.server) {
      serverMsg = t("opt.importedServerSkipped");
    }
    setStatus($("transferStatus"), t("opt.importedExt") + serverMsg, "ok");
    setTimeout(() => location.reload(), 1200);
  } catch (e) {
    setStatus($("transferStatus"), t("common.error", { error: e.message }), "err");
  }
}

async function stopServer() {
  $("btnStop").disabled = true;
  setStatus($("serverStatus"), t("opt.stopping"));
  try {
    try { await lastClient.manageShutdown(); }
    catch { await chrome.runtime.sendMessage({ type: "server_stop" }); }
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 300));
      try { await lastClient.health(); } catch { break; }
    }
    setStatus($("serverStatus"), t("opt.stopped"), "");
    $("btnStop").classList.add("hidden");
    $("btnStart").classList.remove("hidden");
    $("serverInfo").classList.add("hidden");
    $("manageRoot").innerHTML = `<p class="muted">${t("opt.startToManage")}</p>`;
  } finally {
    $("btnStop").disabled = false;
  }
}

// Ask the native messaging host (install_host.cmd / install.sh) to start the local server - with a
// progress dialog that shows what the launcher is waiting for - then reconnect.
async function startServer() {
  $("btnStart").disabled = true;
  setStatus($("serverStatus"), t("common.startingServer"));
  try {
    const client = new ServerClient($("serverUrl").value.trim() || "http://127.0.0.1:8765", $("serverToken").value);
    const { ok, resp } = await showStartDialog({ t, client });
    if (ok) {
      await connect(false);
    } else if (resp?.hostMissing) {
      setStatus($("serverStatus"), t(resp?.os && resp.os !== "win" ? "common.hostMissingUnix" : "common.hostMissing"), "err");
      showInstallHelp(resp.os);
    } else {
      setStatus($("serverStatus"), t("common.failed", { error: resp?.error || "?" }), "err");
    }
  } finally {
    $("btnStart").disabled = false;
  }
}

// No launcher yet (fresh install from the Chrome Web Store): one step that installs the engine
// server, a private Python if needed and the launcher - a line to paste into Win+R / a terminal.
const INSTALL_CMDS = {
  win: 'powershell -ExecutionPolicy Bypass -c "irm https://raw.githubusercontent.com/mrtipeq/PolarnikTTS/main/install-windows.ps1 | iex"',
  unix: "curl -fsSL https://raw.githubusercontent.com/mrtipeq/PolarnikTTS/main/install-linux.sh | bash",
};
function showInstallHelp(os) {
  const kind = os === "win" ? "win" : os === "mac" ? "mac" : "linux";
  const cmd = kind === "win" ? INSTALL_CMDS.win : INSTALL_CMDS.unix;
  $("installHelp")?.remove();
  const box = document.createElement("div");
  box.id = "installHelp";
  box.className = "note";
  box.style.cssText = "margin-top:10px;padding:12px 14px;border:1px solid var(--line);border-radius:8px";
  box.innerHTML = `<p style="margin:0 0 6px"><b></b></p><p class="muted" style="margin:0 0 8px"></p>
    <div style="display:flex;gap:8px;align-items:center"><code style="flex:1;overflow-wrap:anywhere;padding:6px 8px;border:1px solid var(--line);border-radius:6px"></code><button type="button" class="primary"></button></div>
    <p class="muted" style="margin:8px 0 0"></p>`;
  box.querySelector("b").textContent = t("opt.installTitle");
  box.querySelectorAll("p.muted")[0].textContent = t(`opt.installHelp_${kind}`);
  box.querySelector("code").textContent = cmd;
  box.querySelectorAll("p.muted")[1].textContent = t("opt.installAfter");
  const b = box.querySelector("button");
  b.textContent = t("opt.diagCopy");
  b.addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(cmd); b.textContent = "✓ " + t("start.copied"); } catch { /* the user can select the text */ }
  });
  $("serverStatus").closest(".row").insertAdjacentElement("afterend", box);
  if (location.hash === "#install") box.scrollIntoView({ block: "center" });
}

// Is the launcher (native messaging host) registered at all? Shows the install box when not.
async function checkLauncher() {
  try {
    const resp = await chrome.runtime.sendMessage({ type: "server_status" });
    if (resp?.hostMissing) {
      setStatus($("serverStatus"), t("opt.notInstalled"), "err");
      showInstallHelp(resp.os);
      return false;
    }
  } catch { /* service worker not reachable - nothing to say */ }
  return true;
}
window.addEventListener("hashchange", () => { if (location.hash === "#install") checkLauncher(); });

let currentAudio = null;
async function testVoice() {
  const url = $("serverUrl").value.trim() || "http://127.0.0.1:8765";
  const client = new ServerClient(url, $("serverToken").value);
  setStatus($("testStatus"), t("common.synthesizing"));
  $("btnTest").disabled = true;
  try {
    const t0 = performance.now();
    const res = await client.tts({
      text: speakable($("testText").value.trim(), { lang: targetLang(), builtin: $("pronBuiltin").checked, rulesText: $("pronRules").value }),
      engine: $("engine").value,
      voice: $("voice").value,
      speed: parseFloat($("speed").value),
      lang: targetLang(),
    });
    const ms = Math.round(performance.now() - t0);
    if (currentAudio) { currentAudio.pause(); URL.revokeObjectURL(currentAudio.src); }
    currentAudio = new Audio(URL.createObjectURL(res.blob));
    await currentAudio.play();
    setStatus($("testStatus"), `${res.engine}/${res.voice}: ${ms} ms (${res.cache === "hit" ? t("common.fromCache") : t("common.synthesis")}), audio ${res.duration ? res.duration.toFixed(1) + " s" : "?"}`, "ok");
  } catch (e) {
    setStatus($("testStatus"), t("common.error", { error: e.message }), "err");
  } finally {
    $("btnTest").disabled = false;
  }
}

async function testTranslator() {
  const client = lastClient || new ServerClient($("serverUrl").value.trim() || "http://127.0.0.1:8765", $("serverToken").value);
  const chosen = $("translator").value;
  const out = $("translateTestResult");
  out.classList.add("hidden");
  const text = $("translateTestText").value.trim();
  if (!text) { setStatus($("translateTestStatus"), t("opt.enterSentence"), "err"); return; }
  setStatus($("translateTestStatus"), t("opt.translating"));
  $("btnTranslateTest").disabled = true;
  // YouTube's own translation runs in the player and cannot be tested here - test the chain
  // the voice-over falls back to (same order and skip rules as content.js). An explicitly
  // chosen translator is tested on its own, and a success clears its "skip for a while".
  let chain = [chosen];
  if (chosen === "youtube") {
    try {
      const { items = [] } = await client.translators();
      chain = rankTranslators(items, await cooledDown());
      if (!chain.length) chain = rankTranslators(items);       // everything paused: try anyway
    } catch { chain = ["google"]; }
  }
  const failed = [];
  try {
    for (const tid of chain) {
      try {
        const t0 = performance.now();
        const res = await client.translate({ sentences: [text], sourceLang: "auto", translator: tid, targetLang: targetLang() });
        const ms = Math.round(performance.now() - t0);
        await clearCoolDown(tid);
        out.textContent = res.translations[0] || t("opt.emptyReply");
        out.classList.remove("hidden");
        const head = chosen === "youtube" ? `${t("opt.youtubeFallbackTest", { translator: translatorName(tid) })} ` : "";
        const skipped = failed.length ? ` (${failed.join("; ")})` : "";
        setStatus($("translateTestStatus"), `${head}${translatorName(tid)}: ${ms} ms${ms > 8000 ? ` – ${t("opt.slowTranslator")}` : ""}${skipped}`,
          ms > 8000 || failed.length ? "" : "ok");
        return;
      } catch (e) {
        const f = translatorFailure(e.message, t);
        await coolDown(tid, f.ms);
        failed.push(`${translatorName(tid)}: ${f.why}`);
      }
    }
    setStatus($("translateTestStatus"), chosen === "youtube"
      ? t("err.noTranslatorLeft", { why: failed.join("; ") || "-" })
      : t("common.error", { error: failed[0] || "?" }), "err");
  } finally {
    $("btnTranslateTest").disabled = false;
  }
}

// ---- pronunciation exceptions: live preview of what the engine will get ----
function updatePronPreview() {
  const { errors } = parseRules($("pronRules").value);
  const errText = errors.map((e) => t("opt.pronRuleError", { line: e.line, error: e.error })).join(" · ");
  setStatus($("pronStatus"), errText, errText ? "err" : "");
  const src = $("pronTest").value;
  $("pronResult").textContent = src ? speakable(src, { lang: targetLang(), builtin: $("pronBuiltin").checked, rulesText: $("pronRules").value }) : "";
}

async function pronListen() {
  $("testText").value = $("pronTest").value;
  await testVoice();
}

async function save() {
  const uiChanged = $("uiLang").value !== settings.uiLang;
  settings = await saveSettings({
    uiLang: $("uiLang").value,
    targetLang: $("targetLang").value,
    serverUrl: $("serverUrl").value.trim() || "http://127.0.0.1:8765",
    serverToken: $("serverToken").value,
    engine: $("engine").value,
    voice: $("voice").value,
    speed: parseFloat($("speed").value),
    translator: $("translator").value,
    voiceVolume: parseFloat($("voiceVolume").value),
    duckingDb: parseInt($("duckingDb").value, 10),
    maxRate: parseFloat($("maxRate").value),
    lagMode: $("lagMode").value,
    offsetMs: parseInt($("offsetMs").value, 10),
    lookaheadS: parseInt($("lookaheadS").value, 10),
    pronBuiltin: $("pronBuiltin").checked,
    pronRules: $("pronRules").value,
  });
  setStatus($("saveStatus"), t("common.saved"), "ok");
  setTimeout(() => setStatus($("saveStatus"), ""), 2000);
  if (uiChanged) setTimeout(() => location.reload(), 300);
}

function fillLanguagePickers() {
  const sys = systemLang();
  const ui = $("uiLang");
  ui.innerHTML = "";
  ui.appendChild(new Option(t("opt.langAuto", { name: UI_LANGS[sys] || "English" }), "auto"));
  for (const [code, name] of Object.entries(UI_LANGS)) ui.appendChild(new Option(name, code));
  ui.value = UI_LANGS[settings.uiLang] ? settings.uiLang : "auto";
  const tl = $("targetLang");
  tl.innerHTML = "";
  tl.appendChild(new Option(t("opt.langAuto", { name: TARGET_LANGS[sys] || "English" }), "auto"));
  for (const [code, name] of Object.entries(TARGET_LANGS)) tl.appendChild(new Option(name, code));
  tl.value = TARGET_LANGS[settings.targetLang] ? settings.targetLang : "auto";
  tl.addEventListener("change", () => {
    // voices and engines depend on the voice-over language: re-filter the pickers right away
    settings = { ...settings, targetLang: tl.value, voice: "" };
    if (enginesCache.length) fillEngines(enginesCache);
    manager?.refresh?.();
  });
}

// ---- diagnostics: extension log of recent YouTube tabs + server log tail ----
async function loadDiagnostics() {
  setStatus($("diagStatus"), t("opt.connecting"));
  const { diagLogs = {} } = await chrome.storage.local.get("diagLogs");
  const entries = Object.entries(diagLogs).sort((a, b) => b[1].updated - a[1].updated);
  const pick = $("diagPick");
  const keep = pick.value;
  pick.innerHTML = "";
  for (const [id, e] of entries) {
    const when = new Date(e.updated).toLocaleTimeString();
    pick.appendChild(new Option(`${when} – ${(e.title || e.url).replace(/ - YouTube$/, "").slice(0, 70)}`, id));
  }
  if (!entries.length) pick.appendChild(new Option(t("opt.diagNone"), ""));
  if (keep && diagLogs[keep]) pick.value = keep;
  const ext = diagLogs[pick.value]?.text || t("opt.diagNone");
  let srv = "";
  try {
    const client = new ServerClient($("serverUrl").value.trim() || settings.serverUrl, $("serverToken").value);
    const r = await client.manageLog(200);
    srv = Object.entries(r.files).map(([name, f]) => `==== ${name}: ${f.path}\n${f.lines.join("\n") || "(empty)"}`).join("\n\n");
    srv = `PolarnikTTS server ${r.version}\n${srv}`;
  } catch (e) {
    srv = `server log unavailable: ${e.message}`;
  }
  $("diagText").value = `${ext}\n\n==================== SERVER ====================\n${srv}\n`;
  setStatus($("diagStatus"), "");
}

async function copyText(text, textarea) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* fall back below */ }
  try {
    textarea.focus(); textarea.select();
    return document.execCommand("copy");
  } catch { return false; }
}

function saveText(text, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

async function init() {
  settings = await loadSettings();
  t = await initI18n(settings);
  localizeDom(t);
  document.title = `PolarnikTTS – ${t("opt.titleSuffix")}`;
  $("testText").value = t("opt.testSentence");
  fillLanguagePickers();
  $("serverUrl").value = settings.serverUrl;
  $("serverToken").value = settings.serverToken;
  $("speed").value = settings.speed;
  $("voiceVolume").value = settings.voiceVolume;
  $("duckingDb").value = settings.duckingDb;
  $("maxRate").value = settings.maxRate;
  $("lagMode").value = settings.lagMode;
  $("offsetMs").value = settings.offsetMs;
  $("lookaheadS").value = settings.lookaheadS;
  bindRange("speed", "speedOut", (v) => Number(v).toFixed(2));
  bindRange("voiceVolume", "voiceVolumeOut", (v) => Math.round(v * 100));
  bindRange("duckingDb", "duckingOut");
  bindRange("maxRate", "maxRateOut", (v) => Number(v).toFixed(2));
  bindRange("offsetMs", "offsetOut");
  bindRange("lookaheadS", "lookaheadOut");
  $("engine").addEventListener("change", fillVoices);
  $("btnConnect").addEventListener("click", () => connect(true));
  $("btnStart").addEventListener("click", startServer);
  $("btnStop").addEventListener("click", stopServer);
  $("btnExport").addEventListener("click", exportSettings);
  $("btnImport").addEventListener("click", () => $("importFile").click());
  $("importFile").addEventListener("change", () => { const f = $("importFile").files?.[0]; if (f) importSettings(f); $("importFile").value = ""; });
  $("aboutVersion").textContent = `${t("about.version")} ${chrome.runtime.getManifest().version}`;
  $("btnTest").addEventListener("click", testVoice);
  $("btnTranslateTest").addEventListener("click", testTranslator);
  $("btnSave").addEventListener("click", save);
  // Autosave: every setting is stored a moment after it changes (the "Save" button at the bottom
  // was easy to miss). Text fields save after a short pause in typing.
  let autosaveTimer = null;
  const autosave = (delay) => {
    clearTimeout(autosaveTimer);
    autosaveTimer = setTimeout(async () => {
      await save();
      setStatus($("saveStatus"), t("opt.autosaved"), "ok");
    }, delay);
  };
  for (const id of ["uiLang", "targetLang", "engine", "voice", "translator", "lagMode", "pronBuiltin",
                    "speed", "voiceVolume", "duckingDb", "maxRate", "offsetMs", "lookaheadS"]) {
    $(id).addEventListener("change", () => autosave(150));
  }
  for (const id of ["serverUrl", "serverToken", "pronRules"]) $(id).addEventListener("input", () => autosave(900));
  $("pronBuiltin").checked = settings.pronBuiltin !== false;
  $("pronRules").value = settings.pronRules || "";
  $("pronTest").value = t("opt.pronTestDefault");
  for (const id of ["pronBuiltin", "pronRules", "pronTest"]) $(id).addEventListener("input", updatePronPreview);
  $("btnPronListen").addEventListener("click", pronListen);
  updatePronPreview();
  $("btnDiagRefresh").addEventListener("click", loadDiagnostics);
  $("diagPick").addEventListener("change", loadDiagnostics);
  $("btnDiagCopy").addEventListener("click", async () => {
    const ok = await copyText($("diagText").value, $("diagText"));
    setStatus($("diagStatus"), ok ? t("popup.logCopied") : t("opt.diagCopyFailed"), ok ? "ok" : "err");
  });
  $("btnDiagSave").addEventListener("click", () => saveText($("diagText").value, `PolarnikTTS-log-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.txt`));
  loadDiagnostics();
  // Preselect stored values even before connecting.
  if (settings.engine) $("engine").insertAdjacentHTML("beforeend", `<option value="${settings.engine}" selected>${settings.engine}</option>`);
  if (settings.voice) $("voice").insertAdjacentHTML("beforeend", `<option value="${settings.voice}" selected>${settings.voice}</option>`);
  if (settings.translator !== "youtube") $("translator").insertAdjacentHTML("beforeend", `<option value="${settings.translator}" selected>${settings.translator}</option>`);
  connect(false);
}

init();

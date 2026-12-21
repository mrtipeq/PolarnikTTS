// "Start server" progress dialog: a modal shown while the native launcher starts the engine
// server and the server loads its voice engines. Works in the options page, the popup and on
// YouTube (shadow DOM, so neither page styles leak in nor ours leak out).
//
//   const r = await showStartDialog({ t, client });   // r = { ok, resp }
//
// The start itself runs in the service worker (port "server_start"); hiding the dialog does
// not stop it.

import { ServerClient } from "./api.js";

const HOST_ID = "polarnik-start-dialog";
const ENGINE_WAIT_S = 45;
const CONNECT_WAIT_S = 30;          // how long to wait for the extension's service worker (Chrome just started)           // after that the dialog closes; slow engines keep loading in the background

const CSS = `
:host { all: initial; }
.backdrop { position: fixed; inset: 0; z-index: 2147483647; display: flex; align-items: center; justify-content: center;
  background: rgba(10, 12, 16, .55); backdrop-filter: blur(2px); font: 13px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  animation: fade .15s ease-out; }
@keyframes fade { from { opacity: 0 } to { opacity: 1 } }
.box { width: min(440px, calc(100vw - 20px)); max-height: calc(100vh - 20px); overflow: auto; box-sizing: border-box;
  background: #fff; color: #1d2330; border-radius: 12px; box-shadow: 0 18px 50px rgba(0,0,0,.35); padding: 18px 20px 16px; }
@media (prefers-color-scheme: dark) { .box { background: #23272f; color: #e8eaef; } .log, .err { background: #1a1d23 !important; }
  .bar { background: #3a3f4a !important; } .step.todo { color: #7d8492 !important; } button.sec { background: #343944 !important; color: #e8eaef !important; } }
.head { display: flex; align-items: center; gap: 10px; margin-bottom: 4px; }
.logo { width: 30px; height: 30px; border-radius: 8px; background: #2f6fed; color: #fff; display: flex; align-items: center; justify-content: center;
  font-weight: 700; font-size: 17px; flex: none; }
.title { font-size: 15px; font-weight: 600; flex: 1; }
.timer { font-variant-numeric: tabular-nums; color: #7d8492; font-size: 12px; }
.bar { position: relative; height: 4px; border-radius: 2px; background: #e4e7ee; overflow: hidden; margin: 10px 0 12px; }
.bar i { position: absolute; top: 0; bottom: 0; left: 0; width: 0; background: #2f6fed; border-radius: 2px; transition: width .4s ease; }
.bar.busy i::after { content: ""; position: absolute; inset: 0; background: linear-gradient(90deg, transparent, rgba(255,255,255,.55), transparent);
  animation: shine 1.1s linear infinite; }
.bar.ok i { background: #1f9d55; } .bar.err i { background: #d93c3c; }
@keyframes shine { from { transform: translateX(-100%) } to { transform: translateX(100%) } }
ul { list-style: none; margin: 0; padding: 0; }
.step { display: flex; gap: 9px; align-items: flex-start; padding: 3px 0; }
.step .ic { width: 16px; height: 16px; flex: none; margin-top: 1px; display: flex; align-items: center; justify-content: center; }
.step.todo { color: #9aa1ad; }
.step.run .ic::before { content: ""; width: 12px; height: 12px; border: 2px solid #2f6fed; border-right-color: transparent; border-radius: 50%;
  animation: spin .8s linear infinite; box-sizing: border-box; }
.step.todo .ic::before { content: ""; width: 7px; height: 7px; border-radius: 50%; background: currentColor; opacity: .5; }
.step.done .ic::before { content: "✓"; color: #1f9d55; font-weight: 700; }
.step.fail .ic::before { content: "✕"; color: #d93c3c; font-weight: 700; }
.step .sub { display: block; color: #7d8492; font-size: 12px; }
@keyframes spin { to { transform: rotate(360deg) } }
.log { margin-top: 10px; padding: 6px 8px; border-radius: 6px; background: #f3f5f9; font: 11px/1.4 ui-monospace, Consolas, monospace;
  color: #6b7280; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.err { margin-top: 10px; padding: 8px 10px; border-radius: 6px; background: #fdf0f0; border-left: 3px solid #d93c3c;
  white-space: pre-wrap; overflow-wrap: anywhere; font-size: 12px; max-height: 160px; overflow: auto; }
.err code { font: 11px ui-monospace, Consolas, monospace; }
.btns { display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px; flex-wrap: wrap; }
button { font: inherit; border: 0; border-radius: 7px; padding: 6px 14px; cursor: pointer; background: #2f6fed; color: #fff; }
button.sec { background: #e9ecf2; color: #1d2330; }
button:hover { filter: brightness(1.07); }
[hidden] { display: none !important; }
`;

// launcher stages -> step index (0 launcher, 1 port check, 2 server process, 3 /health, 4 engines)
const STEP_OF = { launcher: 0, check: 1, other_start: 2, busy_wait: 2, kill: 2, spawn: 2, wait: 3, ready: 3 };

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/**
 * @param {{ t: Function, client?: ServerClient, serverUrl?: string, serverToken?: string, container?: Element }} opts
 * @returns {Promise<{ok: boolean, resp?: object}>} resolves when the start has ended (also when the
 *   user hid the dialog meanwhile) or when the user closed the finished dialog
 */
export function showStartDialog({ t, client, serverUrl, serverToken, container } = {}) {
  const api = client || new ServerClient(serverUrl, serverToken);
  document.getElementById(HOST_ID)?.remove();
  const host = document.createElement("div");
  host.id = HOST_ID;
  const root = host.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = CSS;
  root.appendChild(style);

  const backdrop = el("div", "backdrop");
  const box = el("div", "box");
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-modal", "true");
  const head = el("div", "head");
  head.append(el("div", "logo", "P"));
  const title = el("div", "title", t("start.title"));
  const timer = el("div", "timer", "0 s");
  head.append(title, timer);
  const bar = el("div", "bar busy");
  const fill = el("i");
  bar.append(fill);
  const list = el("ul");
  const labels = [t("start.stepLauncher"), t("start.stepCheck"), t("start.stepSpawn"), t("start.stepHealth"), t("start.stepEngines")];
  const steps = labels.map((label) => {
    const li = el("li", "step todo");
    const ic = el("span", "ic");
    const body = el("span");
    const main = el("span", "", label);
    const sub = el("span", "sub");
    sub.hidden = true;
    body.append(main, sub);
    li.append(ic, body);
    list.append(li);
    return { li, main, sub, label };
  });
  const logLine = el("div", "log");
  logLine.hidden = true;
  const errBox = el("div", "err");
  errBox.hidden = true;
  const btns = el("div", "btns");
  const btnRetry = el("button", "", t("start.retry"));
  const btnCopy = el("button", "sec", t("start.copy"));
  const btnClose = el("button", "sec", t("start.hide"));
  const btnInstall = el("button", "", t("start.howToInstall"));
  btnInstall.hidden = true;
  btnRetry.hidden = true;
  btnCopy.hidden = true;
  btns.append(btnCopy, btnInstall, btnRetry, btnClose);
  box.append(head, bar, list, logLine, errBox, btns);
  backdrop.append(box);
  root.append(backdrop);
  // in fullscreen YouTube only the fullscreen element is visible
  (container || document.fullscreenElement || document.body || document.documentElement).appendChild(host);

  const t0 = Date.now();
  let phase = "run";              // run | ok | err
  let current = 0;
  let finalResp = null;
  let port = null;
  let resolveFn;
  const result = new Promise((r) => { resolveFn = r; });
  const history = [];             // for "copy details"

  const tick = setInterval(() => { timer.textContent = `${Math.round((Date.now() - t0) / 1000)} s`; }, 250);

  function setStep(i, state, sub, label) {
    const s = steps[i];
    s.li.className = `step ${state}`;
    if (label !== undefined) s.main.textContent = label || s.label;
    if (sub !== undefined) { s.sub.textContent = sub || ""; s.sub.hidden = !sub; }
  }
  function advance(i, sub, label) {
    for (let k = 0; k < i; k++) if (steps[k].li.classList.contains("run") || steps[k].li.classList.contains("todo")) setStep(k, "done", "");
    current = Math.max(current, i);
    setStep(i, "run", sub, label);
    fill.style.width = `${Math.min(92, 8 + i * 21)}%`;
  }

  let closed = false;              // finished and cleaned up
  let hidden = false;              // "Hide" while starting: the dialog goes away, the start goes on
  function cleanup() {
    clearInterval(tick);
    try { port?.disconnect(); } catch { /* gone */ }
    host.remove();
    document.removeEventListener("keydown", onKey, true);
  }
  // final close: resolves the promise with the outcome
  function close(resolve = true) {
    if (closed) return;
    closed = true;
    cleanup();
    if (resolve) resolveFn({ ok: phase === "ok", resp: finalResp });
  }
  // the user dismisses the dialog: while the start is still running it continues invisibly and
  // the promise resolves once it ends (so the caller can still react to the server coming up)
  function dismiss() {
    if (phase !== "run") return close();
    hidden = true;
    host.remove();
    document.removeEventListener("keydown", onKey, true);
  }
  function onKey(ev) { if (ev.key === "Escape") { ev.stopPropagation(); dismiss(); } }
  document.addEventListener("keydown", onKey, true);
  btnClose.addEventListener("click", dismiss);
  // keep clicks inside the dialog from reaching page handlers (e.g. the YouTube panel's outside-click close)
  backdrop.addEventListener("click", (ev) => ev.stopPropagation());

  btnCopy.addEventListener("click", async () => {
    const text = [`PolarnikTTS ${chrome.runtime.getManifest().version} - server start`, ...history.map((h) => JSON.stringify(h))].join("\n");
    try { await navigator.clipboard.writeText(text); btnCopy.textContent = t("start.copied"); } catch { btnCopy.textContent = "✕"; }
  });
  btnInstall.addEventListener("click", () => {
    if (/\/options\/options\.html$/.test(location.pathname)) location.hash = "install";
    else chrome.runtime.sendMessage({ type: "open_options", hash: "install" }).catch(() => {});
    close();
  });
  btnRetry.addEventListener("click", () => { close(false); showStartDialog({ t, client: api, container }).then(resolveFn); });

  function fail(resp) {
    if (resp && !resp.event) history.push({ s: +((Date.now() - t0) / 1000).toFixed(1), ...resp });
    phase = "err";
    clearInterval(tick);
    finalResp = resp;
    bar.className = "bar err";
    fill.style.width = "100%";
    setStep(current, "fail");
    title.textContent = t("start.failedTitle");
    let msg;
    if (resp?.hostMissing) msg = t(resp.os && resp.os !== "win" ? "common.hostMissingUnix" : "common.hostMissing");
    else msg = resp?.error || "?";
    errBox.textContent = msg;
    if (resp?.detail && resp.detail !== msg) { const c = el("code"); c.textContent = `\n${resp.detail}`; errBox.append(c); }
    if (resp?.log) { const c = el("code"); c.textContent = `\n${resp.log}`; errBox.append(c); }
    errBox.hidden = false;
    btnRetry.hidden = !!resp?.hostMissing;
    if (resp?.hostMissing) {
      // the server is not installed yet: the options page shows the one-step installer
      btnInstall.hidden = false;
    }
    btnCopy.hidden = false;
    btnClose.textContent = t("start.close");
    if (hidden) close();
  }

  async function waitEngines() {
    if (hidden) { phase = "ok"; return close(); }
    advance(4);
    const until = Date.now() + ENGINE_WAIT_S * 1000;
    let h = null;
    while (phase === "run" && !closed && !hidden && Date.now() < until) {
      try { h = await api.health(); } catch { h = null; }
      if (hidden && phase === "run") { phase = "ok"; return close(); }
      if (phase !== "run" || closed) return;
      if (h) {
        const loading = h.engines_loading || [];
        const ready = (h.engines_ready || []).filter((e) => e !== "test_tone");
        const def = h.default_engine;
        const defReady = def && (h.engines_ready || []).includes(def);
        setStep(4, "run", loading.length ? t("start.loading", { engines: loading.join(", ") }) : "");
        if (!loading.length || defReady) {
          const sub = loading.length ? t("start.background", { engines: loading.join(", ") })
            : t("start.engines", { n: ready.length, engines: ready.join(", ") });
          setStep(4, "done", sub);
          return success(h);
        }
      }
      await new Promise((r) => setTimeout(r, 700));
    }
    if (hidden && phase === "run") { phase = "ok"; return close(); }
    if (phase === "run" && !closed) { setStep(4, "done", t("start.background", { engines: (h?.engines_loading || []).join(", ") || "…" })); success(h); }
  }

  function success(h) {
    phase = "ok";
    bar.className = "bar ok";
    fill.style.width = "100%";
    clearInterval(tick);
    const version = h?.version || finalResp?.version;
    title.textContent = t("start.readyTitle") + (version ? ` (v${version})` : "");
    logLine.hidden = true;
    btnClose.textContent = t("start.ok");
    btnClose.className = "";
    if (hidden) return close();
    setTimeout(() => close(), 1600);
  }

  function onMessage(m) {
    history.push({ s: +((Date.now() - t0) / 1000).toFixed(1), ...m });
    if (phase !== "run") return;
    if (m.event === "done") {
      finalResp = m;
      if (m.ok && m.running) {
        steps.slice(0, 4).forEach((s, i) => { if (!s.li.classList.contains("done")) setStep(i, "done", i === 2 && m.already ? t("start.already") : undefined); });
        if (m.startup_s !== undefined && m.startup_s !== null) setStep(3, "done", t("start.answered", { s: m.startup_s }));
        logLine.hidden = true;
        waitEngines();
      } else {
        fail(m);
      }
      return;
    }
    const i = STEP_OF[m.stage] ?? current;
    if (i > 0 && current === 0) setStep(0, "done");
    switch (m.stage) {
      case "launcher": advance(0); break;
      case "check": advance(1); break;
      case "other_start": advance(2, t("start.otherStart", { s: Math.round(m.elapsed || 0) })); break;
      case "busy_wait": advance(2, t("start.busyWait", { s: Math.round(m.elapsed || 0) })); break;
      case "kill": advance(2, t("start.kill")); break;
      case "spawn": advance(2, m.pid ? `PID ${m.pid}` : ""); setStep(2, "done"); advance(3); break;
      case "wait":
        advance(3, t("start.waiting", { s: Math.round(m.elapsed || 0) }));
        if (m.log) { logLine.textContent = m.log; logLine.title = m.log; logLine.hidden = false; }
        break;
      case "ready": advance(3); break;
      default: break;
    }
  }

  // Connect to the service worker. Right after Chrome starts (or after the extension was
  // updated) the worker may not be up yet and connect() fails with "Receiving end does not
  // exist" - wake it with a ping and keep retrying instead of failing at once. A port that drops
  // mid-start is reopened: the worker replays the progress so far (or, if it was restarted,
  // joins the start the launcher is already running).
  const connectUntil = t0 + CONNECT_WAIT_S * 1000;
  const reconnectUntil = t0 + 150 * 1000;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let lastErr = "";
  let gotMessage = false;

  // -> "ok" (current worker), "legacy" (a worker that answers but does not know "ping": Chrome
  // still runs the previous version's service worker, e.g. an unpacked extension whose files
  // were replaced without "Reload" - it has no progress port, only the one-shot start) or
  // "down" (no worker within CONNECT_WAIT_S)
  async function wakeWorker() {
    while (!closed) {
      try {
        const r = await chrome.runtime.sendMessage({ type: "ping" });
        if (r?.pong) return "ok";
        history.push({ s: +((Date.now() - t0) / 1000).toFixed(1), worker: "answers without ping - older version" });
        return "legacy";
      } catch (e) {
        lastErr = String(e?.message || e);
      }
      if (Date.now() > connectUntil) return "down";
      setStep(0, "run", t("start.waitWorker", { s: Math.round((Date.now() - t0) / 1000) }));
      history.push({ s: +((Date.now() - t0) / 1000).toFixed(1), retry: lastErr });
      await sleep(1000);
    }
    return "down";
  }

  function friendly(err) {
    return /receiving end does not exist|could not establish connection|extension context invalidated/i.test(err || "")
      ? t("start.workerDown") : (err || t("start.lost"));
  }

  // Fallback when a port cannot be kept open although the worker answers: the one-shot
  // "server_start" message (no step details, but the same launcher and the same single start).
  async function oneShot() {
    advance(3, t("start.waiting", { s: Math.round((Date.now() - t0) / 1000) }));
    const timer = setInterval(() => { if (phase === "run" && current === 3) setStep(3, "run", t("start.waiting", { s: Math.round((Date.now() - t0) / 1000) })); }, 1000);
    let resp;
    try { resp = await chrome.runtime.sendMessage({ type: "server_start" }); } catch (e) { resp = { ok: false, error: friendly(String(e?.message || e)), detail: String(e?.message || e) }; }
    clearInterval(timer);
    if (!closed) onMessage({ ...(resp || { ok: false, error: "empty reply" }), event: "done" });
  }

  let portFailures = 0;
  async function connectLoop() {
    if (closed || phase !== "run") return;
    const worker = await wakeWorker();
    if (closed) return;
    if (worker === "down") return fail({ error: friendly(lastErr), detail: lastErr });
    if (worker === "legacy" || (portFailures >= 3 && !gotMessage)) return oneShot();
    try {
      port = chrome.runtime.connect({ name: "server_start" });
    } catch (e) {
      lastErr = String(e?.message || e);
      portFailures++;
      if (Date.now() < reconnectUntil) { await sleep(1000); return connectLoop(); }
      return fail({ error: friendly(lastErr), detail: lastErr });
    }
    port.onMessage.addListener((m) => { gotMessage = true; onMessage(m); });
    port.onDisconnect.addListener(() => {
      lastErr = chrome.runtime.lastError?.message || "";
      port = null;
      portFailures++;
      if (closed || phase !== "run" || finalResp) return;
      history.push({ s: +((Date.now() - t0) / 1000).toFixed(1), disconnected: lastErr });
      if (Date.now() < reconnectUntil) setTimeout(connectLoop, 800);
      else fail({ error: friendly(lastErr), detail: lastErr });
    });
  }

  advance(0);
  connectLoop();
  btnClose.focus();
  return result;
}

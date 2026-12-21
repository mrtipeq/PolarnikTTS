// Service worker: sniffs the caption track URL the YouTube player requests
// (/api/timedtext) per tab and hands it to the content script / popup on demand.

import { loadSettings } from "../lib/settings.js";

const NATIVE_HOST = "pl.polarnik.launcher";

/** tabId -> { url, headers, ts } */
const timedtextByTab = new Map();

chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    if (details.tabId < 0) return;
    const headers = {};
    for (const h of details.requestHeaders || []) {
      const name = h.name.toLowerCase();
      if (name.startsWith("x-")) headers[name] = h.value;
    }
    timedtextByTab.set(details.tabId, { url: details.url, headers, ts: Date.now() });
  },
  { urls: ["*://*.youtube.com/api/timedtext*"] },
  ["requestHeaders", "extraHeaders"],
);

chrome.tabs.onRemoved.addListener((tabId) => timedtextByTab.delete(tabId));

chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  await loadSettings(); // materialize defaults
  if (reason === "install") chrome.runtime.openOptionsPage();
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  switch (msg?.type) {
    case "get_timedtext": {
      const tabId = msg.tabId ?? sender.tab?.id;
      sendResponse(timedtextByTab.get(tabId) || null);
      return false;
    }
    case "fetch_timedtext": {
      // Fetch the caption track as json3 (optionally auto-translated by YouTube via tlang).
      const tabId = msg.tabId ?? sender.tab?.id;
      const entry = timedtextByTab.get(tabId);
      if (!entry) { sendResponse({ error: "no timedtext url for this tab" }); return false; }
      const url = new URL(entry.url);
      url.searchParams.set("fmt", "json3");
      if (msg.tlang && url.searchParams.get("lang") !== msg.tlang) url.searchParams.set("tlang", msg.tlang);
      fetch(url.toString(), { headers: entry.headers })
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
        .then((json) => sendResponse({ url: url.toString(), events: json.events || [] }))
        .catch((e) => sendResponse({ error: String(e) }));
      return true; // async
    }
    case "ping":
      // the start dialog wakes the worker with this before it opens its port
      sendResponse({ pong: true });
      return false;
    case "open_options":
      if (msg.hash) chrome.tabs.create({ url: chrome.runtime.getURL(`options/options.html#${msg.hash}`) });
      else chrome.runtime.openOptionsPage();
      return false;
    case "server_start": {
      // one-shot start (no progress UI): joins a start that is already running instead of
      // launching a second one
      const job = startJob || (startJob = beginStart());
      job.waiters.push(sendResponse);
      return true; // async
    }
    case "server_status":
    case "server_stop": {
      // Native messaging host (registered by install_host.cmd) starts/stops the engine server.
      const cmd = msg.type.replace("server_", "");
      chrome.runtime.sendNativeMessage(NATIVE_HOST, { cmd }, (resp) => {
        if (chrome.runtime.lastError) {
          const err = chrome.runtime.lastError.message || "";
          const missing = /not found|nie znaleziono/i.test(err);
          // the hint differs per OS (install_host.cmd vs. the Linux/macOS installer)
          chrome.runtime.getPlatformInfo().then((pi) => sendResponse({ ok: false, hostMissing: missing, os: pi.os, error: err }),
            () => sendResponse({ ok: false, hostMissing: missing, error: err }));
        } else {
          sendResponse(resp || { ok: false, error: "empty reply from host" });
        }
      });
      return true; // async
    }
    default:
      return false;
  }
});

// ---- server start with progress ------------------------------------------------------------
// The UI (options page, popup, YouTube panel) opens a port named "server_start"; the service worker
// talks to the launcher over connectNative (which also keeps this worker alive) and relays the
// launcher's progress messages. Only one start runs at a time: a second click or a second window
// joins the running start and first receives everything reported so far.

/** { ports: Set<Port>, waiters: Function[], history: object[] } while a start is running */
let startJob = null;

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "server_start") return;
  const job = startJob || (startJob = beginStart());
  job.ports.add(port);
  for (const m of job.history) port.postMessage(m);
  port.onDisconnect.addListener(() => job.ports.delete(port));
});

function beginStart() {
  const job = { ports: new Set(), waiters: [], history: [], t0: Date.now() };
  const emit = (m) => {
    job.history.push(m);
    for (const p of job.ports) { try { p.postMessage(m); } catch { /* UI closed */ } }
  };
  let finished = false;
  let native = null;
  const finish = (resp) => {
    if (finished) return;
    finished = true;
    const final = { ...resp, event: "done" };
    emit(final);
    for (const w of job.waiters) { try { w(final); } catch { /* sender gone */ } }
    if (startJob === job) startJob = null;
    try { native?.disconnect(); } catch { /* already closed */ }
  };
  const fail = (err) => {
    const missing = /not found|nie znaleziono/i.test(err || "");
    chrome.runtime.getPlatformInfo().then((pi) => finish({ ok: false, hostMissing: missing, os: pi.os, error: err }),
      () => finish({ ok: false, hostMissing: missing, error: err }));
  };
  emit({ event: "progress", stage: "launcher" });
  try {
    native = chrome.runtime.connectNative(NATIVE_HOST);
  } catch (e) {
    fail(String(e?.message || e));
    return job;
  }
  native.onMessage.addListener((m) => {
    // a launcher older than server 0.4.4 ignores "progress" and answers once, without "event"
    if (!m?.event || m.event === "done") finish(m || { ok: false, error: "empty reply from host" });
    else emit(m);
  });
  native.onDisconnect.addListener(() => {
    if (!finished) fail(chrome.runtime.lastError?.message || "the launcher exited without an answer");
  });
  native.postMessage({ cmd: "start", progress: true });
  return job;
}

async function updateBadge() {
  const s = await loadSettings();
  await chrome.action.setBadgeText({ text: s.enabled ? "" : "off" });
  await chrome.action.setBadgeBackgroundColor({ color: "#666" });
}
chrome.storage.onChanged.addListener(updateBadge);
updateBadge();

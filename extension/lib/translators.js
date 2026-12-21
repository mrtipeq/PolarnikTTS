// Translator fallback chain shared by the voice-over (content.js) and the options page.
//
// Order: translators the user set up with their own key or a local model first (they do not
// share the network's quota), then the free Google Translate, and last the offline translator
// on the user's computer, which never refuses. Translators that just failed for a reason that
// will not go away in a minute are skipped for a while, in every tab (chrome.storage.local).

export const OWN_ORDER = ["deepl", "azure", "google_cloud", "gemini", "groq", "mistral", "openai", "anthropic", "ollama"];
// translators that need no key, in the order they are tried after the user's own ones
const KEYLESS = ["google", "mymemory", "offline"];
const COOLDOWN_KEY = "translatorCooldown";

/** Ordered ids of the ready server translators to try, without `skip`. */
export function rankTranslators(items, skip = new Set()) {
  const ready = (items || []).filter((x) => x.ready && x.id !== "youtube" && !skip.has(x.id));
  const own = ready.filter((x) => !KEYLESS.includes(x.id))
    .sort((a, b) => (OWN_ORDER.indexOf(a.id) + 1 || 99) - (OWN_ORDER.indexOf(b.id) + 1 || 99))
    .map((x) => x.id);
  return [...own, ...KEYLESS.filter((id) => ready.some((x) => x.id === id))];
}

export async function cooledDown() {
  try {
    const { [COOLDOWN_KEY]: m = {} } = await chrome.storage.local.get(COOLDOWN_KEY);
    const now = Date.now();
    return new Set(Object.entries(m).filter(([, until]) => until > now).map(([id]) => id));
  } catch { return new Set(); }
}

export async function coolDown(id, ms) {
  if (!ms) return;
  try {
    const { [COOLDOWN_KEY]: m = {} } = await chrome.storage.local.get(COOLDOWN_KEY);
    const now = Date.now();
    for (const [k, until] of Object.entries(m)) if (until <= now) delete m[k];
    m[id] = now + ms;
    await chrome.storage.local.set({ [COOLDOWN_KEY]: m });
  } catch { /* extension reloaded */ }
}

export async function clearCoolDown(id) {
  try {
    const { [COOLDOWN_KEY]: m = {} } = await chrome.storage.local.get(COOLDOWN_KEY);
    if (id in m) { delete m[id]; await chrome.storage.local.set({ [COOLDOWN_KEY]: m }); }
  } catch { /* ignore */ }
}

/** Why a translator failed, in the user's language, and how long to skip it (0 = transient). */
export function translatorFailure(msg, t) {
  const m = String(msg || "");
  if (/\b456\b|quota|limit exceeded|character limit/i.test(m)) return { why: t("err.translatorQuota"), ms: 6 * 3600e3 };
  if (/blocked (requests from this network|by Google)/i.test(m)) return { why: t("err.googleBlocked"), ms: 15 * 60e3 };
  if (/billing/i.test(m)) return { why: t("err.translatorBilling"), ms: 3600e3 };
  if (/\b(401|403)\b|unauthori[sz]ed|forbidden|invalid (api )?key|api key/i.test(m)) return { why: t("err.translatorAuth"), ms: 3600e3 };
  if (/\b429\b|too many requests|rate.?limit|resource.?exhausted/i.test(m)) return { why: t("err.rateLimited"), ms: 15 * 60e3 };
  if (/not configured|not ready/i.test(m)) return { why: m.replace(/^\/translate: (HTTP \d+ )?/, "").replace(/^\{"detail":"|"\}$/g, "").slice(0, 160), ms: 0 };
  return { why: m.replace(/^\/translate: (HTTP \d+ )?/, "").replace(/^\{"detail":"|"\}$/g, "").slice(0, 160), ms: 0 };
}

const NAMES = { google: "Google Translate", google_cloud: "Google Cloud", azure: "Azure Translator", mymemory: "MyMemory", deepl: "DeepL" };
export const translatorName = (id) => NAMES[id] || id;

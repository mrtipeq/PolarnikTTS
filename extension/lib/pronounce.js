// Text normalization before speech synthesis ("pronunciation exceptions").
//
// TTS engines guess how to read numbers and symbols, and for Polish they often guess wrong:
// "6V" becomes "6 May" (V read as the Roman month), "w 2004 roku" becomes "dwa tysiące cztery
// roku". This module rewrites such fragments into words before the text is sent to the engine:
//   1. the user's own rules (Options > Pronunciation), applied first so they always win,
//   2. built-in Polish rules: units after numbers, years with "rok", decimals, versions.
// Pure functions, no DOM: used by the content script and by the options page (preview).

// ---- Polish numbers -------------------------------------------------------------------------
const UNITS = ["zero", "jeden", "dwa", "trzy", "cztery", "pięć", "sześć", "siedem", "osiem", "dziewięć"];
const TEENS = ["dziesięć", "jedenaście", "dwanaście", "trzynaście", "czternaście", "piętnaście", "szesnaście",
  "siedemnaście", "osiemnaście", "dziewiętnaście"];
const TENS = ["", "", "dwadzieścia", "trzydzieści", "czterdzieści", "pięćdziesiąt", "sześćdziesiąt", "siedemdziesiąt",
  "osiemdziesiąt", "dziewięćdziesiąt"];
const HUNDREDS = ["", "sto", "dwieście", "trzysta", "czterysta", "pięćset", "sześćset", "siedemset", "osiemset", "dziewięćset"];
const SCALES = [null, ["tysiąc", "tysiące", "tysięcy"], ["milion", "miliony", "milionów"], ["miliard", "miliardy", "miliardów"]];

/** 0 = one (1), 1 = few (2-4, 22-24, ... not 12-14), 2 = many. */
export function pluralIndex(n) {
  if (n === 1) return 0;
  const d = n % 10, dd = n % 100;
  return d >= 2 && d <= 4 && (dd < 12 || dd > 14) ? 1 : 2;
}

function below1000(n) {
  const out = [];
  const h = Math.floor(n / 100), tu = n % 100;
  if (h) out.push(HUNDREDS[h]);
  if (tu >= 10 && tu < 20) out.push(TEENS[tu - 10]);
  else {
    if (tu >= 20) out.push(TENS[Math.floor(tu / 10)]);
    if (tu % 10) out.push(UNITS[tu % 10]);
  }
  return out;
}

/** Cardinal number in words (nominative, masculine), 0 .. 999 999 999 999. */
export function cardinal(n) {
  if (!Number.isFinite(n) || n < 0 || n >= 1e12) return String(n);
  if (n === 0) return UNITS[0];
  const words = [];
  for (let scale = 3; scale >= 0; scale--) {
    const unit = 1000 ** scale;
    const g = Math.floor(n / unit) % 1000;
    if (!g) continue;
    if (scale === 0) words.push(...below1000(g));
    else if (g === 1) words.push(SCALES[scale][0]);
    else words.push(...below1000(g), SCALES[scale][pluralIndex(g)]);
  }
  return words.join(" ");
}

/** Feminine form of a cardinal for feminine nouns: "jeden" -> "jedna" (only 1 itself), "...dwa" -> "...dwie". */
function feminine(words, n) {
  if (n === 1) return "jedna";
  if (n % 10 === 2 && n % 100 !== 12) return words.replace(/dwa$/, "dwie");
  return words;
}

// Ordinal stems: hard (-y/-ego/-ym/-a), soft "trzec-" (-i/-iego/-im/-ia), velar "drug-" (-i/-iego/-im/-a)
const ORD_UNITS = ["", "pierwsz", "drug", "trzec", "czwart", "piąt", "szóst", "siódm", "ósm", "dziewiąt"];
const ORD_TEENS = ["dziesiąt", "jedenast", "dwunast", "trzynast", "czternast", "piętnast", "szesnast", "siedemnast",
  "osiemnast", "dziewiętnast"];
const ORD_TENS = ["", "", "dwudziest", "trzydziest", "czterdziest", "pięćdziesiąt", "sześćdziesiąt", "siedemdziesiąt",
  "osiemdziesiąt", "dziewięćdziesiąt"];
const ORD_HUNDREDS = ["", "setn", "dwusetn", "trzechsetn", "czterechsetn", "pięćsetn", "sześćsetn", "siedemsetn",
  "osiemsetn", "dziewięćsetn"];
const ORD_THOUSANDS = ["", "tysięczn", "dwutysięczn", "trzytysięczn", "czterotysięczn", "pięciotysięczn",
  "sześciotysięczn", "siedmiotysięczn", "ośmiotysięczn", "dziewięciotysięczn"];
const ENDINGS = {
  hard: { nom: "y", gen: "ego", loc: "ym", ins: "ym", fem: "a" },
  soft: { nom: "i", gen: "iego", loc: "im", ins: "im", fem: "ia" },
  velar: { nom: "i", gen: "iego", loc: "im", ins: "im", fem: "a" },
};
const ending = (stem, form) => stem + ENDINGS[stem === "trzec" ? "soft" : stem === "drug" ? "velar" : "hard"][form];

/** Ordinal 1..9999: form = "nom" | "gen" | "loc" | "ins" (masculine) | "fem" (feminine nominative).
 *  Polish compound ordinals inflect only the tens and units: 2004 -> "dwa tysiące czwartym". */
export function ordinal(n, form = "nom") {
  if (!Number.isInteger(n) || n < 1 || n > 9999) return cardinal(n);
  const T = Math.floor(n / 1000), R = n % 1000;
  if (!R) return ending(ORD_THOUSANDS[T], form);
  const out = [];
  if (T) out.push(cardinal(T * 1000));
  const h = Math.floor(R / 100), tu = R % 100;
  if (!tu) out.push(ending(ORD_HUNDREDS[h], form));
  else {
    if (h) out.push(HUNDREDS[h]);
    if (tu < 10) out.push(ending(ORD_UNITS[tu], form));
    else if (tu < 20) out.push(ending(ORD_TEENS[tu - 10], form));
    else {
      out.push(ending(ORD_TENS[Math.floor(tu / 10)], form));
      if (tu % 10) out.push(ending(ORD_UNITS[tu % 10], form));
    }
  }
  return out.join(" ");
}

/** "15,3" / "15.3" -> "piętnaście przecinek trzy"; "0,05" -> "zero przecinek zero pięć". */
export function decimal(intPart, fracPart) {
  const frac = /^0/.test(fracPart) ? fracPart.split("").map((d) => UNITS[+d]).join(" ") : cardinal(parseInt(fracPart, 10));
  return `${cardinal(parseInt(intPart, 10))} przecinek ${frac}`;
}

// ---- units after a number ---------------------------------------------------------------------
// [symbol, one, few, many, fraction (genitive singular), gender]
const UNIT_TABLE = [
  ["km/h", "kilometr na godzinę", "kilometry na godzinę", "kilometrów na godzinę", "kilometra na godzinę", "m"],
  ["kWh", "kilowatogodzina", "kilowatogodziny", "kilowatogodzin", "kilowatogodziny", "f"],
  ["mAh", "miliamperogodzina", "miliamperogodziny", "miliamperogodzin", "miliamperogodziny", "f"],
  ["Wh", "watogodzina", "watogodziny", "watogodzin", "watogodziny", "f"],
  ["Ah", "amperogodzina", "amperogodziny", "amperogodzin", "amperogodziny", "f"],
  ["GHz", "gigaherc", "gigaherce", "gigaherców", "gigaherca", "m"],
  ["MHz", "megaherc", "megaherce", "megaherców", "megaherca", "m"],
  ["kHz", "kiloherc", "kiloherce", "kiloherców", "kiloherca", "m"],
  ["Hz", "herc", "herce", "herców", "herca", "m"],
  ["kV", "kilowolt", "kilowolty", "kilowoltów", "kilowolta", "m"],
  ["mV", "miliwolt", "miliwolty", "miliwoltów", "miliwolta", "m"],
  ["kW", "kilowat", "kilowaty", "kilowatów", "kilowata", "m"],
  ["MW", "megawat", "megawaty", "megawatów", "megawata", "m"],
  ["mW", "miliwat", "miliwaty", "miliwatów", "miliwata", "m"],
  ["mA", "miliamper", "miliampery", "miliamperów", "miliampera", "m"],
  ["µA", "mikroamper", "mikroampery", "mikroamperów", "mikroampera", "m"],
  ["kΩ", "kiloom", "kiloomy", "kiloomów", "kilooma", "m"],
  ["MΩ", "megaom", "megaomy", "megaomów", "megaoma", "m"],
  ["Ω", "om", "omy", "omów", "oma", "m"],
  ["°C", "stopień Celsjusza", "stopnie Celsjusza", "stopni Celsjusza", "stopnia Celsjusza", "m"],
  ["°F", "stopień Fahrenheita", "stopnie Fahrenheita", "stopni Fahrenheita", "stopnia Fahrenheita", "m"],
  ["TB", "terabajt", "terabajty", "terabajtów", "terabajta", "m"],
  ["GB", "gigabajt", "gigabajty", "gigabajtów", "gigabajta", "m"],
  ["MB", "megabajt", "megabajty", "megabajtów", "megabajta", "m"],
  ["kB", "kilobajt", "kilobajty", "kilobajtów", "kilobajta", "m"],
  ["km", "kilometr", "kilometry", "kilometrów", "kilometra", "m"],
  ["cm", "centymetr", "centymetry", "centymetrów", "centymetra", "m"],
  ["mm", "milimetr", "milimetry", "milimetrów", "milimetra", "m"],
  ["kg", "kilogram", "kilogramy", "kilogramów", "kilograma", "m"],
  ["ms", "milisekunda", "milisekundy", "milisekund", "milisekundy", "f"],
  ["V", "wolt", "wolty", "woltów", "wolta", "m"],
  ["A", "amper", "ampery", "amperów", "ampera", "m"],
  ["W", "wat", "waty", "watów", "wata", "m"],
  ["%", "procent", "procent", "procent", "procenta", "m"],
];
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
const UNIT_RE = new RegExp(
  `(^|[^\\p{L}\\p{N}.,])(\\d+)(?:[.,](\\d+))?\\s?(${UNIT_TABLE.map((u) => esc(u[0])).join("|")})(?![\\p{L}\\p{N}])`, "gu");
const UNIT_BY_SYMBOL = new Map(UNIT_TABLE.map((u) => [u[0], u]));

function sayQuantity(intPart, fracPart, unit) {
  const [, one, few, many, frac, gender] = unit;
  if (fracPart !== undefined) return `${decimal(intPart, fracPart)} ${frac}`;
  const n = parseInt(intPart, 10);
  let words = cardinal(n);
  if (gender === "f") words = feminine(words, n);
  return `${words} ${[one, few, many][pluralIndex(n)]}`;
}

// ---- years -----------------------------------------------------------------------------------
const LOC_PREPS = new Set(["w", "we", "o", "po", "przy"]);
const INS_PREPS = new Set(["przed", "za", "nad", "pod", "między"]);
const YEAR_WORD_RE = /(^|[^\p{L}\p{N}])(?:(\p{L}+)\s+)?(\d{4})\s+(roku|rok|rokiem|r\.)(?![\p{L}\p{N}])/gu;
const YEAR_PREP_RE = /(^|[^\p{L}\p{N}])(w|we|od|do|z|ze|sprzed|przed|po)\s+(\d{4})(?![\p{L}\p{N}.,:\-%])/giu;

function yearForm(prep, noun) {
  const p = (prep || "").toLowerCase();
  if (noun === "rok") return "nom";
  if (noun === "rokiem") return "ins";
  return LOC_PREPS.has(p) ? "loc" : "gen";                            // "roku" / "r."
}

// ---- the built-in Polish rules ---------------------------------------------------------------
export function polishRules(text) {
  let s = text;
  // years with "rok": "w 2004 roku" -> "w dwa tysiące czwartym roku", "od 1999 r." -> "od tysiąc ... dziewiątego roku"
  s = s.replace(YEAR_WORD_RE, (m, pre, prep, num, noun) => {
    const n = parseInt(num, 10);
    if (n < 1000 || n > 2199) return m;
    const words = ordinal(n, yearForm(prep, noun));
    const nounWord = noun === "r." ? "roku" : noun;
    return `${pre}${prep ? prep + " " : ""}${words} ${nounWord}`;
  });
  // years after a preposition without "rok": "w 2004" -> "w dwa tysiące czwartym"
  s = s.replace(YEAR_PREP_RE, (m, pre, prep, num) => {
    const n = parseInt(num, 10);
    if (n < 1900 || n > 2099) return m;
    const p = prep.toLowerCase();
    const form = LOC_PREPS.has(p) ? "loc" : INS_PREPS.has(p) ? "ins" : "gen";
    return `${pre}${prep} ${ordinal(n, form)}`;
  });
  // versions: "v6" -> "wersja szósta", "v15.3" -> "wersja piętnaście kropka trzy"
  // (only a lowercase "v": "V6" / "V16" are engines and are left alone)
  s = s.replace(/(^|[^\p{L}\p{N}])v(\d+(?:\.\d+)*)(?![\p{L}\p{N}])/gu, (m, pre, ver, off, all) => {
    const parts = ver.split(".");
    // "wersja v6" must not become "wersja wersja szósta"
    const word = /wersj\p{L}*\s*$/iu.test(all.slice(Math.max(0, off - 10), off + pre.length)) ? "" : "wersja ";
    if (parts.length === 1 && +parts[0] >= 1 && +parts[0] <= 99) return `${pre}${word}${ordinal(+parts[0], "fem")}`;
    return `${pre}${word}${parts.map((p) => cardinal(parseInt(p, 10))).join(" kropka ")}`;
  });
  // units: "6V" -> "sześć woltów", "15.3V" -> "piętnaście przecinek trzy wolta", "2 mA" -> "dwa miliampery"
  s = s.replace(UNIT_RE, (m, pre, int, frac, sym) => `${pre}${sayQuantity(int, frac, UNIT_BY_SYMBOL.get(sym))}`);
  // decimals with a dot that engines read as dates ("15.3" -> "15 March"): read with "przecinek",
  // after "wersja/wersji" with "kropka"; real dates (dd.mm, dd.mm.yyyy) are left alone
  s = s.replace(/(^|[^\p{L}\p{N}.,])(\d+)\.(\d+)(?![\p{L}\p{N}]|\.\d)/gu, (m, pre, a, b, off, all) => {
    const looksLikeDate = b.length === 2 && +a >= 1 && +a <= 31 && +b >= 1 && +b <= 12;
    if (looksLikeDate) return m;
    const before = all.slice(Math.max(0, off - 10), off + pre.length).toLowerCase();
    if (/wersj\p{L}*\s*$/u.test(before)) return `${pre}${cardinal(+a)} kropka ${cardinal(+b)}`;
    return `${pre}${decimal(a, b)}`;
  });
  return s;
}

// ---- user rules -------------------------------------------------------------------------------
/** Parse the rules text: one rule per line, "text = reading"; "re: pattern = reading" for a
 *  regular expression ($1.. allowed in the reading); lines starting with # are comments. */
export function parseRules(text) {
  const rules = [];
  const errors = [];
  String(text || "").split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    const eq = line.lastIndexOf(" = ") >= 0 ? line.lastIndexOf(" = ") : line.lastIndexOf("=");
    if (eq <= 0) { errors.push({ line: i + 1, text: raw, error: "missing '='" }); return; }
    const sepLen = line.slice(eq, eq + 3) === " = " ? 3 : 1;
    let from = line.slice(0, eq).trim();
    const to = line.slice(eq + sepLen).trim();
    try {
      let re;
      if (/^re:/i.test(from)) re = new RegExp(from.slice(3).trim(), "gu");
      else {
        const word = (c) => /[\p{L}\p{N}]/u.test(c);
        const left = word(from[0]) ? "(?<![\\p{L}\\p{N}])" : "";
        const right = word(from[from.length - 1]) ? "(?![\\p{L}\\p{N}])" : "";
        re = new RegExp(left + esc(from) + right, "giu");
      }
      rules.push({ re, to, line: i + 1 });
    } catch (e) {
      errors.push({ line: i + 1, text: raw, error: e.message });
    }
  });
  return { rules, errors };
}

const ruleCache = { text: null, rules: [] };

/** The text to send to the TTS engine. */
export function speakable(text, { lang = "pl", builtin = true, rulesText = "" } = {}) {
  let s = String(text || "");
  if (rulesText) {
    if (ruleCache.text !== rulesText) { ruleCache.text = rulesText; ruleCache.rules = parseRules(rulesText).rules; }
    for (const r of ruleCache.rules) s = s.replace(r.re, r.to);
  }
  if (builtin && lang === "pl") s = polishRules(s);
  return s;
}

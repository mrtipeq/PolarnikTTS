"""Offline translation on this computer - no key, no account, no limits, no internet after the
first download.

Models: OPUS-MT (University of Helsinki, CC-BY 4.0) as packaged by Argos Translate (one
CTranslate2 model of ~70-90 MB per language direction, int8 on the CPU). They are fetched on
first use into <models_dir>/translate/<from>_<to>/ and then reused. Languages without a direct
model are translated through English (e.g. de -> en -> pl).

Built in and enabled by default when its Python packages are installed (extra "offline"); it is
the last translator in the extension's fallback chain, so the voice-over keeps working when
YouTube, Google, DeepL or an LLM service refuses. Quality is that of a classic machine
translation model: good enough to follow a video, below DeepL or an LLM. Disable with
`translators: {offline: {enabled: false}}` in config.yaml.
"""

from __future__ import annotations

import asyncio
import codecs
import json
import logging
import os
import shutil
import tempfile
import threading
import time
import zipfile
from pathlib import Path
from typing import Any

from .base import Translator

log = logging.getLogger(__name__)

INDEX_URL = "https://raw.githubusercontent.com/argosopentech/argospm-index/main/index.json"
INDEX_MAX_AGE_S = 7 * 24 * 3600
# PolarnikTTS language keys / YouTube codes -> Argos package codes
ARGOS_CODES = {"yue": "zt", "zh-hant": "zt", "zh-tw": "zt", "zh-hans": "zh", "zh-cn": "zh", "no": "nb",
               "pt-br": "pb", "fil": "tl", "iw": "he", "in": "id"}
REQUIRED = ("ctranslate2", "sacremoses", "subword_nmt", "sentencepiece")


def argos_code(lang: str) -> str:
    code = (lang or "").strip().lower().replace("_", "-")
    if code in ARGOS_CODES:
        return ARGOS_CODES[code]
    return code.split("-")[0]


def default_dir() -> Path:
    # <server>/models/translate (server/polarnik_server/translators/offline.py -> server/)
    return Path(__file__).resolve().parents[2] / "models" / "translate"


def _download(url: str, dest: Path) -> None:
    import httpx

    tmp = dest.with_suffix(dest.suffix + ".part")
    with httpx.stream("GET", url, timeout=httpx.Timeout(30, read=120), follow_redirects=True) as r:
        r.raise_for_status()
        with open(tmp, "wb") as fh:
            for chunk in r.iter_bytes(1 << 16):
                fh.write(chunk)
    tmp.replace(dest)


class _Pair:
    """One loaded language direction: CTranslate2 model + its subword tokenizer."""

    def __init__(self, path: Path, src: str, tgt: str, threads: int):
        import ctranslate2

        self.src, self.tgt = src, tgt
        self.translator = ctranslate2.Translator(str(path / "model"), device="cpu", compute_type="int8",
                                                 inter_threads=1, intra_threads=threads)
        spm_file = path / "sentencepiece.model"
        if spm_file.exists():
            import sentencepiece

            self.sp = sentencepiece.SentencePieceProcessor(model_file=str(spm_file))
            self.kind = "spm"
        else:
            from sacremoses import MosesDetokenizer, MosesTokenizer
            from subword_nmt.apply_bpe import BPE

            with codecs.open(str(path / "bpe.model"), encoding="utf-8") as fh:
                self.bpe = BPE(fh)
            self.mt = MosesTokenizer(lang=src)
            self.md = MosesDetokenizer(lang=tgt)
            self.kind = "bpe"

    def encode(self, text: str) -> list[str]:
        if self.kind == "spm":
            return self.sp.encode(text, out_type=str)
        return self.bpe.process_line(self.mt.tokenize(text, return_str=True, escape=True)).split()

    def decode(self, tokens: list[str]) -> str:
        if self.kind == "spm":
            return self.sp.decode(tokens)
        joined = " ".join(tokens).replace("@@ ", "").replace("@@", "")
        return self.md.detokenize(joined.split())

    def translate(self, texts: list[str]) -> list[str]:
        idx = [i for i, t in enumerate(texts) if t.strip()]
        out = list(texts)
        if not idx:
            return out
        batch = [self.encode(texts[i]) for i in idx]
        res = self.translator.translate_batch(batch, beam_size=2, max_decoding_length=256, max_batch_size=16)
        for i, r in zip(idx, res):
            out[i] = self.decode(r.hypotheses[0]).strip()
        return out


class OfflineTranslator(Translator):
    type = "offline"
    name = "Offline (on this computer, no key)"
    restores_punctuation = False

    _lock = threading.Lock()                 # downloads and model loading, shared by all instances
    _pairs: dict[tuple[str, str], _Pair] = {}
    _index: list[dict[str, Any]] | None = None

    def __init__(self, translator_id: str, cfg: dict[str, Any]):
        super().__init__(translator_id, cfg)
        self.dir = Path(cfg.get("models_dir") or default_dir())
        self.threads = int(cfg.get("threads") or max(1, min(4, (os.cpu_count() or 2) // 2)))

    # ---- availability ----------------------------------------------------------------------
    def check(self) -> tuple[bool, str]:
        missing = []
        for mod in REQUIRED:
            try:
                __import__(mod)
            except Exception:  # noqa: BLE001
                missing.append(mod)
        if missing:
            return False, "missing Python packages " + ", ".join(missing) + " - run the installer again (extra: offline)"
        return True, ""

    # ---- model index and downloads -----------------------------------------------------------
    def _load_index(self) -> list[dict[str, Any]]:
        if OfflineTranslator._index is not None:
            return OfflineTranslator._index
        self.dir.mkdir(parents=True, exist_ok=True)
        cache = self.dir / "index.json"
        fresh = cache.exists() and time.time() - cache.stat().st_mtime < INDEX_MAX_AGE_S
        if not fresh:
            try:
                _download(INDEX_URL, cache)
            except Exception as exc:  # noqa: BLE001
                if not cache.exists():
                    raise RuntimeError(f"cannot download the offline model list: {exc}") from exc
                log.warning("offline: model list not refreshed (%s) - using the cached one", exc)
        OfflineTranslator._index = json.loads(cache.read_text(encoding="utf-8"))
        return OfflineTranslator._index

    def _available(self) -> set[tuple[str, str]]:
        local = {tuple(p.name.split("_", 1)) for p in self.dir.glob("*_*") if (p / "model").is_dir()}
        try:
            remote = {(e["from_code"], e["to_code"]) for e in self._load_index()}
        except Exception as exc:  # noqa: BLE001
            if not local:
                raise
            log.warning("offline: %s - only the downloaded models are available", exc)
            remote = set()
        return local | remote

    def route(self, src: str, tgt: str) -> list[tuple[str, str]]:
        """Language directions to chain for src -> tgt (direct, or through English)."""
        if src == tgt:
            return []
        avail = self._available()
        if (src, tgt) in avail:
            return [(src, tgt)]
        if (src, "en") in avail and ("en", tgt) in avail:
            return [(src, "en"), ("en", tgt)]
        raise RuntimeError(f"no offline model for {src} -> {tgt}")

    def _ensure_downloaded(self, src: str, tgt: str) -> Path:
        dest = self.dir / f"{src}_{tgt}"
        if (dest / "model").is_dir():
            return dest
        entry = next((e for e in self._load_index() if e["from_code"] == src and e["to_code"] == tgt), None)
        if entry is None:
            raise RuntimeError(f"no offline model for {src} -> {tgt}")
        url = entry["links"][0]
        log.info("offline: downloading the %s -> %s model (%s)", src, tgt, url)
        t0 = time.time()
        with tempfile.TemporaryDirectory(dir=self.dir) as tmp:
            zpath = Path(tmp) / "pkg.zip"
            _download(url, zpath)
            with zipfile.ZipFile(zpath) as zf:
                zf.extractall(Path(tmp) / "x")
            root = next((p for p in (Path(tmp) / "x").iterdir() if p.is_dir()), None)
            if root is None or not (root / "model").is_dir():
                raise RuntimeError(f"unexpected model package layout from {url}")
            for junk in ("stanza",):                  # sentence splitter of Argos - not used here
                shutil.rmtree(root / junk, ignore_errors=True)
            if dest.exists():
                shutil.rmtree(dest)
            shutil.move(str(root), str(dest))
        log.info("offline: %s -> %s model ready in %.1fs", src, tgt, time.time() - t0)
        return dest

    def _pair(self, src: str, tgt: str) -> _Pair:
        key = (src, tgt)
        with OfflineTranslator._lock:
            if key not in OfflineTranslator._pairs:
                path = self._ensure_downloaded(src, tgt)
                OfflineTranslator._pairs[key] = _Pair(path, src, tgt, self.threads)
            return OfflineTranslator._pairs[key]

    def prepare(self, source_lang: str, target_lang: str) -> list[tuple[str, str]]:
        """Download and load the models for a language direction (blocking)."""
        steps = self.route(argos_code(source_lang or "en"), argos_code(target_lang))
        for s, t in steps:
            self._pair(s, t)
        return steps

    # ---- translation -------------------------------------------------------------------------
    def _translate_sync(self, sentences: list[str], source_lang: str, target_lang: str) -> list[str]:
        src = argos_code(source_lang) if source_lang and source_lang != "auto" else "en"
        tgt = argos_code(target_lang)
        texts = [" ".join(s.split()) for s in sentences]
        for s, t in self.route(src, tgt):
            texts = self._pair(s, t).translate(texts)
        return texts

    async def translate(self, sentences, source_lang, context_before, context_after, target_lang="pl"):
        if not sentences:
            return []
        return await asyncio.to_thread(self._translate_sync, list(sentences), source_lang, target_lang)


def prefetch(source_lang: str = "en", target_lang: str = "pl", models_dir: str | None = None) -> list[tuple[str, str]]:
    """Download the models for a direction ahead of time (used by the installers)."""
    return OfflineTranslator("offline", {"models_dir": models_dir} if models_dir else {}).prepare(source_lang, target_lang)

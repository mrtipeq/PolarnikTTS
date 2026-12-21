"""Translator registry."""

from __future__ import annotations

import logging
from typing import Any

from .anthropic_tr import AnthropicTranslator
from .azure_tr import AzureTranslator
from .base import Translator, TranslatorInfo  # noqa: F401
from .deepl_tr import DeepLTranslator
from .google_cloud import GoogleCloudTranslator
from .google_free import GoogleFreeTranslator
from .mymemory_tr import MyMemoryTranslator
from .offline import OfflineTranslator
from .openai_compat import OpenAICompatTranslator

log = logging.getLogger(__name__)

TRANSLATOR_CLASSES: dict[str, type[Translator]] = {
    cls.type: cls for cls in (OpenAICompatTranslator, AnthropicTranslator, DeepLTranslator, GoogleFreeTranslator,
                              GoogleCloudTranslator, OfflineTranslator, AzureTranslator, MyMemoryTranslator)
}


def _catalog_type(tid: str) -> str | None:
    from ..catalog import TRANSLATORS

    return (TRANSLATORS.get(tid) or {}).get("type")


def build_translators(translators_cfg: dict[str, Any], models_dir: str | None = None) -> tuple[dict[str, Translator], str]:
    """Instantiate enabled translators. Returns (translators, default_id)."""
    out: dict[str, Translator] = {}
    default = str((translators_cfg or {}).get("default", "youtube"))
    for tid, cfg in (translators_cfg or {}).items():
        if tid == "default" or not isinstance(cfg, dict):
            continue
        if not cfg.get("enabled", False):
            continue
        type_id = str(cfg.get("type") or _catalog_type(tid) or tid)
        cls = TRANSLATOR_CLASSES.get(type_id)
        if cls is None:
            log.warning("Unknown translator type for '%s' - skipped", tid)
            continue
        tr = cls(tid, cfg)
        out[tid] = tr
        ready, reason = tr.info().ready, tr.info().reason
        log.info("Translator %-10s %s%s", tid, "ready" if ready else "NOT ready", f" ({reason})" if reason else "")
    # Built-in free Google Translate: always available (fallback when YouTube's own
    # auto-translation is rate limited) unless explicitly disabled in config.yaml.
    gcfg = (translators_cfg or {}).get("google")
    if "google" not in out and not (isinstance(gcfg, dict) and gcfg.get("enabled") is False):
        out["google"] = GoogleFreeTranslator("google", {})
    # Built-in offline translator (OPUS-MT models on this computer): the last resort that never
    # refuses. Listed even when its packages are missing, so the options page can say why.
    ocfg = (translators_cfg or {}).get("offline")
    if "offline" not in out and not (isinstance(ocfg, dict) and ocfg.get("enabled") is False):
        ocfg = dict(ocfg) if isinstance(ocfg, dict) else {}
        if models_dir and not ocfg.get("models_dir"):
            ocfg["models_dir"] = str(models_dir) + "/translate"
        out["offline"] = OfflineTranslator("offline", ocfg)
        info = out["offline"].info()
        log.info("Translator %-10s %s%s", "offline", "ready" if info.ready else "NOT ready",
                 f" ({info.reason})" if info.reason else "")
    return out, default

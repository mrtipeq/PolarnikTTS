"""Microsoft Azure AI Translator (the engine behind Bing/Microsoft Translator) with your own key.

The free F0 tier covers 2 million characters a month. Key: Azure portal -> create a "Translator"
resource (pricing tier F0) -> Keys and Endpoint -> KEY 1 and the Location/Region. A "global"
resource needs no region; regional and multi-service resources need it. Does not restore punctuation.
"""

from __future__ import annotations

import httpx

from ..languages import LANGUAGES
from .base import Translator

URL = "https://api.cognitive.microsofttranslator.com/translate"
# PolarnikTTS language keys / YouTube codes -> Azure codes where they differ
AZURE_CODES = {"zh": "zh-Hans", "zh-Hans": "zh-Hans", "zh-Hant": "zh-Hant", "yue": "yue", "no": "nb", "fil": "fil"}


def azure_code(lang: str) -> str:
    if lang in AZURE_CODES:
        return AZURE_CODES[lang]
    yt = (LANGUAGES.get(lang) or {}).get("youtube") or lang
    return AZURE_CODES.get(yt, yt)


class AzureTranslator(Translator):
    type = "azure"
    name = "Microsoft Azure Translator (API key)"
    restores_punctuation = False

    def check(self) -> tuple[bool, str]:
        if not self.cfg.get("api_key"):
            return False, "api_key not set"
        return True, ""

    async def translate(self, sentences, source_lang, context_before, context_after, target_lang="pl"):
        if not sentences:
            return []
        params = {"api-version": "3.0", "to": azure_code(target_lang)}
        if source_lang and source_lang != "auto":
            params["from"] = azure_code(source_lang.split("-")[0])
        headers = {"Ocp-Apim-Subscription-Key": str(self.cfg["api_key"]), "Content-Type": "application/json"}
        region = str(self.cfg.get("region") or "").strip()
        if region and region.lower() != "global":
            headers["Ocp-Apim-Subscription-Region"] = region
        body = [{"Text": " ".join(s.split())} for s in sentences]
        async with httpx.AsyncClient(timeout=60) as client:
            r = await client.post(URL, params=params, headers=headers, json=body)
        if r.status_code >= 400:
            try:
                msg = r.json().get("error", {}).get("message") or r.text
            except ValueError:
                msg = r.text
            raise RuntimeError(f"HTTP {r.status_code}: {msg[:300]}")
        out = [(item.get("translations") or [{}])[0].get("text", "") for item in r.json()]
        if len(out) != len(sentences):
            raise ValueError(f"Azure returned {len(out)} translations for {len(sentences)} inputs")
        return out

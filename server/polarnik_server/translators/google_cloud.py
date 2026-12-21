"""Google Cloud Translation - Basic (v2) with your own API key: the official, authorized way to
use Google Translate. Not affected by the captcha the free web endpoint shows to busy networks.

Google gives every project the first 500,000 characters a month free (as a monthly credit), but
the project must have billing enabled. Key: Google Cloud console -> APIs & Services -> enable
"Cloud Translation API" -> Credentials -> Create credentials -> API key (restrict it to the
Cloud Translation API). Does not restore punctuation.
"""

from __future__ import annotations

import html

import httpx

from .base import Translator
from .google_free import google_code

URL = "https://translation.googleapis.com/language/translate/v2"


class GoogleCloudTranslator(Translator):
    type = "google_cloud"
    name = "Google Cloud Translation (API key)"
    restores_punctuation = False

    def check(self) -> tuple[bool, str]:
        if not self.cfg.get("api_key"):
            return False, "api_key not set"
        return True, ""

    async def translate(self, sentences, source_lang, context_before, context_after, target_lang="pl"):
        if not sentences:
            return []
        body = {"q": [" ".join(s.split()) for s in sentences], "target": google_code(target_lang), "format": "text"}
        if source_lang and source_lang != "auto":
            body["source"] = source_lang.split("-")[0]
        async with httpx.AsyncClient(timeout=60) as client:
            r = await client.post(URL, params={"key": self.cfg["api_key"]}, json=body)
        if r.status_code >= 400:
            # keep Google's reason ("API key not valid", "billing not enabled", quota...) for the user
            try:
                msg = r.json().get("error", {}).get("message") or r.text
            except ValueError:
                msg = r.text
            raise RuntimeError(f"HTTP {r.status_code}: {msg[:300]}")
        out = [html.unescape(t.get("translatedText", "")) for t in r.json().get("data", {}).get("translations", [])]
        if len(out) != len(sentences):
            raise ValueError(f"Google Cloud returned {len(out)} translations for {len(sentences)} inputs")
        return out

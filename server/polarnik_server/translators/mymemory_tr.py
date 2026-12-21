"""MyMemory (translated.net) - free, no key and no account.

Without an e-mail address the limit is about 5,000 characters a day per IP address; with an
e-mail address (no registration, it is only a contact) about 50,000 a day. Quality is that of a
basic machine translation. Off by default: it sends the subtitle text to translated.net, so the
user switches it on in the options page.
"""

from __future__ import annotations

import asyncio

import httpx

from .base import Translator
from .google_free import google_code

URL = "https://api.mymemory.translated.net/get"


class MyMemoryQuota(RuntimeError):
    pass


class MyMemoryTranslator(Translator):
    type = "mymemory"
    name = "MyMemory (free, no key)"
    restores_punctuation = False

    async def _one(self, client: httpx.AsyncClient, text: str, source: str, target: str) -> str:
        if not text.strip():
            return text
        params = {"q": text[:480], "langpair": f"{source}|{target}"}
        if self.cfg.get("email"):
            params["de"] = str(self.cfg["email"])
        r = await client.get(URL, params=params)
        if r.status_code == 429:
            raise MyMemoryQuota("HTTP 429 daily quota exceeded")
        r.raise_for_status()
        data = r.json()
        status = int(data.get("responseStatus") or 200)
        out = str((data.get("responseData") or {}).get("translatedText") or "")
        if status == 429 or "YOU USED ALL AVAILABLE FREE TRANSLATIONS" in out.upper():
            raise MyMemoryQuota("daily quota exceeded (429) - add an e-mail address for a 10x higher limit")
        if status >= 400:
            raise RuntimeError(f"HTTP {status}: {data.get('responseDetails') or out}"[:300])
        return out

    async def translate(self, sentences, source_lang, context_before, context_after, target_lang="pl"):
        if not sentences:
            return []
        source = source_lang.split("-")[0] if source_lang and source_lang != "auto" else "en"
        target = google_code(target_lang)
        sem = asyncio.Semaphore(3)
        async with httpx.AsyncClient(timeout=30) as client:
            async def one(s: str) -> str:
                async with sem:
                    return (await self._one(client, " ".join(s.split()), source, target)).strip()

            return list(await asyncio.gather(*(one(s) for s in sentences)))

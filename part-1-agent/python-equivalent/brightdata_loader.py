"""
BrightDataLoader — prototype of the implementation described in part-2-competitor-memo.md §90-Day Bet.

Interface-compatible with FireCrawlLoader. One-line import swap to migrate:

    # Before (Firecrawl):
    from langchain_community.document_loaders import FireCrawlLoader
    loader = FireCrawlLoader(url="https://example.com", api_key=FIRECRAWL_KEY)

    # After (Bright Data) — only the import and api_key change:
    from brightdata_loader import BrightDataLoader
    loader = BrightDataLoader(url="https://example.com", api_key=BRIGHTDATA_TOKEN)

Run: BRIGHTDATA_API_TOKEN=... python brightdata_loader.py https://g2.com/products/slack/reviews
Requires: pip install requests langchain-core
"""
from __future__ import annotations

import os
import sys
import requests
from typing import Iterator
from langchain_core.documents import Document


class BrightDataLoader:
    """LangChain document loader backed by Bright Data Web Unlocker.

    Implements the same .load() / .lazy_load() interface as FireCrawlLoader,
    with Bright Data's 400M+ residential IP pool and CAPTCHA-solving pipeline under the hood.

    Args:
        url:     Target URL to scrape.
        api_key: Bright Data API token (falls back to BRIGHTDATA_API_TOKEN env var).
        mode:    "scrape" uses Web Unlocker; "browser" routes through Scraping Browser.
        timeout: HTTP timeout in seconds (default 60).
    """

    _ENDPOINT = "https://api.brightdata.com/request"

    def __init__(
        self,
        url: str,
        api_key: str | None = None,
        mode: str = "scrape",
        timeout: int = 60,
    ) -> None:
        self.url = url
        self.api_key = api_key or os.environ["BRIGHTDATA_API_TOKEN"]
        self.mode = mode
        self.timeout = timeout

    def lazy_load(self) -> Iterator[Document]:
        zone = "scraping_browser" if self.mode == "browser" else "unlocker"
        response = requests.post(
            self._ENDPOINT,
            headers={
                "Authorization": f"Bearer {self.api_key}",
                "Content-Type": "application/json",
            },
            json={"zone": zone, "url": self.url},
            timeout=self.timeout,
        )
        response.raise_for_status()
        yield Document(
            page_content=response.text,
            metadata={"source": self.url, "mode": self.mode, "zone": zone},
        )

    def load(self) -> list[Document]:
        return list(self.lazy_load())


if __name__ == "__main__":
    target = sys.argv[1] if len(sys.argv) > 1 else "https://www.g2.com/products/slack/reviews"
    print(f"BrightDataLoader — fetching: {target}")
    docs = BrightDataLoader(url=target).load()
    chars = sum(len(d.page_content) for d in docs)
    print(f"✓ {len(docs)} document(s) — {chars:,} chars extracted")
    print(docs[0].page_content[:800] + "…" if docs else "(no content)")

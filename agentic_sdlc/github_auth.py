"""The token every GitHub call uses: the GitHub App's installation token.

The demo posts, pushes and merges as its GitHub App, so comments show the App as their author
instead of whoever set the demo up. An installation token lasts an hour; this mints one from the
App's private key, keeps it until five minutes before it expires, and mints the next.

``GITHUB_TOKEN`` (a PAT) still works when no App is configured, for a laptop without the App's
key. Everything then posts as the token's owner.
"""

from __future__ import annotations

import asyncio
import time
from datetime import datetime

import httpx
import jwt

from agentic_sdlc import config

API = "https://api.github.com"
REFRESH_BEFORE_EXPIRY = 300  # seconds

_lock = asyncio.Lock()
_token = ""
_expires_at = 0.0


def check_configured() -> None:
    """Fail at startup, not on the first GitHub call, when there are no credentials."""
    if config.GITHUB_APP_ID and not config.GITHUB_APP_PRIVATE_KEY:
        raise RuntimeError("GITHUB_APP_ID is set but GITHUB_APP_PRIVATE_KEY is missing")
    if not config.GITHUB_APP_ID and not config.GITHUB_TOKEN:
        raise RuntimeError("No GitHub credentials: set GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY (or GITHUB_TOKEN)")


async def token() -> str:
    if not config.GITHUB_APP_ID:
        return config.GITHUB_TOKEN
    global _token, _expires_at
    async with _lock:
        if time.time() < _expires_at - REFRESH_BEFORE_EXPIRY:
            return _token
        _token, _expires_at = await _mint()
        return _token


async def _mint() -> tuple[str, float]:
    now = int(time.time())
    # GitHub allows ten minutes at most; backdated a minute for clock drift.
    app_jwt = jwt.encode({"iat": now - 60, "exp": now + 540, "iss": config.GITHUB_APP_ID},
                         config.GITHUB_APP_PRIVATE_KEY, algorithm="RS256")
    headers = {"Authorization": f"Bearer {app_jwt}", "Accept": "application/vnd.github+json",
               "X-GitHub-Api-Version": "2022-11-28"}
    async with httpx.AsyncClient(base_url=API, timeout=30, headers=headers) as http:
        installation = await http.get(f"/repos/{config.GITHUB_SANDBOX_REPO}/installation")
        _raise_for(installation, f"find the GitHub App's installation on {config.GITHUB_SANDBOX_REPO}")
        response = await http.post(f"/app/installations/{installation.json()['id']}/access_tokens")
        _raise_for(response, "mint an installation token")
    body = response.json()
    return body["token"], datetime.fromisoformat(body["expires_at"].replace("Z", "+00:00")).timestamp()


def _raise_for(response: httpx.Response, doing: str) -> None:
    if response.status_code >= 400:
        raise RuntimeError(f"Couldn't {doing}: GitHub {response.status_code}: {response.text[:300]}")

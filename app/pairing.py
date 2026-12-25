"""Session-bound facade for Socrat Bot. Never accept a subject from the client."""

import base64
import hashlib
import hmac
import io
import json
import re
import time
import secrets
from pathlib import Path
from typing import Literal

import httpx
import qrcode
from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field

KEY = Path("/run/notify/pairing")
BOT = "http://socrat-bot.socrat-bot.svc.cluster.local:8080/internal/wishlists/account"


class Command(BaseModel):
    model_config = ConfigDict(extra="forbid")
    action: Literal["status", "connect", "cancel", "disconnect", "enable", "disable"]
    version: str = Field(default="", pattern=r"^([a-f0-9]{32})?$")


def execute(command, issuer, user):
    if not issuer:
        raise HTTPException(503)
    subject = hashlib.sha256(
        (issuer.rstrip("/") + "\0" + user["sub"]).encode()
    ).hexdigest()
    token = secrets.token_urlsafe(32) if command.action == "connect" else None
    body = json.dumps(
        dict(
            **command.model_dump(),
            subject=subject,
            digest=hashlib.sha256(token.encode()).hexdigest() if token else None,
            label=user["username"],
            sent=time.time_ns() // 1000000,
        )
    ).encode()
    try:
        key = KEY.read_bytes()
        if len(key) < 32:
            raise HTTPException(503)
        signature = hmac.digest(key, body, "sha256").hex()
        response = httpx.post(
            BOT,
            content=body,
            headers={
                "Content-Type": "application/json",
                "X-Wishlist-Signature": signature,
            },
            timeout=4,
            trust_env=False,
        )
        if response.status_code == 409:
            raise HTTPException(409)
        response.raise_for_status()
        data = response.json()
        result = {
            k: data[k] for k in ("version", "linked", "pending", "username", "enabled")
        }
        if token:
            bot = data["bot"]
            proof = hmac.digest(
                key, b"bot:" + body + b":" + bot.encode(), "sha256"
            ).hex()
            if not re.fullmatch(r"[A-Za-z0-9_]{5,32}", bot) or not hmac.compare_digest(
                proof, data["proof"]
            ):
                raise HTTPException(503)
            url = f"https://t.me/{bot}?start=wl_{token}"
            image = io.BytesIO()
            qrcode.make(url, box_size=6).save(image, format="PNG")
            result.update(url=url, qr=base64.b64encode(image.getvalue()).decode())
        return result
    except (OSError, httpx.HTTPError, ValueError, TypeError, KeyError):
        raise HTTPException(503) from None

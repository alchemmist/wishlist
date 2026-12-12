"""Stateless wishlist document and asset server."""
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import HTMLResponse
from fastapi.staticfiles import StaticFiles

from app.telemetry import PROPAGATOR, RequestTelemetry

ROOT = Path(__file__).resolve().parents[1]
DOCUMENT = (ROOT / "static" / "index.html").read_text()


def document_response():
    carrier = {}
    PROPAGATOR.inject(carrier)
    return HTMLResponse(DOCUMENT.replace('__DOCUMENT_TRACEPARENT__', carrier.get('traceparent', '')), headers={"Cache-Control": "no-store"})


def secure_response(response):
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Content-Security-Policy"] = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https: http: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
    return response


app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)


@app.middleware("http")
async def headers(request: Request, call_next):
    return secure_response(await call_next(request))


@app.get("/{username}")
def page(username: str):
    if username in {"login", "api", "media", "static"}:
        raise HTTPException(404)
    return document_response()


app.mount("/static", StaticFiles(directory=ROOT / "static"), name="static")


app.add_middleware(RequestTelemetry)

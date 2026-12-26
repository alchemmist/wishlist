import base64
import io
from starlette.datastructures import Headers
from app import mcp_access
from datetime import datetime, timezone
import html
import hashlib
import json
import logging
import os
import secrets
import sqlite3
from pathlib import Path
from typing import Annotated, Literal
from contextlib import asynccontextmanager
from uuid import UUID, uuid4
from urllib.parse import urlsplit, quote

import httpx
from fastapi import Depends, FastAPI, File, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, StringConstraints
from starlette.concurrency import run_in_threadpool
from starlette.background import BackgroundTask

from app.telemetry import PROPAGATOR, RequestTelemetry, start_metrics, PROVIDER, ingest_browser, accept_browser_batch, operation, measured, TRACER, OPERATIONS
import psycopg
from app.db import connect, guest, lookup, normalize, Postgres
from app.pg import close_pool
from app.storage import Store
from app.frontend import document_response, page, secure_response
from app.middleware import RequestBodyLimitMiddleware
from app import pairing
from app.notifications import enqueue, enabled
from authlib.integrations.starlette_client import OAuth
from authlib.integrations.base_client.errors import OAuthError
from joserfc.errors import JoseError

ROOT = Path(__file__).resolve().parents[1]
DATA = Path(os.environ.get("DATA_DIR", ROOT / "data"))
ISSUER = os.environ.get("OIDC_ISSUER", "").rstrip("/")
CLIENT_ID = os.environ.get("OIDC_CLIENT_ID", "")
CLIENT_SECRET = os.environ.get("OIDC_CLIENT_SECRET", "")
PUBLIC_URL = os.environ.get("PUBLIC_URL", "https://wishlist.alchemmist.xyz").rstrip("/")

SESSION_SECRET = os.environ.get("SESSION_SECRET", "")
if not SESSION_SECRET:
    if PUBLIC_URL.startswith("https://"):
        raise RuntimeError("SESSION_SECRET must be set for an HTTPS deployment")
    SESSION_SECRET = secrets.token_hex(32)

DATABASE_PATH = DATA / "wishlist.sqlite"

@asynccontextmanager
async def lifespan(app):
    logging.getLogger("uvicorn.access").disabled = True  # Sanitized, trace-correlated summaries replace raw URL/query logs.
    if os.getenv("WISHLIST_DATABASE_URL"):
        # Apply additive schema migrations before accepting any requests.
        def initialize_database():
            connect(DATABASE_PATH, initialize=True).close()
        await run_in_threadpool(initialize_database)
    metrics = start_metrics(DATABASE_PATH)
    try:
        yield
    finally:
        if metrics:
            await run_in_threadpool(metrics[0].shutdown)
            metrics[0].server_close()
        await run_in_threadpool(close_pool)
        await run_in_threadpool(PROVIDER.force_flush, 1000)

app = FastAPI(lifespan=lifespan)
# Initialize/migrate once, not on every request. Routes use isolated connections.
db = None if os.getenv("WISHLIST_DATABASE_URL") else connect(DATABASE_PATH)


def get_db():
    connection = connect(DATABASE_PATH, initialize=False)
    try:
        yield connection
        connection.commit()
    except Exception:
        connection.rollback()
        raise
    finally:
        connection.close()


logger = logging.getLogger(__name__)
store = Store(
    DATA,
    os.environ.get("S3_ENDPOINT", ""),
    os.environ.get("S3_BUCKET", "wishlist"),
    os.environ.get("S3_ACCESS_KEY", ""),
    os.environ.get("S3_SECRET_KEY", ""),
    os.environ.get("S3_PUBLIC_BASE", ""),
)


class ItemIn(BaseModel):
    request_id: UUID | None = None
    title: str = Field(max_length=120)
    description: str = Field(default="", max_length=400)
    price: str = Field(default="", max_length=40)
    links: list[Annotated[str, StringConstraints(max_length=2048)]] = Field(default_factory=list, max_length=20)


class NameIn(BaseModel):
    name: str = Field(max_length=60)


def get_account_db(request: Request):
    if request.session.get('sub'):
        yield from get_db()
    else:
        yield None


def session_user(request: Request, db):
    sub = request.session.get("sub")
    if not sub:
        return None
    return db.execute("SELECT * FROM users WHERE sub = ?", (sub,)).fetchone()


def require_owner(request: Request, owner_id: int, db):
    user = session_user(request, db)
    if not user:
        raise HTTPException(401, "Sign in required")
    if user["id"] != owner_id:
        raise HTTPException(403, "This is not your wishlist")
    return user


def links_of(item_id: int, db) -> list[str]:
    return [row["url"] for row in db.execute("SELECT url FROM links WHERE item_id = ? ORDER BY id", (item_id,))]


@measured("wishlist.photos")
def photos_of(item_id, db):
    return [{"id": row["id"], "url": store.url(row["image_key"]), "preview": store.preview_url(row["image_key"])} for row in
            db.execute("SELECT * FROM item_images WHERE item_id = ? ORDER BY position, id", (item_id,))]


def item_json(row, mine: bool, db, links=None, reserved=None, reserved_by=None, photos=None, can_release=None) -> dict:
    if reserved is None:
        reservation = db.execute("SELECT guests.name FROM reservations JOIN guests ON guests.id = reservations.guest_id WHERE item_id = ?", (row["id"],)).fetchone()
        reserved = bool(reservation)
        reserved_by = reservation["name"] if reservation else None
    return {
        "id": row["id"],
        "title": row["title"],
        **({"archived_at": row["archived_at"]} if mine and row["archived_at"] else {}),
        "description": row["description"],
        "price": row["price"],
        "image": store.url(row["image_key"]),
        "photos": photos_of(row["id"], db) if photos is None else photos,
        "links": links_of(row["id"], db) if links is None else links,
        "reserved": bool(reserved),
        **({"can_release": bool(can_release)} if can_release is not None else {}),
        **({"reserved_by": reserved_by} if mine and reserved else {}),
        "mine": mine,
    }


def safe_links(values: list[str]) -> list[str]:
    clean = []
    for value in values:
        value = value.strip()
        try:
            parsed = urlsplit(value)
            parsed.port  # Validate port syntax and range too.
            valid = (parsed.scheme in {"http", "https"} and parsed.hostname
                     and not parsed.username and not parsed.password
                     and not any(c.isspace() or ord(c) < 32 or c == "\\" for c in value))
        except ValueError:
            valid = False
        if not valid:
            raise HTTPException(422, "Links must be valid HTTP or HTTPS URLs")
        if value not in clean:
            clean.append(value)
    return clean


from starlette.middleware.sessions import SessionMiddleware

app.add_middleware(RequestBodyLimitMiddleware)
app.add_middleware(
    SessionMiddleware,
    secret_key=SESSION_SECRET,
    https_only=PUBLIC_URL.startswith("https://"),
    same_site="lax",
)


@app.exception_handler(HTTPException)
async def friendly_login_errors(request: Request, exc: HTTPException):
    if request.url.path.startswith("/login"):
        message = html.escape(str(exc.detail))
        return HTMLResponse(
            '<!doctype html><html lang="en"><meta charset="utf-8">'
            '<meta name="viewport" content="width=device-width,initial-scale=1">'
            '<title>Sign-in / Wishlist</title><link rel="stylesheet" href="/static/style.css">'
            f'<main><h1>Sign-in</h1><p role="alert">{message}</p>'
            '<p><a href="/login">Try signing in again</a> · <a href="/">Back to Wishlist</a></p></main></html>',
            status_code=exc.status_code,
        )
    return JSONResponse({"detail": exc.detail}, status_code=exc.status_code, headers=exc.headers)


@app.exception_handler(psycopg.OperationalError)
@app.exception_handler(sqlite3.OperationalError)
async def database_unavailable(request: Request, exc: sqlite3.OperationalError):
    logger.error("Database operation failed", exc_info=exc)
    response = await friendly_login_errors(request, HTTPException(503, "Database is temporarily unavailable. Please try again."))
    response.headers["Retry-After"] = "1"
    return response


@app.middleware("http")
async def security_headers(request: Request, call_next):
    if request.method not in {"GET", "HEAD", "OPTIONS"}:
        origin = request.headers.get("origin")
        if (origin and origin.rstrip("/") != PUBLIC_URL) or request.headers.get("sec-fetch-site") == "cross-site":
            return JSONResponse({"detail": "Cross-site requests are not allowed"}, status_code=403)
    response = await call_next(request)
    secure_response(response)
    if not request.url.path.startswith(("/static/", "/media/")):
        response.headers["Cache-Control"] = "no-store"
    return response


@app.get("/api/me")
def me(request: Request, db=Depends(get_account_db)):
    user = session_user(request, db)
    if not user:
        return {"user": None}
    result = {"user": {"username": user["username"], "name": user["display_name"], "avatar": user["avatar"]}}
    if enabled():
        result["user"]["notifications"] = True
    return result


@app.post("/api/telegram")
def telegram_settings(command: pairing.Command, request: Request):
    if not enabled():
        raise HTTPException(404)
    if request.headers.get("x-wishlist-settings") != "1":
        raise HTTPException(403)
    db = connect(DATABASE_PATH, initialize=False)
    try:
        user = dict(require_user(request, db))
    finally:
        db.rollback()
        db.close()
    return pairing.execute(command, ISSUER, user)


oauth = OAuth()
oauth.register(
    "authentik",
    client_id=CLIENT_ID,
    client_secret=CLIENT_SECRET,
    server_metadata_url=f"{ISSUER}/.well-known/openid-configuration",
    client_kwargs={
        "scope": "openid profile email", "code_challenge_method": "S256",
        # Allow a slow provider response without replaying a single-use authorization code.
        "timeout": httpx.Timeout(30.0, connect=15.0),
    },
)


def valid_username(value: str) -> bool:
    return (
        bool(value) and len(value) <= 150
        and not any(c.isspace() or ord(c) < 32 or c in "/\\?#%" for c in value)
        and value.casefold() not in {".", "..", "api", "login", "logout", "media", "static", "docs", "redoc", "openapi.json"}
    )


@app.get("/login")
async def login(request: Request):
    if not (ISSUER and CLIENT_ID and CLIENT_SECRET):
        raise HTTPException(503, "Sign-in is not configured")
    try:
        with operation("auth.redirect"):
            return await oauth.authentik.authorize_redirect(request, f"{PUBLIC_URL}/login/callback")
    except (httpx.HTTPError, OAuthError, ValueError, KeyError) as exc:
        logger.warning("Could not start OIDC login error_type=%s", type(exc).__name__)
        raise HTTPException(502, "Sign-in provider is unavailable. Please try again.")


@app.get("/login/callback")
async def callback(request: Request, db=Depends(get_db)):
    if not (ISSUER and CLIENT_ID and CLIENT_SECRET):
        raise HTTPException(503, "Sign-in is not configured")
    try:
        # Authlib checks state, PKCE, nonce, issuer, audience, expiry and JWT signature.
        with operation("auth.token_exchange"):
            token = await oauth.authentik.authorize_access_token(request)
        identity = token.get("userinfo")
        if not identity or not identity.get("sub"):
            raise ValueError("Missing verified ID token")
        metadata = await oauth.authentik.load_server_metadata()
        with operation("auth.userinfo"):
            info = await oauth.authentik.get(metadata["userinfo_endpoint"], token=token)
        info.raise_for_status()
        info = info.json()
        if not isinstance(info, dict):
            raise ValueError("Invalid userinfo response")
        if info.get("sub") != identity["sub"]:
            raise ValueError("Userinfo subject mismatch")
    except httpx.TimeoutException as exc:
        logger.warning("OIDC provider timed out (%s)", type(exc).__name__)
        raise HTTPException(503, "The sign-in provider took too long to respond. Please start sign-in again.")
    except (httpx.HTTPError, OAuthError, JoseError, ValueError, KeyError, TypeError) as exc:
        logger.warning("OIDC callback rejected (%s)", type(exc).__name__)
        raise HTTPException(400, "Sign-in failed. Please start sign-in again.")
    username = info.get("preferred_username") or info.get("nickname") or ""
    username = username.strip() if isinstance(username, str) else ""
    if not valid_username(username):
        raise HTTPException(400, "Sign-in provider returned an invalid username")
    def save_identity():
        try:
            fields = ['sub','username','display_name','avatar']
            values = [info['sub'], username, info.get('name') if isinstance(info.get('name'), str) else username, safe_avatar(info.get('picture') or info.get('avatar') or '')]
            if isinstance(db, Postgres):
                fields.append('username_key')
                values.append(normalize(username))
            db.execute(f"INSERT INTO users({','.join(fields)}) VALUES ({','.join('?' for _ in fields)}) "
                       + 'ON CONFLICT(sub) DO UPDATE SET ' + ','.join(f'{f}=excluded.{f}' for f in fields[1:]), values)
            db.commit()
        except (sqlite3.IntegrityError, psycopg.IntegrityError):
            db.rollback()
            raise HTTPException(409, "This username already belongs to another account")
    await run_in_threadpool(save_identity)
    request.session.clear()
    request.session["sub"] = info["sub"]
    return RedirectResponse(f"/{quote(username, safe='')}", status_code=303)


def safe_avatar(value):
    if isinstance(value, str) and value.startswith(("https://", "http://")):
        return value
    return ""


@app.post("/logout")
def logout(request: Request):
    request.session.clear()
    return RedirectResponse("/", status_code=303)


def wishlist_sections(items, mine):
    if not mine:
        return {"items": items}
    active = [item for item in items if not item.get("archived_at")]
    archived = [item for item in items if item.get("archived_at")]
    archived.sort(key=lambda item: item["archived_at"], reverse=True)
    return {"items": active, "archived": archived}


@app.get("/api/wishlists/{username}")
def wishlist(username: str, request: Request, db=Depends(get_db)):
    if isinstance(db, Postgres):
        # One snapshot and one round trip, including empty lists. Independent
        # aggregates avoid multiplying links by photos in the result set.
        with operation("wishlist.snapshot"):
            rows = db.execute("""SELECT u.username, u.display_name, u.avatar, v.id = u.id AS mine, v.id IS NOT NULL AND v.id <> u.id AS can_save,
                EXISTS (SELECT 1 FROM saved_wishlists WHERE user_id=v.id AND owner_id=u.id) AS saved,
                i.id, i.archived_at, i.title, i.description, i.price, i.image_key, g.name AS reserved_by,
                CASE WHEN v.id IS NOT NULL AND v.id <> u.id THEN COALESCE(g.name_key=v.username_key, false) END AS can_release,
                ARRAY(SELECT url FROM links WHERE item_id=i.id ORDER BY id) AS urls,
                ARRAY(SELECT ARRAY[id,image_key] FROM item_images WHERE item_id=i.id ORDER BY position,id) AS images
                FROM users u LEFT JOIN users v ON v.sub=? LEFT JOIN items i ON i.owner_id=u.id AND (i.archived_at IS NULL OR v.id=u.id)
                LEFT JOIN reservations r ON r.item_id=i.id LEFT JOIN guests g ON g.id=r.guest_id
                WHERE u.username_key=? ORDER BY i.position,i.id""", (request.session.get('sub'), normalize(username))).fetchall()
        if not rows:
            raise HTTPException(404, "No wishlist")
        owner = rows[0]; mine = bool(owner['mine'])
        with operation("wishlist.build_response"):
            return {"owner": {"username": owner['username'], "name": owner['display_name'], "avatar": owner['avatar']},
                    "mine": mine, "can_save": owner["can_save"], "saved": owner["saved"], **wishlist_sections([item_json(row, mine, db, row['urls'], row['reserved_by'] is not None,
                        row['reserved_by'], [{"id": pid, "url": store.url(key), "preview": store.preview_url(key)}
                                             for pid, key in row['images']], can_release=row['can_release']) for row in rows if row['id'] is not None], mine)}
    with operation("wishlist.owner"):
        owner = lookup(db, 'users', username)
        if not owner:
            raise HTTPException(404, "No wishlist")
    with operation("wishlist.viewer"):
        viewer = session_user(request, db)
        mine = bool(viewer and viewer["id"] == owner["id"])
    with operation("wishlist.items"):
        rows = db.execute("SELECT items.*, guests.name AS reserved_by FROM items LEFT JOIN reservations ON reservations.item_id = items.id LEFT JOIN guests ON guests.id = reservations.guest_id WHERE items.owner_id = ? AND (items.archived_at IS NULL OR ?) ORDER BY items.position, items.id", (owner["id"], mine)).fetchall()
    with operation("wishlist.links"):
        item_links = {}
        for link in db.execute("SELECT links.item_id, links.url FROM links JOIN items ON items.id = links.item_id WHERE items.owner_id = ? ORDER BY links.id", (owner["id"],)):
            item_links.setdefault(link["item_id"], []).append(link["url"])
    with operation("wishlist.build_response"):
        return {
            "owner": {"username": owner["username"], "name": owner["display_name"], "avatar": owner["avatar"]},
            "mine": mine,
            "can_save": bool(viewer and not mine),
            "saved": bool(viewer and db.execute("SELECT 1 FROM saved_wishlists WHERE user_id = ? AND owner_id = ?", (viewer["id"], owner["id"])).fetchone()),
            **wishlist_sections([item_json(row, mine, db, item_links.get(row["id"], []), row["reserved_by"] is not None, row["reserved_by"],
                can_release=(normalize(row["reserved_by"] or "") == normalize(viewer["username"])) if viewer and not mine else None) for row in rows], mine),
        }


def require_user(request: Request, db):
    user = session_user(request, db)
    if not user:
        raise HTTPException(401, "Sign in required")
    return user


@app.get("/api/saved-wishlists")
def saved_wishlists(request: Request, db=Depends(get_db)):
    user = require_user(request, db)
    rows = db.execute("""SELECT users.username, users.display_name AS name
        FROM saved_wishlists JOIN users ON users.id = saved_wishlists.owner_id
        WHERE saved_wishlists.user_id = ? ORDER BY users.username, users.id""", (user["id"],))
    return {"wishlists": [dict(row) for row in rows]}


@app.put("/api/saved-wishlists/{username}")
def save_wishlist(username: str, request: Request, db=Depends(get_db)):
    user = require_user(request, db)
    owner = lookup(db, 'users', username)
    if not owner:
        raise HTTPException(404, "No wishlist")
    if user["id"] == owner["id"]:
        raise HTTPException(400, "Your wishlist is already available in your account")
    saved = db.execute("INSERT INTO saved_wishlists(user_id, owner_id) VALUES (?, ?) ON CONFLICT(user_id, owner_id) DO NOTHING", (user["id"], owner["id"]))
    if saved.rowcount and enabled():
        enqueue(db, user["id"], owner["id"])
    db.commit()
    return {"saved": True}


@app.delete("/api/saved-wishlists/{username}")
def unsave_wishlist(username: str, request: Request, db=Depends(get_db)):
    user = require_user(request, db)
    owner = lookup(db, 'users', username)
    if owner:
        db.execute("DELETE FROM saved_wishlists WHERE user_id = ? AND owner_id = ?", (user["id"], owner["id"]))
    db.commit()
    return {"saved": False}


class GiftOrder(BaseModel):
    previous: list[int]
    ids: list[int]


@app.put("/api/wishlists/{username}/order")
def reorder_gifts(username: str, body: GiftOrder, request: Request, db=Depends(get_db)):
    db.execute("BEGIN IMMEDIATE")
    owner = lookup(db, 'users', username)
    if not owner:
        raise HTTPException(404, "No wishlist")
    require_owner(request, owner['id'], db)
    current = [r['id'] for r in db.execute('SELECT id FROM items WHERE owner_id=? AND archived_at IS NULL ORDER BY position,id', (owner['id'],))]
    if current != body.previous:
        raise HTTPException(409, "Wishlist changed")
    if sorted(current) != sorted(body.ids):
        raise HTTPException(422, "Expected each gift exactly once")
    source = ("SELECT value::bigint AS id, ordinality AS pos FROM json_array_elements_text(?::json) WITH ORDINALITY"
              if isinstance(db, Postgres) else "SELECT value AS id, key + 1 AS pos FROM json_each(?)")
    db.execute(f"UPDATE items SET position=ordering.pos FROM ({source}) AS ordering WHERE items.id=ordering.id AND owner_id=?",
               (json.dumps(body.ids), owner['id']))
    db.commit()
    return {"saved": True}


@app.post("/api/wishlists/{username}/items")
def add_item(username: str, body: ItemIn, request: Request, db=Depends(get_db)):
    owner = lookup(db, 'users', username)
    if not owner:
        raise HTTPException(404, "No wishlist")
    user = require_owner(request, owner["id"], db)
    urls = safe_links(body.links)
    title = body.title.strip()
    if not title:
        raise HTTPException(400, "Title is required")
    cursor = db.execute(
        """INSERT INTO items(owner_id, title, description, price, position, creation_key)
           VALUES (?, ?, ?, ?, (SELECT COALESCE(MAX(position),0)+1 FROM items WHERE owner_id = ?), ?)
           ON CONFLICT(owner_id, creation_key) DO NOTHING
           RETURNING id""",
        (user["id"], title, body.description.strip(), body.price.strip(), user["id"], str(body.request_id) if body.request_id else None),
    )
    inserted = cursor.fetchone()
    cursor.close()
    if inserted is None:
        item_id = db.execute("""UPDATE items SET title=?, description=?, price=?
            WHERE owner_id=? AND creation_key=? RETURNING id""",
            (title, body.description.strip(), body.price.strip(), user["id"], str(body.request_id))).fetchone()["id"]
    else:
        item_id = inserted["id"]
        if enabled():
            followers = db.execute("SELECT user_id FROM saved_wishlists WHERE owner_id=?", (user["id"],))
            for follower in followers:
                enqueue(db, follower["user_id"], user["id"], item_id)
    db.execute("DELETE FROM links WHERE item_id = ?", (item_id,))
    for url in urls:
        db.execute("INSERT INTO links(item_id, url) VALUES (?, ?)", (item_id, url))
    row = db.execute("SELECT * FROM items WHERE id = ?", (item_id,)).fetchone()
    result = item_json(row, True, db)
    db.commit()
    return result


@app.patch("/api/items/{item_id}")
@measured("item.update")
def edit_item(item_id: int, body: ItemIn, request: Request, db=Depends(get_db)):
    db.execute("BEGIN IMMEDIATE")
    row = db.execute("SELECT items.*, users.username FROM items JOIN users ON users.id = items.owner_id WHERE items.id = ?", (item_id,)).fetchone()
    if not row:
        raise HTTPException(404, "Missing item")
    require_owner(request, row["owner_id"], db)
    urls = safe_links(body.links)
    title = body.title.strip()
    if not title:
        raise HTTPException(400, "Title is required")
    db.execute("UPDATE items SET title = ?, description = ?, price = ? WHERE id = ?", (title, body.description.strip(), body.price.strip(), item_id))
    db.execute("DELETE FROM links WHERE item_id = ?", (item_id,))
    for url in urls:
        db.execute("INSERT INTO links(item_id, url) VALUES (?, ?)", (item_id, url))
    updated = db.execute("SELECT * FROM items WHERE id = ?", (item_id,)).fetchone()
    result = item_json(updated, True, db)
    db.commit()
    return result


@app.post("/api/items/{item_id}/image")
def upload(item_id: int, request: Request, file: UploadFile = File(...), db=Depends(get_db)):
    row = db.execute("SELECT items.*, users.username FROM items JOIN users ON users.id = items.owner_id WHERE items.id = ?", (item_id,)).fetchone()
    if not row:
        raise HTTPException(404, "Missing item")
    require_owner(request, row["owner_id"], db)
    if file.size == 0:
        raise HTTPException(400, "Choose a non-empty image")
    try:
        key = store.put_file(str(row["owner_id"]), file.file, file.content_type or "application/octet-stream")
    except ValueError as exc:
        raise HTTPException(415, str(exc))
    except Exception:
        raise HTTPException(503, "Photo storage is unavailable")
    def attach_image():
        try:
            db.execute("BEGIN IMMEDIATE")
            previous = db.execute("SELECT image_key FROM items WHERE id = ?", (item_id,)).fetchone()
            if not previous:
                raise HTTPException(404, "Missing item")
            obsolete = db.execute("SELECT image_key FROM item_images WHERE item_id = ?", (item_id,)).fetchall()
            db.execute("DELETE FROM item_images WHERE item_id = ?", (item_id,))
            db.execute("INSERT INTO item_images(id, item_id, image_key) VALUES (?, ?, ?)", (str(uuid4()), item_id, key))
            db.execute("UPDATE items SET image_key = ? WHERE id = ?", (key, item_id))
            db.commit()
        except Exception:
            db.rollback()
            store.delete(key)
            raise
        for photo in obsolete:
            store.delete(photo["image_key"])
    attach_image()
    return {"image": store.url(key)}


@app.delete("/api/items/{item_id}")
def delete_item(item_id: int, request: Request, db=Depends(get_db)):
    db.execute("BEGIN IMMEDIATE")
    row = db.execute("SELECT * FROM items WHERE id = ?", (item_id,)).fetchone()
    if not row:
        raise HTTPException(404, "Missing item")
    require_owner(request, row["owner_id"], db)
    obsolete = db.execute("SELECT image_key FROM item_images WHERE item_id = ?", (item_id,)).fetchall()
    db.execute("DELETE FROM items WHERE id = ?", (item_id,))
    db.commit()
    for photo in obsolete:
        store.delete(photo["image_key"])
    return Response(status_code=204)


@app.delete("/api/items/{item_id}/image")
def delete_image(item_id: int, request: Request, db=Depends(get_db)):
    db.execute("BEGIN IMMEDIATE")
    row = db.execute("SELECT * FROM items WHERE id = ?", (item_id,)).fetchone()
    if not row:
        raise HTTPException(404, "Missing item")
    require_owner(request, row["owner_id"], db)
    obsolete = db.execute("SELECT image_key FROM item_images WHERE item_id = ?", (item_id,)).fetchall()
    db.execute("DELETE FROM item_images WHERE item_id = ?", (item_id,))
    db.execute("UPDATE items SET image_key = NULL WHERE id = ?", (item_id,))
    db.commit()
    for photo in obsolete:
        store.delete(photo["image_key"])
    return {"image": None}


class PhotoOrder(BaseModel):
    ids: list[Annotated[str, StringConstraints(max_length=80)]]


def owned_item(item_id, request, db):
    row = db.execute("SELECT * FROM items WHERE id = ?", (item_id,)).fetchone()
    if not row:
        raise HTTPException(404, "Missing item")
    require_owner(request, row["owner_id"], db)
    return row


@app.put("/api/items/{item_id}/archived")
@app.delete("/api/items/{item_id}/archived")
def set_archived(item_id: int, request: Request, db=Depends(get_db)):
    db.execute("BEGIN IMMEDIATE")
    row = owned_item(item_id, request, db)
    timestamp = row["archived_at"]
    if request.method == "PUT" and timestamp is None:
        timestamp = datetime.now(timezone.utc).isoformat(timespec="microseconds")
        db.execute("DELETE FROM reservations WHERE item_id = ?", (item_id,))
        db.execute("UPDATE items SET archived_at = ? WHERE id = ?", (timestamp, item_id))
    elif request.method == "DELETE" and timestamp is not None:
        timestamp = None
        db.execute("""UPDATE items SET archived_at = NULL, position = (
            SELECT COALESCE(MAX(position), 0) + 1 FROM items WHERE owner_id = ? AND archived_at IS NULL
        ) WHERE id = ?""", (row["owner_id"], item_id))
    db.commit()
    return {"archived_at": timestamp}


@app.put("/api/items/{item_id}/images/{photo_id}")
def add_photo(item_id: int, photo_id: UUID, request: Request, file: UploadFile = File(...), db=Depends(get_db)):
    row = owned_item(item_id, request, db)
    photo_id = str(photo_id)
    existing = db.execute("SELECT * FROM item_images WHERE id = ?", (photo_id,)).fetchone()
    if existing:
        if existing["item_id"] != item_id:
            raise HTTPException(409, "Photo identifier already in use")
        return {"id": photo_id, "url": store.url(existing["image_key"]), "preview": store.preview_url(existing["image_key"])}
    if file.size == 0:
        raise HTTPException(400, "Choose a non-empty image")
    try:
        key = store.put_file(str(row["owner_id"]), file.file, file.content_type or "application/octet-stream")
    except ValueError as exc:
        raise HTTPException(415, str(exc))
    except Exception:
        raise HTTPException(503, "Photo storage is unavailable")
    try:
        db.execute("BEGIN IMMEDIATE")
        owned_item(item_id, request, db)
        existing = db.execute("SELECT * FROM item_images WHERE id = ?", (photo_id,)).fetchone()
        if existing:
            if existing["item_id"] != item_id:
                raise HTTPException(409, "Photo identifier already in use")
            db.rollback()
            store.delete(key)
            return {"id": photo_id, "url": store.url(existing["image_key"]), "preview": store.preview_url(existing["image_key"])}
        count = db.execute("SELECT COUNT(*) FROM item_images WHERE item_id = ?", (item_id,)).fetchone()[0]
        position = db.execute("SELECT COALESCE(MAX(position), -1) + 1 FROM item_images WHERE item_id = ?", (item_id,)).fetchone()[0]
        db.execute("INSERT INTO item_images VALUES (?, ?, ?, ?)", (photo_id, item_id, key, position))
        if not count:
            db.execute("UPDATE items SET image_key = ? WHERE id = ?", (key, item_id))
        db.commit()
    except Exception:
        db.rollback()
        store.delete(key)
        raise
    return {"id": photo_id, "url": store.url(key), "preview": store.preview_url(key)}


@app.patch("/api/items/{item_id}/images")
@measured("gallery.update")
def save_photos(item_id: int, body: PhotoOrder, request: Request, db=Depends(get_db)):
    db.execute("BEGIN IMMEDIATE")
    owned_item(item_id, request, db)
    photos = {row["id"]: row["image_key"] for row in db.execute("SELECT * FROM item_images WHERE item_id = ?", (item_id,))}
    if len(set(body.ids)) != len(body.ids) or any(photo_id not in photos for photo_id in body.ids):
        raise HTTPException(422, "Invalid photo order")
    removed = set(photos) - set(body.ids)
    for photo_id in removed:
        db.execute("DELETE FROM item_images WHERE id = ? AND item_id = ?", (photo_id, item_id))
    for position, photo_id in enumerate(body.ids):
        db.execute("UPDATE item_images SET position = ? WHERE id = ? AND item_id = ?", (position, photo_id, item_id))
    db.execute("UPDATE items SET image_key = ? WHERE id = ?", (photos[body.ids[0]] if body.ids else None, item_id))
    result = photos_of(item_id, db)
    db.commit()
    for photo_id in removed:
        store.delete(photos[photo_id])
    return {"photos": result}


@measured("reservation.actor")
def reservation_name(request: Request, body: NameIn | None, db, item_id: int):
    item = db.execute("SELECT owner_id FROM items WHERE id = ? AND archived_at IS NULL", (item_id,)).fetchone()
    if not item:
        raise HTTPException(404, "Missing item")
    user = session_user(request, db)
    if user:
        if user["id"] == item["owner_id"]:
            raise HTTPException(403, "Owners cannot change reservations on their own wishlist")
        return user["username"]
    if body is None:
        raise HTTPException(422, "Enter a name")
    return body.name


def postgres_reservation(db, item_id, sub, body, reserve):
    # Keep the existing transaction-wide writer ordering, once per mutation.
    with operation("reservation.acquire_lock"):
        db.execute("BEGIN IMMEDIATE")
    with operation("reservation.actor"):
        actor = db.execute("""SELECT i.owner_id, u.id, u.username FROM items i
            LEFT JOIN users u ON u.sub=? WHERE i.id=? AND i.archived_at IS NULL""", (sub, item_id)).fetchone()
        if not actor:
            raise HTTPException(404, "Missing item")
        if actor['id'] == actor['owner_id']:
            raise HTTPException(403, "Owners cannot change reservations on their own wishlist")
        if not actor['id'] and body is None:
            raise HTTPException(422, "Enter a name")
        name = " ".join((actor['username'] if actor['id'] else body.name).split())
    with operation("reservation.write"):
        if reserve:
            if not name:
                raise HTTPException(400, "Enter a name")
            row = db.execute("""WITH person AS (
                INSERT INTO guests(name,name_key) VALUES (?,?) ON CONFLICT(name_key)
                DO UPDATE SET name=guests.name RETURNING id,name), booked AS (
                INSERT INTO reservations(item_id,guest_id) SELECT ?,id FROM person
                ON CONFLICT(item_id) DO UPDATE SET guest_id=excluded.guest_id
                WHERE reservations.guest_id=excluded.guest_id RETURNING guest_id)
                SELECT name FROM person JOIN booked ON booked.guest_id=person.id""",
                (name, normalize(name), item_id)).fetchone()
            if not row:
                raise HTTPException(409, "Already reserved")
            result = {"reserved": True, "name": row['name']}
        else:
            row = db.execute("""WITH removed AS (DELETE FROM reservations r USING guests g
                WHERE r.item_id=? AND r.guest_id=g.id AND g.name_key=? RETURNING r.item_id)
                SELECT item_id FROM removed""", (item_id, normalize(name))).fetchone()
            if not row:
                raise HTTPException(403, "Name does not match")
            result = {"reserved": False}
    db.commit()
    return result


@app.post("/api/items/{item_id}/reserve")
def reserve(item_id: int, request: Request, body: NameIn | None = None, db=Depends(get_db)):
    if isinstance(db, Postgres):
        return postgres_reservation(db, item_id, request.session.get("sub"), body, True)
    # Serialize the read/insert decision across connections and processes.
    with operation("reservation.acquire_lock"):
        db.execute("BEGIN IMMEDIATE")
    try:
        person = guest(db, reservation_name(request, body, db, item_id))
    except ValueError:
        raise HTTPException(400, "Enter a name")
    with operation("reservation.read"):
        current = db.execute("SELECT guest_id FROM reservations WHERE item_id = ?", (item_id,)).fetchone()
    if current and current["guest_id"] != person["id"]:
        raise HTTPException(409, "Already reserved")
    if not current:
        with operation("reservation.write"):
            db.execute("INSERT INTO reservations(item_id, guest_id) VALUES (?, ?)", (item_id, person["id"]))
    db.commit()
    return {"reserved": True, "name": person["name"]}


@app.post("/api/items/{item_id}/release")
def release(item_id: int, request: Request, body: NameIn | None = None, db=Depends(get_db)):
    if isinstance(db, Postgres):
        return postgres_reservation(db, item_id, request.session.get("sub"), body, False)
    with operation("reservation.acquire_lock"):
        db.execute("BEGIN IMMEDIATE")
    cleaned = " ".join(reservation_name(request, body, db, item_id).split())
    person = lookup(db, 'guests', cleaned)
    with operation("reservation.read"):
        current = db.execute("SELECT guest_id FROM reservations WHERE item_id = ?", (item_id,)).fetchone()
    if not person or not current or current["guest_id"] != person["id"]:
        raise HTTPException(403, "Name does not match")
    with operation("reservation.write"):
        db.execute("DELETE FROM reservations WHERE item_id = ? AND guest_id = ?", (item_id, person["id"]))
    db.commit()
    return {"reserved": False}


@app.get("/media/{key:path}")
def media(key: str, request: Request, preview: bool = False):
    if not store._safe_key(key) or key.startswith('_previews/'):
        raise HTTPException(404)
    try:
        path = store.media_file(key, preview)
    except Exception:
        logger.warning("Photo preparation failed")
        raise HTTPException(503, "Photo is temporarily unavailable", headers={"Cache-Control": "no-store", "Retry-After": "2"})
    if path is None:
        raise HTTPException(404)
    variant = 'preview-v2:' if preview and store.optimizer else 'master:'
    etag = '"' + hashlib.sha256((variant + key).encode()).hexdigest() + '"'
    headers = {"X-Content-Type-Options": "nosniff", "Cache-Control": "public, max-age=31536000, immutable", "ETag": etag}
    if etag in request.headers.get('if-none-match', '').split(', ') or request.headers.get('if-none-match') == '*':
        return Response(status_code=304, headers=headers)
    return FileResponse(path, media_type='image/webp' if preview and store.optimizer else store.content_type(key), headers=headers)


@app.get("/")
def root(request: Request, db=Depends(get_account_db)):
    user = session_user(request, db)
    if user:
        return RedirectResponse(f"/{quote(user['username'], safe='')}")
    return document_response()


app.get("/{username}")(page)
app.mount("/static", StaticFiles(directory=ROOT / "static"), name="static")


class BrowserSpan(BaseModel):
    model_config = {"extra": "forbid"}
    name: Literal['browser.save','browser.fetch','browser.upload','browser.render','browser.wishlist.load','browser.wishlist.json','browser.reservation','browser.account.wait','browser.page','browser.resource','browser.image.load','browser.image.decode']
    trace_id: str = Field(pattern=r'^[0-9a-f]{32}$')
    span_id: str = Field(pattern=r'^[0-9a-f]{16}$')
    parent_id: str | None = Field(default=None, pattern=r'^[0-9a-f]{16}$')
    link_trace_id: str | None = Field(default=None, pattern=r'^[0-9a-f]{32}$')
    link_span_id: str | None = Field(default=None, pattern=r'^[0-9a-f]{16}$')
    start_ms: float = Field(ge=0, allow_inf_nan=False)
    end_ms: float = Field(ge=0, allow_inf_nan=False)
    route: Literal['/','/{username}','/api/me','/api/wishlists/{username}','/api/wishlists/{username}/items','/api/items/{item_id}','/api/items/{item_id}/images','/api/items/{item_id}/images/{photo_id}','/api/items/{item_id}/reserve','/api/items/{item_id}/release','/media/{key}','/static/{path}','/other'] = '/other'
    method: Literal['GET','POST','PUT','PATCH','DELETE','HEAD','OTHER'] = 'OTHER'
    status: int = Field(default=0, ge=0, le=599)
    error: bool = False

class BrowserBatch(BaseModel):
    model_config = {"extra": "forbid"}
    spans: list[BrowserSpan] = Field(max_length=32)

@app.post('/api/telemetry/traces', status_code=204)
def browser_traces(body: BrowserBatch):
    if not accept_browser_batch(): raise HTTPException(429, 'Telemetry budget exceeded')
    ingest_browser(body.spans)
    return Response(status_code=204)

app.add_middleware(RequestTelemetry)


def settings_user(request: Request, db=Depends(get_db)):
    user = require_user(request, db)
    if request.headers.get('x-wishlist-settings') != '1':
        raise HTTPException(403, 'Use account settings')
    return user


@app.get('/api/mcp/tokens')
def list_tokens(user=Depends(settings_user), db=Depends(get_db)):
    rows = db.execute('SELECT id,label,expires FROM mcp_tokens WHERE user_id=? ORDER BY expires DESC', (user['id'],))
    return {'tokens': [dict(row) for row in rows]}


@app.post('/api/mcp/tokens', status_code=201)
def create_token(spec: mcp_access.TokenSpec, user=Depends(settings_user), db=Depends(get_db)):
    return mcp_access.issue(spec, user, db)


@app.delete('/api/mcp/tokens/{token_id}', status_code=204)
def revoke_token(token_id: str, user=Depends(settings_user), db=Depends(get_db)):
    db.execute('DELETE FROM mcp_tokens WHERE user_id=? AND id=?', (user['id'], token_id))


class Empty(BaseModel):
    pass


class Target(BaseModel):
    username: str = Field(min_length=1, max_length=128)


class Wish(BaseModel):
    item_id: int = Field(gt=0, le=2**63 - 1)


class ReplaceWish(ItemIn, Wish):
    pass


class Gallery(PhotoOrder, Wish):
    pass


class Photo(Wish):
    photo_id: UUID = Field(default_factory=uuid4)
    content_type: Literal['image/png', 'image/jpeg', 'image/webp', 'image/gif']
    data: str


def upload_inline(args, request, db, username):
    try:
        raw = base64.b64decode(args.data, validate=True)
    except ValueError:
        raise HTTPException(400, 'Expected base64 image data')
    with io.BytesIO(raw) as stream:
        file = UploadFile(stream, size=len(raw), headers=Headers({'content-type': args.content_type}))
        return add_photo(args.item_id, args.photo_id, request, file, db)


def remove_wish(args, request, db, username):
    delete_item(args.item_id, request, db)
    return {'deleted': args.item_id}


def archive_action(method):
    def run(args, request, db, username):
        request.scope['method'] = method
        return set_archived(args.item_id, request, db)
    return run


MCP_TOOLS = {
    'my_wishlist': ('Read your wishes, archive, gallery URLs and reservation status.', Empty,
                    lambda a, r, db, u: wishlist(u, r, db)),
    'get_wishlist': ('Read a wishlist by username.', Target, lambda a, r, db, u: wishlist(a.username, r, db)),
    'saved_wishlists': ('List your saved wishlists.', Empty, lambda a, r, db, u: saved_wishlists(r, db)),
    'save_wishlist': ('Follow a wishlist.', Target, lambda a, r, db, u: save_wishlist(a.username, r, db)),
    'unsave_wishlist': ('Unfollow a wishlist.', Target, lambda a, r, db, u: unsave_wishlist(a.username, r, db)),
    'add_item': ('Create a wish. Reuse request_id only for retries.', ItemIn, lambda a, r, db, u: add_item(u, a, r, db)),
    'edit_item': ('Replace title, price, description and links. Omitted optional fields are cleared.', ReplaceWish,
                  lambda a, r, db, u: edit_item(a.item_id, a, r, db)),
    'delete_item': ('Permanently delete a wish and its photos.', Wish, remove_wish),
    'archive_item': ('Mark fulfilled and cancel any reservation.', Wish, archive_action('PUT')),
    'restore_item': ('Restore a fulfilled wish.', Wish, archive_action('DELETE')),
    'reorder_items': ('Supply previous and desired IDs of all active wishes in order.', GiftOrder,
                      lambda a, r, db, u: reorder_gifts(u, a, r, db)),
    'add_photo': ('Append an image as raw base64 without a data URL prefix. Reuse photo_id for retries.', Photo, upload_inline),
    'set_photos': ('Set ordered photo IDs. First is cover. Omitted photos are deleted.', Gallery,
                   lambda a, r, db, u: save_photos(a.item_id, a, r, db)),
    'reserve': ('Reserve another wishlist item as yourself.', Wish, lambda a, r, db, u: reserve(a.item_id, r, db=db)),
    'release': ('Release your reservation.', Wish, lambda a, r, db, u: release(a.item_id, r, db=db)),
}


@app.post('/api/mcp')
async def mcp(request: Request):
    return await mcp_access.transport(request, get_db, MCP_TOOLS)

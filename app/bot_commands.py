"""Wishlist's durable side of the bot-wishlist v1 contract. No broker I/O here."""

import hmac
import json
import logging
import os
import re
import time
from datetime import UTC, datetime
from uuid import UUID, uuid4

from app.notifications import now, transaction

PAIR = "wishlistPair"
NOTIFY = "wishlistNotify"
LIMIT = 262144
PAIR_MS = 4000
DAY = 86400_000
REPLAY_MS = 23 * 3600_000
NOTIFY_OUTCOMES = ("sent", "skipped", "initialized", "duplicate")
ERRORS = {
    400: ("invalid_request",),
    401: ("unauthorized",),
    403: ("forbidden",),
    404: ("not_found",),
    409: ("conflict",),
    410: ("expired", "result_expired"),
    413: ("result_too_large",),
    422: ("invalid_request",),
    503: ("exhausted", "uncertain"),
}
log = logging.getLogger("wishlist.worker")


def transport():
    mode = os.getenv("WISHLIST_BOT_TRANSPORT", "http")
    if mode not in ("http", "amqp", "drain"):
        raise ValueError("invalid bot transport")
    return mode


def encode(value):
    return json.dumps(
        value,
        ensure_ascii=False,
        sort_keys=True,
        allow_nan=False,
        separators=(",", ":"),
    )


def sign(payload, key):
    if len(key) < 32:
        raise ValueError("invalid signing key")
    raw = encode(payload).encode()
    return raw, hmac.digest(key, raw, "sha256").hex()


def timestamp(ms):
    return datetime.fromtimestamp(ms / 1000, UTC).isoformat(timespec="milliseconds")


def store(db, issued, raw, signature, event=None):
    # Use the original random event UUID across restores. Pair requests are
    # independent user actions, never keyed by an identity or challenge.
    command_id = str(UUID(event)) if event else str(uuid4())
    op = NOTIFY if event else PAIR
    wire = encode(
        {
            "v": 1,
            "id": command_id,
            "op": op,
            "issued_at": timestamp(issued),
            "expires_at": timestamp(issued + (50_000 if event else PAIR_MS)),
            "payload": {"body": {"raw": raw.decode(), "signature": signature}},
        }
    )
    if len(wire.encode()) > LIMIT:
        raise ValueError("oversized command")
    db.execute(
        """INSERT INTO wishlist_bot_commands(id,op,event_id,issued,wire,due)
           VALUES (?,?,?,?,?,?)""",
        (command_id, op, event, issued, wire, issued),
    )
    return command_id


def request_pair(issued, raw, signature):
    # Only the originating request knows the plaintext challenge and can use
    # this short-lived reply. Never hold a connection during a wait.
    deadline = time.monotonic() + PAIR_MS / 1000
    with transaction(True) as db:
        command_id = store(db, issued, raw, signature)
    while time.monotonic() < deadline and now() < issued + PAIR_MS:
        with transaction() as db:
            row = db.execute(
                "SELECT outcome,reply FROM wishlist_bot_commands WHERE id=?",
                (command_id,),
            ).fetchone()
            if row and row["outcome"]:
                if row["reply"]:
                    db.execute(
                        "UPDATE wishlist_bot_commands SET reply=NULL WHERE id=?",
                        (command_id,),
                    )
                if time.monotonic() < deadline and now() < issued + PAIR_MS:
                    data = json.loads(row["reply"]) if row["reply"] else None
                    return row["outcome"], data
                break
        time.sleep(0.1)
    # If the worker was offline, cancel only a provably unclaimed command.
    # Otherwise preserve the exact bytes for receipt recovery.
    with transaction(True) as db:
        db.execute(
            """UPDATE wishlist_bot_commands SET outcome='unsubmitted',wire=NULL
               WHERE id=? AND attempts=0 AND outcome IS NULL""",
            (command_id,),
        )
    return "timeout", None


def claim():
    """Lease before publishing, so a failed confirm also gets the same replay."""
    with transaction() as db:
        ready = db.execute(
            """SELECT id FROM wishlist_bot_commands WHERE outcome IS NULL AND due<=? AND issued>?
               ORDER BY CASE WHEN op=? AND attempts=0 THEN 0 ELSE 1 END,due LIMIT 1""",
            (now(), now() - REPLAY_MS, PAIR),
        ).fetchone()
    if not ready:
        return None
    with transaction(True) as db:
        current = now()
        row = db.execute(
            "SELECT * FROM wishlist_bot_commands WHERE id=? AND outcome IS NULL AND due<=?",
            (ready["id"], current),
        ).fetchone()
        if not row:
            return None
        age = current - row["issued"]
        if age >= REPLAY_MS:
            return None  # Sweep will quarantine the missing receipt.
        if not row["attempts"] and row["op"] == PAIR and age >= PAIR_MS:
            db.execute(
                "UPDATE wishlist_bot_commands SET outcome='unsubmitted',wire=NULL WHERE id=?",
                (row["id"],),
            )
            return None
        if row["event_id"]:
            # Never initiate a notification after an unsave, deletion or archive.
            # A previous attempt cannot be recalled; only query its historical
            # receipt with the expired command, well beyond the signature window.
            active = db.execute(
                """SELECT 1 FROM wishlist_outbox o LEFT JOIN items i ON i.id=o.item AND i.owner_id=o.owner
                   WHERE event_id=? AND o.created>=? AND (o.item IS NULL OR (i.archived_at IS NULL AND i.title<>''))""",
                (row["event_id"], current - DAY),
            ).fetchone()
            if not active and not row["attempts"]:
                db.execute(
                    "UPDATE wishlist_bot_commands SET outcome='withdrawn',wire=NULL WHERE id=?",
                    (row["id"],),
                )
                db.execute(
                    "DELETE FROM wishlist_outbox WHERE event_id=?", (row["event_id"],)
                )
                return None
            if not active and age < 120_000:
                db.execute(
                    "UPDATE wishlist_bot_commands SET due=? WHERE id=?",
                    (row["issued"] + 120_000, row["id"]),
                )
                return None
        delay = min(3600, 2 * 4 ** min(row["attempts"], 6))
        db.execute(
            "UPDATE wishlist_bot_commands SET attempts=attempts+1,due=? WHERE id=?",
            (current + delay * 1000, row["id"]),
        )
        return row["id"], row["wire"].encode()


def sweep():
    current = now()
    with transaction(True) as db:
        db.execute(
            "UPDATE wishlist_bot_commands SET reply=NULL WHERE issued<=? AND reply IS NOT NULL",
            (current - PAIR_MS,),
        )
        db.execute(
            """UPDATE wishlist_bot_commands SET outcome='unsubmitted',wire=NULL
                   WHERE op=? AND issued<=? AND attempts=0 AND outcome IS NULL""",
            (PAIR, current - PAIR_MS),
        )
        missing = db.execute(
            """UPDATE wishlist_bot_commands SET outcome='missing',wire=NULL
                              WHERE issued<=? AND outcome IS NULL""",
            (current - REPLAY_MS,),
        )
        if missing.rowcount:
            log.error("Bot command receipts missing: %d", missing.rowcount)
        db.execute(
            "DELETE FROM wishlist_bot_commands WHERE issued<?", (current - 8 * DAY,)
        )


def unique(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError
    return obj


def invalid_number(_):
    raise ValueError


def decode(body, props):
    if (
        len(body) > LIMIT
        or props.content_type != "application/json"
        or props.delivery_mode != 2
        or props.reply_to is not None
        # Permit only broker-generated quorum redelivery metadata.
        or not set(props.headers or {}).issubset({"x-delivery-count"})
        or not isinstance(props.message_id, str)
        or str(UUID(props.message_id)) != props.message_id
        or props.correlation_id != props.message_id
    ):
        raise ValueError
    result = json.loads(
        body.decode(),
        object_pairs_hook=unique,
        parse_constant=invalid_number,
        parse_float=invalid_number,
    )
    if not isinstance(result, dict) or type(result.get("ok")) is not bool:
        raise ValueError
    if (
        set(result)
        != {"v", "id", "op", "ok", "status", "data" if result["ok"] else "error"}
        or type(result["v"]) is not int
        or result["v"] != 1
        or result["id"] != props.message_id
        or result["op"] not in (PAIR, NOTIFY)
        or type(result["status"]) is not int
    ):
        raise ValueError
    if not result["ok"]:
        error = result["error"]
        if (
            not isinstance(error, dict)
            or set(error) != {"code"}
            or error["code"] not in ERRORS.get(result["status"], ())
        ):
            raise ValueError
    elif result["status"] != 200 or not isinstance(result["data"], dict):
        raise ValueError
    return result


def validate_pair(data, connect):
    fields = {"version", "linked", "pending", "username", "enabled"}
    if connect:
        fields.update(("bot", "proof"))
        if (
            not re.fullmatch(r"[A-Za-z0-9_]{5,32}", data.get("bot", ""))
            or not re.fullmatch(r"[0-9a-f]{64}", data.get("proof", ""))
            or not data.get("pending")
        ):
            raise ValueError
    if (
        set(data) != fields
        or not re.fullmatch(r"([0-9a-f]{32})?", data["version"])
        or any(type(data[k]) is not bool for k in ("linked", "pending", "enabled"))
        or (data["username"] is not None and not isinstance(data["username"], str))
    ):
        raise ValueError
    encode(data).encode()  # Reject unpaired surrogates before writing to SQL.


def receive(result):
    """One write transaction per result. Only the first terminal outcome wins."""
    with transaction(True) as db:
        row = db.execute(
            "SELECT * FROM wishlist_bot_commands WHERE id=?", (result["id"],)
        ).fetchone()
        if not row or row["op"] != result["op"] or not row["attempts"]:
            raise ValueError
        reply = None
        if not result["ok"]:
            outcome = result["error"]["code"]
        elif row["op"] == NOTIFY:
            data = result["data"]
            if set(data) != {"status"} or data["status"] not in NOTIFY_OUTCOMES:
                raise ValueError
            outcome = data["status"]
        else:
            # After the replay window a late success can still resolve a missing
            # receipt, but must never deliver a historical account state or proof.
            if row["wire"]:
                signed = json.loads(row["wire"])["payload"]["body"]
                connect = json.loads(signed["raw"])["action"] == "connect"
            else:
                connect = "proof" in result["data"]
            validate_pair(result["data"], connect)
            outcome = "ok"
            if row["wire"] and now() < row["issued"] + PAIR_MS:
                reply = encode(result["data"])
        if row["outcome"] and row["outcome"] != "missing":
            return
        db.execute(
            "UPDATE wishlist_bot_commands SET wire=NULL,outcome=?,reply=? WHERE id=?",
            (outcome, reply, row["id"]),
        )
        if row["event_id"]:
            db.execute(
                "DELETE FROM wishlist_outbox WHERE event_id=?", (row["event_id"],)
            )
    if not result["ok"]:
        log.warning("Bot command terminal: %s %s", result["op"], outcome)

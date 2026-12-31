"""Transactional notification intents. Shared short-lived ledger connections."""

import os
import time
from contextlib import contextmanager
from pathlib import Path
from uuid import uuid4

from app.db import connect


def now():
    return time.time_ns() // 1_000_000


@contextmanager
def transaction(write=False):
    db = connect(
        Path(os.getenv("DATA_DIR", Path(__file__).resolve().parents[1] / "data"))
        / "wishlist.sqlite",
        initialize=False,
    )
    try:
        if write:
            db.execute("BEGIN IMMEDIATE")
        yield db
        db.commit()
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()


def enabled():
    return os.getenv("WISHLIST_NOTIFICATIONS") == "1"


def enqueue(db, follower, owner, item=None):
    created = now()
    db.execute(
        """INSERT INTO wishlist_outbox(event_id, follower, owner, item, created, due)
                  VALUES (?, ?, ?, ?, ?, ?)""",
        (uuid4().hex, follower, owner, item, created, created),
    )

"""Transactional notification intents. RabbitMQ carries only their random IDs."""

import os
import time
from uuid import uuid4


def enabled():
    return os.getenv("WISHLIST_NOTIFICATIONS") == "1"


def enqueue(db, follower, owner, item=None):
    now = time.time_ns() // 1_000_000
    db.execute(
        """INSERT INTO wishlist_outbox(event_id, follower, owner, item, created, due)
                  VALUES (?, ?, ?, ?, ?, ?)""",
        (uuid4().hex, follower, owner, item, now, now),
    )

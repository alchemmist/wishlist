"""Single Common publisher/consumer. No network calls inside a DB transaction."""

import hashlib
import logging
import os
import sqlite3
import ssl
import time
from pathlib import Path

import httpx
import pika
import psycopg
from psycopg_pool import PoolTimeout

from app import bot_amqp, bot_commands
from app.notifications import enqueue, now, transaction

ROOT = Path("/run/rabbitmq")
SIGNING_KEY = Path("/run/notify/key")
BOT = "http://socrat-bot.socrat-bot.svc.cluster.local:8080/internal/wishlists"
MAX_AGE = 86400_000
MAX_ATTEMPTS = 5
log = logging.getLogger("wishlist.worker")


def reconcile():
    with transaction(True) as db:
        db.execute("DELETE FROM wishlist_outbox WHERE created < ?", (now() - MAX_AGE,))
        savers = db.execute("""SELECT user_id, MIN(owner_id) AS owner FROM saved_wishlists s
            WHERE NOT EXISTS (SELECT 1 FROM wishlist_outbox o WHERE o.follower=s.user_id AND o.item IS NULL)
            GROUP BY user_id""").fetchall()
        for row in savers:
            enqueue(db, row["user_id"], row["owner"])


def publish(channel):
    with transaction() as db:
        rows = db.execute(
            """SELECT event_id, due, attempts FROM wishlist_outbox WHERE due<=? AND attempts<?
                             ORDER BY due LIMIT 10""",
            (now(), MAX_ATTEMPTS),
        ).fetchall()
    for row in rows:
        key = row["event_id"]
        channel.basic_publish(
            exchange="events",
            routing_key="work",
            mandatory=True,
            properties=pika.BasicProperties(
                delivery_mode=2, message_id=key, headers={"attempt": row["attempts"]}
            ),
            body=key.encode(),
        )
        with transaction() as db:
            db.execute(
                "UPDATE wishlist_outbox SET due=? WHERE event_id=? AND due=?",
                (now() + 300_000, key, row["due"]),
            )


def notification(row, sent):
    issuer = os.getenv("OIDC_ISSUER", "").rstrip("/")
    if not issuer or row["created"] > sent:
        raise ValueError("invalid notification")
    event = {
        "id": row["event_id"],
        "created": row["created"],
        "sent": sent,
        "subject": hashlib.sha256((issuer + "\0" + row["sub"]).encode()).hexdigest(),
    }
    if row["item"] is not None:
        event.update(owner=row["username"], title=row["title"])
    return event


def deliver(row):
    body, signature = bot_commands.sign(
        notification(row, now()), SIGNING_KEY.read_bytes()
    )
    response = httpx.post(
        BOT,
        content=body,
        timeout=12,
        trust_env=False,
        headers={"Content-Type": "application/json", "X-Wishlist-Signature": signature},
    )
    response.raise_for_status()
    result = response.json()
    if (
        not isinstance(result, dict)
        or result.get("status") not in bot_commands.NOTIFY_OUTCOMES
    ):
        raise ValueError("unconfirmed response")
    log.info("Notification outcome: %s", result["status"])


def load_notification(db, key):
    row = db.execute(
        """SELECT o.*, u.sub, a.username, i.title, i.archived_at
            FROM wishlist_outbox o JOIN users u ON u.id=o.follower JOIN users a ON a.id=o.owner
            LEFT JOIN items i ON i.id=o.item AND i.owner_id=o.owner WHERE event_id=?""",
        (key,),
    ).fetchone()
    if row and (
        row["created"] < now() - MAX_AGE
        or row["archived_at"]
        or (row["item"] is not None and not row["title"])
    ):
        db.execute("DELETE FROM wishlist_outbox WHERE event_id=?", (key,))
        row = None
    return row


def stage_notification():
    # The old HTTP consumer increments attempts before calling the bot. Never
    # move an attempted event across transports, even after a worker crash.
    with transaction() as db:
        candidate = db.execute(
            "SELECT event_id FROM wishlist_outbox WHERE attempts=0 AND due<=? ORDER BY due LIMIT 1",
            (now(),),
        ).fetchone()
    if not candidate:
        return False
    key = candidate["event_id"]
    secret = SIGNING_KEY.read_bytes()
    with transaction(True) as db:
        row = load_notification(db, key)
        if not row or row["attempts"]:
            return False
        sent = now()
        raw, signature = bot_commands.sign(notification(row, sent), secret)
        bot_commands.store(db, sent, raw, signature, event=key)
        # Fence even old images against HTTP retries. Keep the FK cascade
        # until the result arrives so we can detect a withdrawn notification.
        db.execute(
            "UPDATE wishlist_outbox SET attempts=? WHERE event_id=?",
            (MAX_ATTEMPTS, key),
        )
    return True


def consume(channel, method, properties, body):
    key = properties.message_id
    tag = method.delivery_tag
    attempt = (properties.headers or {}).get("attempt")
    if (
        not isinstance(key, str)
        or len(key) != 32
        or body != key.encode()
        or type(attempt) is not int
    ):
        channel.basic_reject(tag, requeue=False)
        return
    with transaction(True) as db:
        row = load_notification(db, key)
        if row and row["attempts"] != attempt and row["attempts"] < MAX_ATTEMPTS:
            row = None
        if row and row["attempts"] < MAX_ATTEMPTS:
            db.execute(
                "UPDATE wishlist_outbox SET attempts=attempts+1 WHERE event_id=?",
                (key,),
            )
    if not row:
        channel.basic_ack(tag)
        return
    if row["attempts"] >= MAX_ATTEMPTS:
        channel.basic_reject(tag, requeue=False)
        return
    try:
        deliver(row)
    except (httpx.HTTPError, ValueError, OSError):
        log.warning("Notification attempt failed: %d", row["attempts"] + 1)
        if row["attempts"] + 1 >= MAX_ATTEMPTS:
            channel.basic_reject(tag, requeue=False)
            return
        with transaction() as db:
            db.execute(
                "UPDATE wishlist_outbox SET due=? WHERE event_id=?",
                (now() + 5000 * 4 ** row["attempts"], key),
            )
    else:
        with transaction() as db:
            db.execute("DELETE FROM wishlist_outbox WHERE event_id=?", (key,))
    channel.basic_ack(tag)


def run():
    mode = bot_commands.transport()
    if mode != "http":
        return bot_amqp.run(reconcile, stage_notification, drain=mode == "drain")
    mount = ROOT.resolve() / "..data"
    version = mount.resolve(strict=True)

    def read(name):
        return (version / ("RABBITMQ_" + name)).read_text().strip()

    host = read("HOST")
    tls = ssl.create_default_context(cafile=str(version / "ca.crt"))
    connection = pika.BlockingConnection(
        pika.ConnectionParameters(
            host=host,
            port=int(read("PORT")),
            virtual_host=read("VHOST"),
            credentials=pika.PlainCredentials(read("USERNAME"), read("PASSWORD")),
            ssl_options=pika.SSLOptions(tls, host),
            heartbeat=60,
            blocked_connection_timeout=20,
        )
    )
    try:
        channel = connection.channel()
        channel.confirm_delivery()
        channel.basic_qos(prefetch_count=1)
        channel.basic_consume("work", consume, auto_ack=False)
        next_sync = 0
        while mount.resolve() == version:
            if time.monotonic() >= next_sync:
                reconcile()
                next_sync = time.monotonic() + 300
            publish(channel)
            connection.process_data_events(time_limit=1)
    finally:
        if connection.is_open:
            connection.close()


if __name__ == "__main__":
    logging.basicConfig(level=logging.WARNING)
    log.setLevel(logging.INFO)
    logging.getLogger("pika").setLevel(logging.CRITICAL + 1)
    while True:
        try:
            run()
        except (
            OSError,
            ValueError,
            pika.exceptions.AMQPError,
            sqlite3.Error,
            psycopg.Error,
            PoolTimeout,
        ) as error:
            log.error("Notification worker reconnect: %s", type(error).__name__)
            time.sleep(10)

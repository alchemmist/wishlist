"""One bot-wishlist TLS connection, owned only by the notification worker."""

import hashlib
import logging
import re
import ssl
import time
from pathlib import Path

import pika

from app import bot_commands
from app.notifications import now, transaction

VHOST = "bot-wishlist"
ROOT = Path("/run/bot-amqp") / VHOST
log = logging.getLogger("wishlist.worker")


def parameters(version):
    def read(name):
        return (version / ("RABBITMQ_" + name)).read_text().rstrip("\r\n")

    host, user, password = read("HOST"), read("USERNAME"), read("PASSWORD")
    ca = (version / "ca.crt").read_bytes()
    if (
        not re.fullmatch(r"[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+", host)
        or read("PORT") != "5671"
        or read("VHOST") != VHOST
        or user != VHOST
        or not password
        or hashlib.sha256(ca).hexdigest() != read("CA_SHA256")
    ):
        raise ValueError("invalid bot broker projection")
    tls = ssl.create_default_context(cadata=ca.decode("ascii"))
    return pika.ConnectionParameters(
        host=host,
        port=5671,
        virtual_host=VHOST,
        credentials=pika.PlainCredentials(user, password),
        ssl_options=pika.SSLOptions(tls, host),
        heartbeat=30,
        blocked_connection_timeout=10,
        socket_timeout=5,
        stack_timeout=10,
    )


def publish(channel, command):
    command_id, body = command
    channel.basic_publish(
        exchange="events",
        routing_key="work",
        mandatory=True,
        properties=pika.BasicProperties(
            content_type="application/json",
            delivery_mode=2,
            message_id=command_id,
            correlation_id=command_id,
        ),
        body=body,
    )  # BlockingChannel in confirm mode raises on returns or negative ACKs.
    with transaction() as db:
        db.execute(
            "UPDATE wishlist_bot_commands SET confirmed=? WHERE id=?",
            (now(), command_id),
        )


def consume(channel, method, properties, body):
    try:
        bot_commands.receive(bot_commands.decode(body, properties))
    except (ValueError, TypeError, RecursionError, OverflowError):
        log.warning("Invalid bot receipt")
        channel.basic_reject(method.delivery_tag, requeue=False)
        return
    # A DB failure must instead close the connection with an unacked delivery.
    channel.basic_ack(method.delivery_tag)


def run(reconcile, stage_notification, *, drain):
    bot_commands.sweep()
    mount = ROOT / "..data"
    version = mount.resolve(strict=True)
    connection = pika.BlockingConnection(parameters(version))
    try:
        channel = connection.channel()
        channel.confirm_delivery()
        channel.basic_qos(prefetch_count=1)
        channel.basic_consume("results", consume, auto_ack=False)
        next_sync = next_notification = 0
        next_sweep = time.monotonic() + 30
        while mount.resolve(strict=True) == version:
            if time.monotonic() >= next_sweep:
                bot_commands.sweep()
                next_sweep = time.monotonic() + 30
            if not drain and time.monotonic() >= next_sync:
                reconcile()
                next_sync = time.monotonic() + 300
            command = bot_commands.claim()
            if not command and not drain and time.monotonic() >= next_notification:
                try:
                    staged = stage_notification()
                except (OSError, ValueError):
                    # A missing notification key must not stall account requests.
                    log.error("Notification signing unavailable")
                    next_notification = time.monotonic() + 10
                else:
                    if staged:
                        command = bot_commands.claim()
            if command:
                publish(channel, command)
            connection.process_data_events(time_limit=0.01 if command else 0.25)
            if not channel.consumer_tags:
                raise pika.exceptions.AMQPError("results consumer cancelled")
    finally:
        if connection.is_open:
            connection.close()

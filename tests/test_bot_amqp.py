"""Offline v1 contract, two-process DB handoff and crash/rotation regressions."""

import hashlib
import hmac
import json
import sqlite3
import ssl
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from types import SimpleNamespace
from unittest.mock import Mock
from uuid import UUID, uuid4

import pika
import pytest
from test_notifications import new_item, pending
from test_saved_wishlists import account, seed

from app import bot_amqp as broker
from app import bot_commands as ledger
from app import main, pairing
from app import notification_worker as worker
from app.main import db


@pytest.fixture(autouse=True)
def configure(monkeypatch, tmp_path):
    monkeypatch.setenv("WISHLIST_BOT_TRANSPORT", "amqp")
    monkeypatch.setenv("WISHLIST_NOTIFICATIONS", "1")
    monkeypatch.setenv("OIDC_ISSUER", "https://issuer.example/")
    monkeypatch.setattr(main, "ISSUER", "https://issuer.example/")
    monkeypatch.setattr(pairing, "KEY", tmp_path / "pairing")
    monkeypatch.setattr(worker, "SIGNING_KEY", tmp_path / "key")
    pairing.KEY.write_bytes(b"p" * 32)
    worker.SIGNING_KEY.write_bytes(b"n" * 32)
    monkeypatch.setattr(
        pairing.httpx, "post", Mock(side_effect=AssertionError("unexpected fallback"))
    )
    db.execute("DELETE FROM wishlist_bot_commands")
    db.commit()


def row():
    return db.execute("SELECT * FROM wishlist_bot_commands").fetchone()


def gift(monkeypatch):
    event_id = new_item(monkeypatch)
    db.execute("DELETE FROM wishlist_outbox WHERE item IS NULL")
    db.commit()
    return event_id


def reply(command, data=None, *, status=200, error=None):
    command_id, raw = command
    result = {
        "v": 1,
        "id": command_id,
        "op": json.loads(raw)["op"],
        "ok": not error,
        "status": status,
    }
    if error:
        result["error"] = {"code": error}
    else:
        result["data"] = data or {"status": "sent"}
    props = pika.BasicProperties(
        content_type="application/json",
        delivery_mode=2,
        message_id=command_id,
        correlation_id=command_id,
    )
    return props, json.dumps(result).encode()


def dispatch(receipt):
    channel = Mock()
    broker.consume(channel, SimpleNamespace(delivery_tag=7), *receipt)
    return channel


def verify(command, operation, key):
    command_id, raw = command
    assert str(UUID(command_id)) == command_id
    cmd = json.loads(raw)
    assert set(cmd) == {"id", "v", "op", "payload", "issued_at", "expires_at"}
    assert (cmd["id"], cmd["v"], cmd["op"]) == (command_id, 1, operation)
    issued, expires = (
        datetime.fromisoformat(cmd[k]) for k in ("issued_at", "expires_at")
    )
    assert issued.utcoffset().total_seconds() == 0
    assert 0 < (expires - issued).total_seconds() <= 60
    assert set(cmd["payload"]) == {"body"}
    body = cmd["payload"]["body"]
    assert set(body) == {"raw", "signature"}
    text = body["raw"].encode()
    assert body["signature"] == hmac.digest(key, text, "sha256").hex()
    payload = json.loads(text)
    assert round(issued.timestamp() * 1000) == payload["sent"]
    assert key not in raw
    return payload, text


def test_golden_signatures():
    sent = 1767225600000
    event = {"subject": "a" * 64, "id": "b" * 32, "sent": sent, "created": sent}
    action = {
        "action": "status",
        "label": "Test",
        "sent": sent,
        "subject": "a" * 64,
        "version": "",
    }
    assert (
        ledger.sign(event, b"n" * 32)[1]
        == "cfe037d6a91a8dbc5c94b963cc7637d1c3fb74ab354cf18a77b681ecf02b5b1f"
    )
    assert (
        ledger.sign(action, b"p" * 32)[1]
        == "00169a94c7680eee9a9e9fedda4bfd79fd36748da84cf230eb143984605486de"
    )


def test_lost_confirm_and_result_then_duplicate(monkeypatch):
    event_id = gift(monkeypatch)
    db.execute("UPDATE items SET title=?", ('Tea "set" \u2603',))
    db.commit()
    assert worker.stage_notification()
    command = ledger.claim()
    payload, raw = verify(command, "wishlistNotify", b"n" * 32)
    assert payload["id"] == UUID(command[0]).hex == event_id
    assert payload["created"] <= payload["sent"]
    assert (
        payload["subject"] == hashlib.sha256(b"https://issuer.example\0bob").hexdigest()
    )
    assert payload["owner"] == "Alice" and payload["title"] == 'Tea "set" \u2603'
    assert "\u2603".encode() in raw
    channel = Mock()
    channel.basic_publish.side_effect = pika.exceptions.UnroutableError([])
    with pytest.raises(pika.exceptions.UnroutableError):
        broker.publish(channel, command)
    assert row()["confirmed"] is None
    assert not ledger.claim() and not worker.stage_notification()
    worker.SIGNING_KEY.write_bytes(b"x" * 32)
    db.execute("UPDATE items SET title='Edited'")
    db.commit()
    for _ in range(2):
        monkeypatch.setattr(ledger, "now", Mock(return_value=row()["due"]))
        retry = ledger.claim()
        assert retry == command
        channel = Mock()
        broker.publish(channel, retry)
        call = channel.basic_publish.call_args.kwargs
        assert (
            call["exchange"] == "events"
            and call["routing_key"] == "work"
            and call["mandatory"]
        )
        assert call["body"] == command[1]
        props = call["properties"]
        assert props.message_id == props.correlation_id == command[0]
        assert props.delivery_mode == 2 and props.content_type == "application/json"
        assert props.reply_to is None and props.headers is None
        assert row()["confirmed"]
    for receipt in (
        reply(command),
        reply(command),
        reply(command, status=403, error="forbidden"),
    ):
        dispatch(receipt).basic_ack.assert_called_once_with(7)
        assert row()["outcome"] == "sent" and row()["wire"] is None and not pending()
    assert not ledger.claim()


def test_atomic_receipt_before_ack(monkeypatch):
    gift(monkeypatch)
    assert worker.stage_notification()
    receipt = reply(ledger.claim(), status=503, error="uncertain")
    channel = Mock()
    db.execute(
        "CREATE TRIGGER fail_delete BEFORE DELETE ON wishlist_outbox BEGIN SELECT RAISE(FAIL,'offline'); END"
    )
    db.commit()
    try:
        with pytest.raises(sqlite3.Error):
            broker.consume(channel, SimpleNamespace(delivery_tag=7), *receipt)
        assert not channel.method_calls and row()["outcome"] is None and pending()
    finally:
        db.execute("DROP TRIGGER fail_delete")
        db.commit()
    dispatch(receipt).basic_ack.assert_called_once_with(7)
    assert row()["outcome"] == "uncertain" and not pending() and not ledger.claim()


def test_bad_results_are_rejected(monkeypatch, caplog):
    gift(monkeypatch)
    assert worker.stage_notification()
    command = ledger.claim()
    props, body = reply(command)
    for raw in [
        body + b"x",
        body.replace(b'"v": 1', b'"v":1,"v":1'),
        body.replace(b"200", b"202"),
        body.replace(b"200", b"NaN"),
        body.replace(b"Notify", b"Pair"),
        b"\xff",
        b"x" * (ledger.LIMIT + 1),
        reply(command, {"status": "sent", "subject": "private-value"})[1],
        reply(command, status=400, error="uncertain")[1],
    ]:
        dispatch((props, raw)).basic_reject.assert_called_once_with(7, requeue=False)
    for field, value in [
        ("correlation_id", str(uuid4())),
        ("message_id", "bad"),
        ("content_type", "text/plain"),
        ("delivery_mode", 1),
        ("reply_to", "other"),
        ("headers", {"auth": "private-value"}),
    ]:
        props, body = reply(command)
        setattr(props, field, value)
        dispatch((props, body)).basic_reject.assert_called_once_with(7, requeue=False)
    dispatch(reply((str(uuid4()), command[1]))).basic_reject.assert_called_once_with(
        7, requeue=False
    )
    assert row()["outcome"] is None and "private-value" not in caplog.text


def test_http_and_amqp_fences(monkeypatch):
    key = gift(monkeypatch)
    db.execute("UPDATE wishlist_outbox SET attempts=1")
    db.commit()
    assert not worker.stage_notification()
    db.execute("UPDATE wishlist_outbox SET attempts=0")
    db.commit()
    assert worker.stage_notification()
    monkeypatch.setenv("WISHLIST_BOT_TRANSPORT", "http")
    channel = Mock()
    worker.publish(channel)
    channel.basic_publish.assert_not_called()
    with account("bob") as bob:
        bob.delete("/api/saved-wishlists/Alice").raise_for_status()
    assert (
        not ledger.claim()
        and row()["event_id"] == key
        and row()["outcome"] == "withdrawn"
    )


def test_after_attempt_withdrawal_and_retention(monkeypatch):
    gift(monkeypatch)
    assert worker.stage_notification()
    command = ledger.claim()
    db.execute("UPDATE items SET archived_at='now'")
    db.commit()
    issued = row()["issued"]
    monkeypatch.setattr(ledger, "now", lambda: issued + 5000)
    assert not ledger.claim()
    monkeypatch.setattr(ledger, "now", lambda: issued + 121000)
    assert ledger.claim() == command
    monkeypatch.setattr(ledger, "now", lambda: issued + ledger.DAY)
    ledger.sweep()
    assert (
        not ledger.claim() and row()["wire"] is None and row()["outcome"] == "missing"
    )
    monkeypatch.setattr(ledger, "now", lambda: issued + 9 * ledger.DAY)
    ledger.sweep()
    assert row() is None


def request(client, action):
    return client.post(
        "/api/telegram",
        json={"action": action, "version": "b" * 32},
        headers={"X-Wishlist-Settings": "1"},
    )


def next_command():
    deadline = time.monotonic() + 3
    while time.monotonic() < deadline:
        command = ledger.claim()
        if command:
            return command
        time.sleep(0.01)
    pytest.fail("pair request not staged")


@pytest.mark.parametrize("bad_proof", [False, True])
def test_pair_session_and_proof(bad_proof, caplog):
    seed()
    with account("alice") as client, ThreadPoolExecutor() as pool:
        future = pool.submit(request, client, "connect")
        command = next_command()
        payload, raw = verify(command, "wishlistPair", b"p" * 32)
        assert payload["version"] == "b" * 32 and payload["action"] == "connect"
        assert (
            payload["subject"]
            == hashlib.sha256(b"https://issuer.example\0alice").hexdigest()
        )
        bot = "DemoBot"
        proof = hmac.digest(b"p" * 32, b"bot:" + raw + b":DemoBot", "sha256").hex()
        data = {
            "version": "c" * 32,
            "linked": False,
            "pending": True,
            "username": None,
            "enabled": False,
            "bot": bot,
            "proof": "d" * 64 if bad_proof else proof,
        }
        dispatch(reply(command, data)).basic_ack.assert_called_once_with(7)
        response = future.result()
        assert row()["wire"] is None and row()["reply"] is None
        assert payload["digest"] not in caplog.text and proof not in caplog.text
        if bad_proof:
            assert response.status_code == 503
        else:
            assert response.status_code == 200
            body = response.json()
            assert "proof" not in body and "bot" not in body and body["qr"]
            token = body["url"].split("wl_")[1]
            assert token.encode() not in command[1]
            assert hashlib.sha256(token.encode()).hexdigest() == payload["digest"]


def test_concurrent_pair_isolation_and_conflict():
    seed()
    with account("alice") as alice, account("bob") as bob, ThreadPoolExecutor() as pool:
        first = pool.submit(request, alice, "disconnect")
        second = pool.submit(request, bob, "status")
        commands = {}
        for _ in range(2):
            command = next_command()
            payload, _ = verify(command, "wishlistPair", b"p" * 32)
            assert "digest" not in payload
            commands[payload["action"]] = command
        dispatch(
            reply(
                commands["status"],
                {
                    "version": "",
                    "linked": False,
                    "pending": False,
                    "username": None,
                    "enabled": False,
                },
            )
        )
        dispatch(reply(commands["disconnect"], status=409, error="conflict"))
        assert first.result().status_code == 409 and second.result().status_code == 200


def test_pair_timeout_and_no_fallback(monkeypatch):
    seed()
    monkeypatch.setattr(ledger, "PAIR_MS", 10)
    with account("alice") as client:
        assert request(client, "connect").status_code == 503
        assert not ledger.claim() and row()["outcome"] == "unsubmitted"
        for mode in ("drain", "invalid"):
            monkeypatch.setenv("WISHLIST_BOT_TRANSPORT", mode)
            assert request(client, "status").status_code == 503
        monkeypatch.setenv("WISHLIST_BOT_TRANSPORT", "amqp")
        pairing.KEY.write_bytes(b"short")
        assert request(client, "connect").status_code == 503
        assert (
            db.execute("SELECT count(*) FROM wishlist_bot_commands").fetchone()[0] == 1
        )


def test_projection_and_rotation(tmp_path, monkeypatch):
    old, new = tmp_path / "old", tmp_path / "new"
    old.mkdir()
    new.mkdir()
    mount = tmp_path / "..data"
    mount.symlink_to(old)
    ca = ssl.DER_cert_to_PEM_cert(
        ssl.create_default_context().get_ca_certs(binary_form=True)[0]
    ).encode()
    (old / "ca.crt").write_bytes(ca)
    values = {
        "HOST": "rabbitmq.example.org",
        "USERNAME": "bot-wishlist",
        "PASSWORD": "placeholder",
        "PORT": "5671",
        "VHOST": "bot-wishlist",
        "CA_SHA256": hashlib.sha256(ca).hexdigest(),
    }
    for name, value in values.items():
        (old / ("RABBITMQ_" + name)).write_text(value)
    params = broker.parameters(old)
    assert (
        params.ssl_options.context.verify_mode == ssl.CERT_REQUIRED
        and params.ssl_options.context.check_hostname
    )
    assert params.ssl_options.server_hostname == values["HOST"]
    assert params.heartbeat == 30 and params.virtual_host == "bot-wishlist"
    for name in ("CA_SHA256", "USERNAME", "PORT", "VHOST"):
        path = old / ("RABBITMQ_" + name)
        path.write_text("other")
        with pytest.raises(ValueError):
            broker.parameters(old)
        path.write_text(values[name])

    def rotate(**kwargs):
        mount.unlink()
        mount.symlink_to(new)

    connection = Mock()
    connection.process_data_events.side_effect = rotate
    monkeypatch.setattr(broker, "ROOT", tmp_path)
    monkeypatch.setattr(pika, "BlockingConnection", Mock(return_value=connection))
    monkeypatch.setenv("WISHLIST_BOT_TRANSPORT", "drain")
    monkeypatch.setattr(worker, "stage_notification", Mock(side_effect=AssertionError))
    worker.run()
    channel = connection.channel()
    channel.confirm_delivery.assert_called_once()
    channel.basic_qos.assert_called_once_with(prefetch_count=1)
    channel.basic_consume.assert_called_once_with(
        "results", broker.consume, auto_ack=False
    )
    connection.close.assert_called_once()


def test_initialization_and_fail_closed_signing(monkeypatch):
    new_item(monkeypatch)
    db.execute("DELETE FROM wishlist_outbox WHERE item IS NOT NULL")
    db.commit()
    worker.SIGNING_KEY.write_bytes(b"bad")
    with pytest.raises(ValueError):
        worker.stage_notification()
    assert not row() and not pending()[0]["attempts"]
    worker.SIGNING_KEY.write_bytes(b"n" * 32)
    assert worker.stage_notification()
    command = ledger.claim()
    payload, _ = verify(command, "wishlistNotify", b"n" * 32)
    assert set(payload) == {"id", "subject", "created", "sent"}
    dispatch(
        reply(command, {"status": "initialized"})
    ).basic_ack.assert_called_once_with(7)
    assert row()["outcome"] == "initialized"


def test_late_pair_is_only_a_receipt(monkeypatch):
    sent = ledger.now()
    with worker.transaction(True) as connection:
        ledger.store(
            connection,
            sent,
            *ledger.sign({"action": "status", "sent": sent}, b"p" * 32),
        )
    command = ledger.claim()
    monkeypatch.setattr(ledger, "now", lambda: sent + 5000)
    assert ledger.claim() == command
    data = {
        "version": "c" * 32,
        "linked": True,
        "pending": False,
        "username": "private",
        "enabled": False,
    }
    dispatch(reply(command, data)).basic_ack.assert_called_once_with(7)
    assert row()["outcome"] == "ok" and row()["wire"] is None and row()["reply"] is None


def test_worker_integrates_staging_confirms_and_manual_ack(monkeypatch, tmp_path):
    gift(monkeypatch)
    (tmp_path / "..data").mkdir()
    monkeypatch.setattr(broker, "ROOT", tmp_path)
    monkeypatch.setattr(broker, "parameters", Mock())
    connection = Mock()
    channel = connection.channel()
    channel.consumer_tags = ["single"]
    monkeypatch.setattr(pika, "BlockingConnection", Mock(return_value=connection))

    def respond(**kwargs):
        call = channel.basic_publish.call_args.kwargs
        command = (call["properties"].message_id, call["body"])
        payload, _ = verify(command, "wishlistNotify", b"n" * 32)
        status = "sent" if "title" in payload else "initialized"
        receipt = reply(command, {"status": status})
        callback = channel.basic_consume.call_args.args[1]
        callback(
            channel,
            SimpleNamespace(delivery_tag=channel.basic_publish.call_count),
            *receipt,
        )
        if channel.basic_publish.call_count == 2:
            channel.consumer_tags = []

    connection.process_data_events.side_effect = respond
    with pytest.raises(pika.exceptions.AMQPError):
        worker.run()
    assert channel.basic_ack.call_count == 2 and not pending()
    assert {
        r[0]
        for r in db.execute(
            "SELECT outcome FROM wishlist_bot_commands WHERE confirmed IS NOT NULL"
        )
    } == {"sent", "initialized"}
    connection.close.assert_called_once()

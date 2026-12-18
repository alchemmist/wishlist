from types import SimpleNamespace
from unittest.mock import Mock
from uuid import uuid4

import httpx
import pytest
from test_saved_wishlists import account, seed

from app import notification_worker as worker
from app.main import db


def pending():
    return list(db.execute("SELECT * FROM wishlist_outbox ORDER BY item"))


def new_item(monkeypatch):
    seed()
    monkeypatch.setenv("WISHLIST_NOTIFICATIONS", "1")
    with account("bob") as bob, account("alice") as alice:
        for _ in range(2):
            assert bob.put("/api/saved-wishlists/Alice").is_success
        args = {"title": "Tea", "request_id": str(uuid4())}
        for title in ["Tea", "Tea set"]:
            args["title"] = title
            response = alice.post("/api/wishlists/Alice/items", json=args)
            assert response.json()["title"] == title
    sync, gift = pending()
    assert sync["item"] is None and gift["item"] == response.json()["id"]
    return gift["event_id"]


def consume(key, attempt=0):
    channel = Mock()
    worker.consume(
        channel,
        SimpleNamespace(delivery_tag=1),
        SimpleNamespace(message_id=key, headers={"attempt": attempt}),
        key.encode(),
    )
    return channel


def test_create_replay_publish_and_ack(monkeypatch):
    key = new_item(monkeypatch)
    send = Mock()
    monkeypatch.setattr(worker, "deliver", send)
    channel = Mock()
    channel.basic_publish.side_effect = OSError
    with pytest.raises(OSError):
        worker.publish(channel)
    channel = Mock()
    worker.publish(channel)
    assert len(channel.basic_publish.call_args_list) == 2
    for call in channel.basic_publish.call_args_list:
        assert call.kwargs["body"] == call.kwargs["properties"].message_id.encode()
        assert call.kwargs["mandatory"] and call.kwargs["properties"].delivery_mode == 2
    for _ in range(2):
        consume(key).basic_ack.assert_called_once_with(1)
    send.assert_called_once()
    assert send.call_args.args[0]["sub"] == "bob"
    assert len(pending()) == 1


def test_unsave_resave_invalidates_inflight(monkeypatch):
    key = new_item(monkeypatch)
    with account("bob") as bob:
        assert bob.delete("/api/saved-wishlists/Alice").is_success
        assert bob.put("/api/saved-wishlists/Alice").is_success
    send = Mock()
    monkeypatch.setattr(worker, "deliver", send)
    consume(key).basic_ack.assert_called_once()
    send.assert_not_called()


def test_retry_limit(monkeypatch):
    key = new_item(monkeypatch)
    send = Mock(side_effect=httpx.ConnectError("offline"))
    monkeypatch.setattr(worker, "deliver", send)
    for attempt in range(4):
        consume(key, attempt).basic_ack.assert_called_once()
        consume(key, attempt).basic_ack.assert_called_once()
    consume(key, 4).basic_reject.assert_called_once_with(1, requeue=False)
    assert send.call_count == 5


def test_existing_savers_no_history():
    seed()
    with account("bob") as bob, account("alice") as alice:
        assert bob.put("/api/saved-wishlists/Alice").is_success
        assert alice.post(
            "/api/wishlists/Alice/items", json={"title": "Tea"}
        ).is_success
    assert not pending()
    worker.reconcile()
    worker.reconcile()
    assert len(pending()) == 1 and pending()[0]["item"] is None


@pytest.mark.parametrize("operation", ["delete", "archive", "expire"])
def test_invalidated_item(monkeypatch, operation):
    key = new_item(monkeypatch)
    sql = {
        "delete": "DELETE FROM items",
        "archive": "UPDATE items SET archived_at='now'",
        "expire": "UPDATE wishlist_outbox SET created=0",
    }
    db.execute(sql[operation])
    db.commit()
    send = Mock()
    monkeypatch.setattr(worker, "deliver", send)
    consume(key).basic_ack.assert_called_once()
    send.assert_not_called()


def test_rollback_cannot_publish(monkeypatch):
    seed()
    with (
        account("bob") as bob,
        account("alice", raise_server_exceptions=False) as alice,
    ):
        assert bob.put("/api/saved-wishlists/Alice").is_success
        monkeypatch.setenv("WISHLIST_NOTIFICATIONS", "1")
        monkeypatch.setattr("app.main.item_json", Mock(side_effect=RuntimeError))
        assert (
            alice.post("/api/wishlists/Alice/items", json={"title": "Tea"}).status_code
            == 500
        )
    assert not pending()
    assert not list(db.execute("SELECT id FROM items"))

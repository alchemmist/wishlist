"""Opt-in PostgreSQL regression: WISHLIST_TEST_POSTGRES_URL points to a disposable server."""
import os
from pathlib import Path
from uuid import uuid4

import psycopg
from psycopg import sql
from psycopg.conninfo import make_conninfo
import pytest

from app.db import connect
from migrations.import_wishlist import transfer


@pytest.mark.parametrize('source_schema', ['current', 'legacy', 'reordered'])
def test_saved_wishlist_postgres_import_and_startup(tmp_path, monkeypatch, source_schema):
    legacy = source_schema == 'legacy'
    url = os.getenv('WISHLIST_TEST_POSTGRES_URL')
    if not url:
        pytest.skip('Set WISHLIST_TEST_POSTGRES_URL for isolated PostgreSQL coverage')
    schema = 'saved_test_' + uuid4().hex
    with psycopg.connect(url, autocommit=True) as admin:
        admin.execute(sql.SQL('CREATE SCHEMA {}').format(sql.Identifier(schema)))
    scoped_url = make_conninfo(url, options=f'-c search_path={schema}')
    try:
        path = tmp_path / 'source.sqlite'
        source = connect(path)
        source.execute("INSERT INTO users(id, sub, username) VALUES (1, 'a', 'Alice'), (2, 'b', 'Bob')")
        if legacy:
            source.execute('DROP TABLE mcp_tokens')
            source.execute('DROP TABLE wishlist_outbox')
            source.execute('DROP TABLE wishlist_bot_commands')
            source.execute('ALTER TABLE items DROP COLUMN archived_at')
            source.execute('DROP TABLE saved_wishlists')
        else:
            source.execute("INSERT INTO items(owner_id, title, archived_at) VALUES (1, 'Old', '2026-01-01T00:00:00+00:00')")
            source.execute("""INSERT INTO wishlist_bot_commands(id,op,issued,due,outcome)
                              VALUES (?, 'wishlistPair', 1, 1, 'conflict')""", (str(uuid4()),))
            if source_schema == 'reordered':
                source.execute('DROP TABLE saved_wishlists')
                source.execute('CREATE TABLE saved_wishlists (owner_id INTEGER NOT NULL REFERENCES users(id), user_id INTEGER NOT NULL REFERENCES users(id), PRIMARY KEY(user_id, owner_id))')
            source.execute('INSERT INTO saved_wishlists(user_id, owner_id) VALUES (1, 2)')
        source.commit()
        source.close()
        transfer(path, scoped_url)
        if legacy:
            with psycopg.connect(scoped_url) as raw:
                raw.execute('DROP TABLE mcp_tokens')
                raw.execute('DROP TABLE wishlist_outbox')
                raw.execute('DROP TABLE wishlist_bot_commands')
                raw.execute('DROP TABLE saved_wishlists')
                raw.execute('ALTER TABLE items DROP COLUMN archived_at')
        monkeypatch.setenv('WISHLIST_DATABASE_URL', scoped_url)
        from fastapi.testclient import TestClient
        from app.main import app
        for _ in range(2):
            with TestClient(app) as visitor:
                response = visitor.get('/api/wishlists/Bob')
                assert response.status_code == 200 and response.json()['saved'] is False
            target = connect(Path('unused'), initialize=False)
            assert target.execute('SELECT COUNT(*) FROM users').fetchone()[0] == 2
            assert target.execute('SELECT COUNT(*) FROM saved_wishlists').fetchone()[0] == (0 if legacy else 1)
            assert target.execute('SELECT COUNT(*) FROM wishlist_bot_commands').fetchone()[0] == (0 if legacy else 1)
            target.close()
        from app.main import app, get_db
        from test_saved_wishlists import account
        def pg_connection():
            connection = connect(Path('unused'), initialize=False)
            try:
                yield connection
                connection.commit()
            except Exception:
                connection.rollback()
                raise
            finally:
                connection.close()
        app.dependency_overrides[get_db] = pg_connection
        try:
            with account('a') as alice:
                from test_mcp import issue, call
                _, headers = issue(alice)
                assert call(headers, 'my_wishlist')['owner']['username'] == 'Alice'
                for _ in range(2):
                    assert alice.put('/api/saved-wishlists/bob').status_code == 200
                assert alice.get('/api/saved-wishlists').json() == {'wishlists': [{'username': 'Bob', 'name': ''}]}
                assert alice.get('/api/wishlists/Bob').json()['saved'] is True
                monkeypatch.setenv('WISHLIST_NOTIFICATIONS', '1')
                payload = {'title': 'Tea', 'request_id': str(uuid4())}
                bob = account('b')
                for _ in range(2):
                    assert bob.post('/api/wishlists/Bob/items', json=payload).is_success
                from app.notification_worker import transaction
                with transaction() as events:
                    assert events.execute('SELECT COUNT(*) FROM wishlist_outbox').fetchone()[0] == 1
                from app import bot_commands, notification_worker
                key = tmp_path / 'key'
                key.write_bytes(b'n' * 32)
                monkeypatch.setattr(notification_worker, 'SIGNING_KEY', key)
                monkeypatch.setenv('OIDC_ISSUER', 'https://issuer.example')
                bot_commands.sweep()
                assert notification_worker.stage_notification()
                command_id, _ = bot_commands.claim()
                assert alice.delete('/api/saved-wishlists/Bob').json() == {'saved': False}
                for _ in range(2):
                    bot_commands.receive(dict(id=command_id, op='wishlistNotify', ok=True, data=dict(status='skipped')))
                with transaction() as events:
                    assert events.execute('SELECT outcome FROM wishlist_bot_commands').fetchone()[0] == 'skipped'
                assert alice.get('/api/saved-wishlists').json() == {'wishlists': []}
                with transaction() as events:
                    assert events.execute('SELECT COUNT(*) FROM wishlist_outbox').fetchone()[0] == 0
                wishlist_url = '/api/wishlists/Alice'
                imported = alice.get(wishlist_url).json()['archived']
                assert [item['title'] for item in imported] == ([] if legacy else ['Old'])
                gift = alice.post(wishlist_url + '/items', json={'title': 'New'}).json()
                path = f"/api/items/{gift['id']}"
                assert alice.put(path + '/archived').is_success
                assert alice.get(wishlist_url).json()['archived'][0]['title'] == 'New'
                bob = account('b')
                public = bob.get(wishlist_url).json()
                assert public['items'] == [] and 'archived' not in public
                assert bob.post(path + '/reserve').status_code == 404
                assert alice.delete(path + '/archived').is_success
                assert bob.post(path + '/reserve').is_success
        finally:
            app.dependency_overrides.pop(get_db, None)
    finally:
        with psycopg.connect(url, autocommit=True) as admin:
            admin.execute(sql.SQL('DROP SCHEMA {} CASCADE').format(sql.Identifier(schema)))

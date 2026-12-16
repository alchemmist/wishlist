import base64
import json
import sqlite3
import pytest
from concurrent.futures import ThreadPoolExecutor

from fastapi.testclient import TestClient
from itsdangerous import TimestampSigner

from app.db import connect
from app.main import app, db


def account(sub, **kwargs):
    client = TestClient(app, **kwargs)
    payload = base64.b64encode(json.dumps({'sub': sub}).encode())
    client.cookies.set('session', TimestampSigner('test').sign(payload).decode())
    return client


def seed():
    for sub, username in [('alice', 'Alice'), ('bob', '\u0411\u043e\u0431'), ('eve', 'Eve')]:
        db.execute('INSERT INTO users(sub, username) VALUES (?, ?)', (sub, username))
    db.commit()


def test_saved_lists_are_private_idempotent_and_follow_renames():
    seed()
    with account('alice') as alice, account('eve') as eve, TestClient(app) as guest:
        for method, url in [('get', '/api/saved-wishlists'), ('put', '/api/saved-wishlists/\u0411\u043e\u0431'), ('delete', '/api/saved-wishlists/\u0411\u043e\u0431')]:
            assert getattr(guest, method)(url).status_code == 401
        assert alice.put('/api/saved-wishlists/aLiCe').status_code == 400
        assert alice.put('/api/saved-wishlists/missing').status_code == 404
        assert alice.put('/api/saved-wishlists/\u0431\u043e\u0431', headers={'origin': 'https://other.invalid'}).status_code == 403
        for _ in range(2):
            assert alice.put('/api/saved-wishlists/\u0431\u043e\u0431').json() == {'saved': True}
        assert alice.get('/api/saved-wishlists').json() == {'wishlists': [{'username': '\u0411\u043e\u0431', 'name': ''}]}
        assert alice.get('/api/wishlists/\u0431\u043e\u0431').json()['saved'] is True
        assert eve.get('/api/saved-wishlists').json() == {'wishlists': []}
        assert eve.delete('/api/saved-wishlists/\u0411\u043e\u0431').status_code == 200
        assert alice.get('/api/wishlists/\u0431\u043e\u0431').json()['saved'] is True
        public = guest.get('/api/wishlists/\u0431\u043e\u0431')
        assert public.json()['saved'] is False
        assert public.json()['can_save'] is False
        assert public.headers['cache-control'] == 'no-store'
        db.execute("UPDATE users SET username = 'Robert', display_name = 'Bob' WHERE sub = 'bob'")
        db.commit()
        with account('alice') as another_session:
            assert another_session.get('/api/saved-wishlists').json() == {'wishlists': [{'username': 'Robert', 'name': 'Bob'}]}
            assert another_session.get('/api/wishlists/Robert').json()['saved'] is True
        for _ in range(2):
            assert alice.delete('/api/saved-wishlists/Robert').json() == {'saved': False}
        assert alice.get('/api/saved-wishlists').json() == {'wishlists': []}
        assert alice.delete('/api/saved-wishlists/missing').status_code == 200


def test_concurrent_saves_have_one_bookmark_and_deletion_cascades():
    seed()
    def save(_):
        with account('alice') as client:
            return client.put('/api/saved-wishlists/\u0411\u043e\u0431').status_code
    with ThreadPoolExecutor(max_workers=4) as pool:
        assert list(pool.map(save, range(8))) == [200] * 8
    assert db.execute('SELECT COUNT(*) FROM saved_wishlists').fetchone()[0] == 1
    db.execute("DELETE FROM users WHERE sub = 'bob'")
    db.commit()
    assert db.execute('SELECT COUNT(*) FROM saved_wishlists').fetchone()[0] == 0


def test_saved_list_migration_preserves_existing_data_and_is_repeatable(tmp_path):
    path = tmp_path / 'old.sqlite'
    connection = connect(path)
    connection.execute('DROP TABLE saved_wishlists')
    connection.execute("INSERT INTO users(sub, username) VALUES ('old', 'Old')")
    connection.commit()
    connection.close()
    for _ in range(2):
        connection = connect(path)
        assert connection.execute('SELECT username FROM users').fetchone()[0] == 'Old'
        assert connection.execute('SELECT COUNT(*) FROM saved_wishlists').fetchone()[0] == 0
        connection.close()


@pytest.mark.parametrize('method', ['put', 'delete'])
def test_failed_commit_never_reports_saved_success(monkeypatch, method):
    import app.main as main
    seed()
    if method == 'delete':
        with account('alice') as client:
            assert client.put('/api/saved-wishlists/\u0411\u043e\u0431').status_code == 200
    original_connect = main.connect

    class FailingCommit:
        def __init__(self, connection):
            self.connection = connection

        def __getattr__(self, name):
            return getattr(self.connection, name)

        def commit(self):
            raise sqlite3.OperationalError('simulated commit failure')

    monkeypatch.setattr(main, 'connect', lambda *args, **kwargs: FailingCommit(original_connect(*args, **kwargs)))
    with account('alice', raise_server_exceptions=False) as client:
        response = getattr(client, method)('/api/saved-wishlists/\u0411\u043e\u0431')
        assert response.status_code == 503
    assert db.execute('SELECT COUNT(*) FROM saved_wishlists').fetchone()[0] == (1 if method == 'delete' else 0)


def test_gift_order_rejects_stale_incomplete_and_foreign_updates():
    seed()
    with account('alice') as alice, account('eve') as eve:
        path = '/api/wishlists/Alice'
        ids = [alice.post(path+'/items', json={'title': title}).json()['id'] for title in ('A','B')]
        payload = {'previous': ids, 'ids': ids[::-1]}
        assert eve.put(path+'/order', json=payload).status_code == 403
        for invalid in (ids[:1], ids[:1]*2, [ids[0], -1]):
            assert alice.put(path+'/order', json={**payload, 'ids': invalid}).status_code == 422
        assert alice.put(path+'/order', json=payload).status_code == 200
        assert alice.put(path+'/order', json=payload).status_code == 409
        assert [i['id'] for i in eve.get(path).json()['items']] == ids[::-1]


def test_fulfilled_wishes_are_private_and_restored_without_reservations():
    seed()
    url = '/api/wishlists/Alice'
    with account('alice') as owner, account('eve') as viewer, TestClient(app) as guest:
        ids = [owner.post(url + '/items', json={'title': title}).json()['id'] for title in ('A', 'B', 'C')]
        gift = f'/api/items/{ids[1]}'
        archive = gift + '/fulfilled'
        assert viewer.post(gift + '/reserve').is_success
        assert viewer.put(archive).status_code == 403
        assert guest.put(archive).status_code == 401
        stamp = owner.put(archive).json()['fulfilled_at']
        assert stamp and owner.put(archive).json()['fulfilled_at'] == stamp
        for other in (viewer, guest):
            data = other.get(url).json()
            assert 'fulfilled' not in data and [i['title'] for i in data['items']] == ['A', 'C']
            assert other.post(gift + '/reserve', json={'name': 'Guest'}).status_code == 404
        assert viewer.delete(archive).status_code == 403
        assert owner.put(url + '/order', json={'previous': ids[::2], 'ids': ids[::-2]}).is_success
        assert owner.patch(gift, json={'title': 'Updated'}).json()['fulfilled_at'] == stamp
        assert owner.put(f'/api/items/{ids[0]}/fulfilled').is_success
        assert [i['title'] for i in owner.get(url).json()['fulfilled']] == ['A', 'Updated']
        assert owner.delete(archive).is_success
        data = owner.get(url).json()
        assert [i['title'] for i in data['items']] == ['C', 'Updated']
        assert not data['items'][-1]['reserved']


def test_failed_fulfillment_rolls_back_reservation_and_releases_writer():
    seed()
    url = '/api/wishlists/Alice'
    with account('alice', raise_server_exceptions=False) as owner, account('eve') as viewer:
        item = owner.post(url + '/items', json={'title': 'Lamp'}).json()
        path = f"/api/items/{item['id']}"
        assert viewer.post(path + '/reserve').is_success
        db.execute("""CREATE TRIGGER fail_fulfillment BEFORE UPDATE OF fulfilled_at ON items
                      BEGIN SELECT RAISE(ABORT, 'simulated failure'); END""")
        db.commit()
        try:
            assert owner.put(path + '/fulfilled').status_code == 500
            assert owner.get(url).json()['items'][0]['reserved'] is True
        finally:
            db.execute('DROP TRIGGER fail_fulfillment')
            db.commit()
        assert owner.put(path + '/fulfilled').is_success

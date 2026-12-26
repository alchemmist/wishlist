import base64
import io
import json

from fastapi.testclient import TestClient
from itsdangerous import TimestampSigner
from PIL import Image

from app.main import app, db


URL = '/api/mcp'
TOKENS = URL + '/tokens'


def account(name):
    db.execute('INSERT INTO users(sub,username) VALUES (?,?)', (name, name))
    db.commit()
    client = TestClient(app, headers={'X-Wishlist-Settings': '1'})
    payload = base64.b64encode(json.dumps({'sub': name}).encode())
    client.cookies.set('session', TimestampSigner('test').sign(payload).decode())
    return client


def issue(client):
    response = client.post(TOKENS, headers={'X-Wishlist-Settings': '1'}, json={'label': 'Laptop'})
    assert response.status_code == 201 and response.headers['cache-control'] == 'no-store'
    data = response.json()
    return data['id'], {'Authorization': 'Bearer ' + data['token']}


def rpc(headers, method, **params):
    message = {'jsonrpc': '2.0', 'id': 0, 'method': method, 'params': params}
    response = TestClient(app).post(URL, headers=headers, json=message)
    assert 'set-cookie' not in response.headers
    return response.json()


def call(headers, tool, **args):
    result = rpc(headers, 'tools/call', name=tool, arguments=args)['result']
    assert not result.get('isError'), result
    return json.loads(result['content'][0]['text'])


def test_session_and_credentials_are_separate():
    alice, bob = account('Alice'), account('Bob')
    key, headers = issue(alice)
    assert alice.post(URL, json={}).status_code == 401
    assert TestClient(app).get(TOKENS, headers=headers).status_code == 401
    assert alice.post(TOKENS, headers={'Origin': 'https://other.invalid'}, json={'label': 'x'}).status_code == 403
    assert bob.get(TOKENS).json() == {'tokens': []}
    assert 'token' not in alice.get(TOKENS).json()['tokens'][0]
    assert db.execute('SELECT digest FROM mcp_tokens').fetchone()[0] not in headers['Authorization']
    bob.delete(f'{TOKENS}/{key}')
    assert call(headers, 'my_wishlist')['owner']['username'] == 'Alice'
    alice.delete(f'{TOKENS}/{key}')
    assert alice.post(URL, headers=headers, json={}).status_code == 401
    _, headers = issue(alice)
    db.execute('UPDATE mcp_tokens SET expires=0')
    db.commit()
    assert alice.post(URL, headers=headers, json={}).status_code == 401


def test_transport_and_discovery():
    _, h = issue(account('Alice'))
    assert rpc(h, 'initialize', protocolVersion='2025-06-18')['result']['protocolVersion'] == '2025-06-18'
    assert rpc(h, 'ping')['result'] == {}
    assert TestClient(app).post(URL, headers=h, json={'jsonrpc': '2.0', 'method': 'notifications/initialized'}).status_code == 202
    tools = rpc(h, 'tools/list')['result']['tools']
    assert len(tools) == 15 and all(t['inputSchema']['type'] == 'object' for t in tools)
    assert rpc(h, 'tools/call', name='add_item', arguments={'title': 'x', 'username': 'Bob'})['error']['code'] == -32602
    assert rpc(h, 'tools/call', name='delete_item', arguments={'item_id': True})['error']['code'] == -32602
    assert rpc(h, 'tools/call', name='issue_token')['error']['code'] == -32602
    assert rpc(h, 'unknown')['error']['code'] == -32601


def test_wishlist_workflow_and_permissions():
    _, a = issue(account('Alice'))
    _, b = issue(account('Bob'))
    item = call(a, 'add_item', title='Book')['id']
    assert call(a, 'edit_item', item_id=item, title='Books')['title'] == 'Books'
    assert call(a, 'reorder_items', previous=[item], ids=[item])['saved']
    assert rpc(b, 'tools/call', name='delete_item', arguments={'item_id': item})['result']['isError']
    assert call(b, 'save_wishlist', username='Alice')['saved']
    assert call(b, 'saved_wishlists')['wishlists'][0]['username'] == 'Alice'
    assert not call(b, 'unsave_wishlist', username='Alice')['saved']
    assert call(b, 'reserve', item_id=item)['reserved']
    assert not call(b, 'release', item_id=item)['reserved']
    assert call(a, 'archive_item', item_id=item)['archived_at']
    assert not call(b, 'get_wishlist', username='Alice')['items']
    assert call(a, 'restore_item', item_id=item)['archived_at'] is None
    stream = io.BytesIO()
    Image.new('RGB', (300, 300)).save(stream, 'PNG', compress_level=0)
    photo = call(a, 'add_photo', item_id=item, content_type='image/png', data=base64.b64encode(stream.getvalue()).decode())
    assert photo['id'] and not call(a, 'set_photos', item_id=item, ids=[])['photos']
    assert call(a, 'delete_item', item_id=item)['deleted'] == item


def test_mcp_envelope_and_protocol_limits():
    from app.middleware import MCP_JSON_LIMIT

    _, headers = issue(account('Alice'))
    version = rpc(headers, 'initialize', protocolVersion='2025-03-26')['result']['protocolVersion']
    assert version == '2025-11-25'
    client = TestClient(app, headers={**headers, 'Content-Type': 'application/json'})
    assert client.post(URL, headers={'MCP-Protocol-Version': '2025-03-26'}, json={}).status_code == 400
    ping = b'{"jsonrpc":"2.0","id":1,"method":"ping"}'.ljust(MCP_JSON_LIMIT)
    assert client.post(URL, content=ping).json()['result'] == {}
    assert client.post(URL, content=ping + b' ').status_code == 413
    assert client.post(URL, content=iter([ping, b' '])).status_code == 413

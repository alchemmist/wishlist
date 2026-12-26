"""Personal credentials and stateless Streamable HTTP (JSON responses only)."""
import hashlib
import json
import secrets
import time
from contextlib import contextmanager
from uuid import uuid4

from fastapi import HTTPException, Request, Response
from pydantic import BaseModel, Field, ValidationError
from starlette.concurrency import run_in_threadpool


class TokenSpec(BaseModel):
    label: str = Field(min_length=1, max_length=64, pattern=r'\S')
    days: int = Field(default=90, ge=1, le=365)


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def issue(spec, user, db):
    token = 'wlp_' + secrets.token_urlsafe(32)
    metadata = dict(id=uuid4().hex, label=spec.label.strip(), expires=int(time.time()) + spec.days * 86400)
    db.execute('INSERT INTO mcp_tokens(id,user_id,digest,label,expires) VALUES (?,?,?,?,?)',
               (metadata['id'], user['id'], digest(token), metadata['label'], metadata['expires']))
    return {**metadata, 'token': token}


def authenticate(request, db):
    scheme, _, token = request.headers.get('authorization', '').partition(' ')
    if scheme.lower() == 'bearer' and token.startswith('wlp_'):
        user = db.execute('''SELECT users.sub, users.username FROM users
            JOIN mcp_tokens ON users.id=mcp_tokens.user_id WHERE digest=? AND expires>?''',
            (digest(token), int(time.time()))).fetchone()
        if user:
            return dict(user)
    raise HTTPException(401, 'Valid MCP token required', headers={'WWW-Authenticate': 'Bearer'})


VERSIONS = ('2025-11-25', '2025-06-18', '2025-03-26')


def error(code, message, identifier=None):
    return {'jsonrpc': '2.0', 'id': identifier, 'error': {'code': code, 'message': message}}


def dispatch(message, actor, db, tools):
    if not isinstance(message, dict) or message.get('jsonrpc') != '2.0' or not isinstance(message.get('method'), str):
        return error(-32600, 'Invalid request')
    method = message['method']
    if 'id' not in message:
        return Response(status_code=202)
    identifier = message['id']
    if type(identifier) not in (int, str):
        return error(-32600, 'Invalid request')
    params = message.get('params', {})
    if not isinstance(params, dict):
        return error(-32602, 'Invalid parameters', identifier)
    if method == 'initialize':
        version = params.get('protocolVersion')
        result = {'protocolVersion': version if version in VERSIONS else VERSIONS[0],
                  'capabilities': {'tools': {}}, 'serverInfo': {'name': 'wishlist', 'version': '1.0.0'}}
    elif method == 'ping':
        result = {}
    elif method == 'tools/list':
        result = {'tools': [{'name': name, 'description': description, 'inputSchema': model.model_json_schema()}
                            for name, (description, model, _) in tools.items()]}
    elif method == 'tools/call':
        name = params.get('name')
        if not isinstance(name, str) or name not in tools:
            return error(-32602, 'Unknown tool', identifier)
        _, model, handler = tools[name]
        arguments = params.get('arguments', {})
        try:
            if not isinstance(arguments, dict) or arguments.keys() - model.model_fields.keys():
                return error(-32602, 'Unexpected arguments', identifier)
            args = model.model_validate_json(json.dumps(arguments), strict=True)
        except ValidationError as exc:
            field = '.'.join(map(str, exc.errors()[0]['loc']))
            return error(-32602, f'Invalid argument: {field}', identifier)
        # Never change the browser session or issue a cookie for the token owner.
        identity = Request({'type': 'http', 'method': 'POST', 'session': {'sub': actor['sub']}})
        try:
            value = handler(args, identity, db, actor['username'])
            result = {'content': [{'type': 'text', 'text': json.dumps(value, ensure_ascii=False)}]}
        except HTTPException as exc:
            db.rollback()
            result = {'isError': True, 'content': [{'type': 'text', 'text': str(exc.detail)}]}
    else:
        return error(-32601, 'Method not found', identifier)
    return {'jsonrpc': '2.0', 'id': identifier, 'result': result}


async def transport(request: Request, get_db, tools):
    def authorized():
        with contextmanager(get_db)() as db:
            return authenticate(request, db)

    # Authenticate before reading potentially large inline photos, without holding a pool slot.
    await run_in_threadpool(authorized)
    if request.headers.get('mcp-protocol-version', VERSIONS[0]) not in VERSIONS:
        raise HTTPException(400, 'Unsupported protocol version')
    if request.headers.get('content-type', '').partition(';')[0].strip().lower() != 'application/json':
        raise HTTPException(415, 'Expected application/json')
    body = await request.body()

    def execute():
        try:
            message = json.loads(body)
        except (ValueError, RecursionError):
            return error(-32700, 'Parse error')
        with contextmanager(get_db)() as db:
            return dispatch(message, authenticate(request, db), db, tools)

    return await run_in_threadpool(execute)

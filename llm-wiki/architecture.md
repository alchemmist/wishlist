# Архитектура и security invariants

## Карта кода

| Путь | Ответственность |
| --- | --- |
| `app/main.py` | routes, schemas, session/OIDC, CRUD, ordered photos, reservations, media, browser relay |
| `app/db.py` | SQLite connections/schema/migrations, normalization, guest identity |
| `app/storage.py` | safe keys, validation, local/S3 persistence, multipart, cleanup, derivative lookup |
| `app/images.py` | private optimizer client, streamed output verification, atomic bounded media cache |
| `app/middleware.py` | body limits и authentication до uncapped upload body read |
| `app/telemetry.py` | sanitized spans/logs, private metrics, inventory, bounded browser ingestion |
| `static/app.js` | editor, saving/recovery, reservations, gallery, full-master zoom |
| `static/photos.js` | preview scheduling, warmup/cache, selected/background priorities |
| `static/telemetry.js` | content-free browser spans, relay, resource/server trace links |
| `static/index.html`, CSS | card layout, picker, accessibility, activity island |
| `services/image-optimizer/` | core Node HTTP adapter + Sharp0.35.5, package lock/native contracts |
| `tests/e2e_server.py` | isolated app/OIDC provider; никогда не production auth bypass |

Если имя/граница модуля изменились, обновить эту карту. Версии библиотек брать из
requirements/package locks, а не полагаться на старый номер из переписки.

## Данные и API

- `users`: Authentik subject/username; `items`: owner, metadata, legacy cover,
  `creation_key` для UUID-idempotent create; `item_images`: ordered photo IDs/keys.
- Links, guests и reservations — отдельные сущности. HTTP(S) links максимум20,
  unsafe schemes отвергаются; title/price/description валидируются сервером.
- `GET /api/me`, `GET /api/wishlists/{username}` — account/list.
- `POST /api/wishlists/{username}` — create; `PATCH /api/items/{id}` — metadata.
- `PUT /api/items/{id}/images/{uuid}` — idempotent image upload.
- `PATCH /api/items/{id}/images` — ordered IDs и удаления; первый ID — cover.
- Старые `/image` endpoints сохраняют compatibility: POST заменяет gallery одним
  фото, DELETE убирает все. Не удалять legacy paths без сознательной миграции.
- `GET /media/{key}` — full; `?preview=1&v=2` — производная.
- `POST /api/telemetry/traces` — bounded allowlisted JSON, не raw OTLP proxy.
- Точные routes/methods/schema проверять в main.py/OpenAPI; эта карта не новый контракт.

## SQLite

Один authoritative SQLite volume, WAL, per-request connections, rollback/close.
Не возвращать shared concurrent request connection. `BEGIN IMMEDIATE` защищает
write races/reservations. `UNICODE_NOCASE`/normalization обеспечивают case-insensitive
Unicode uniqueness. Миграции объединяют только гостей с переносом броней;
конфликт owner usernames должен остановить запуск, а не слить аккаунты.
OIDC callback DB writes вынесены в threadpool: синхронный DB wait в event loop
раньше приводил к `sqlite3.OperationalError: database is locked`.
Миграции ordered photos сохраняют старый cover без копирования S3 originals.
Backup работающей WAL-базы — SQLite backup API, не самостоятельный DB file copy.

## OIDC, session, reservations

Authlib: подпись ID token, issuer, audience, expiry, state, nonce, PKCE S256,
userinfo-sub agreement. Не заменять проверку JWT простым decode.
Signed HttpOnly session; после входа identity по sub, временно state во время login.
Для HTTPS обязателен сильный стабильный SESSION_SECRET. Authorization по owner ID,
не по введённому display name. Login policy/group `app-wishlist-user` — в Authentik,
не дублирующий самодельный group gate в этом приложении.
Authenticated reservation identity берётся из session, supplied name игнорируется.
Гость вводит имя; Unicode case-insensitive identity. Чужую бронь снять нельзя.
Guest name не сильное доказательство личности: угадывание имён остаётся риском.

## Security и storage

CSRF/origin checks, CSP/security headers, no-store для чувствительных API/session.
Не использовать DOM named properties вроде `form.title` (это уже ломало editor).
S3 credentials заданы вместе; bucket существует заранее, startup не создаёт bucket.
Safe object keys, явные timeouts/retries, closing response bodies, missing vs outage
различаются. Write/DB reconciliation и best-effort orphan cleanup — не полноценная
распределённая транзакция. Обещать transactional rollback S3+SQLite нельзя.

Поддерживаемые фото JPEG/PNG/WebP/GIF. Проверка контейнера не должна декодировать
неограниченный массив pixels в web process. Upload spooling, S3 streaming/multipart,
отдельный CPU/memory-isolated codec. Обычный JSON capped256KiB; фото/picture-order
не должны вновь получить прежние count/body caps. Auth session проверяется до
uncapped body read; owner authorization на route всё равно обязательна.

Подробности производных/cache и physical bounds — [images.md](images.md).

### PostgreSQL port, 2026-11-21

Opt in with `WISHLIST_DATABASE_URL`; without it existing SQLite behavior is retained. Provision an empty UTF-8 PostgreSQL database, then run `DATABASE_URL=… python migrations/import_wishlist.py <sqlite-path>` with the URL supplied via a Secret, not in shell history. The importer uses a consistent read transaction and a single target transaction, verifies every row, adds Python NFKC/casefold lookup keys and reseeds identities. A per-database transaction advisory lock serializes app writers, including reserve/release. Rehearsal on a read-only live PVC: all 100 rows matched on isolated PostgreSQL 18. A separate synthetic simultaneous two-guest HTTP reservation returned 200/409. This is not a production switch receipt.

### Saved friends' wishlists (issue #1, 2026-12-10)

`saved_wishlists` uses a composite primary key `(user_id, owner_id)`, cascading
foreign keys to users, and a CHECK constraint rejecting self-bookmarks. Private
bookmarks follow owner renames. SQLite/PostgreSQL create the additive schema at
startup; PostgreSQL uses the existing transaction advisory lock. Existing data
is preserved.

`GET /api/saved-wishlists` returns bookmarks for the current OIDC session only.
`PUT/DELETE /api/saved-wishlists/{username}` are idempotent and accept no user_id.
PUT rejects self-bookmarks and missing owners. Wishlist responses include
viewer-specific `saved` and `can_save`; no-store and CSRF protection remain.
SQLite-to-PostgreSQL import preserves bookmarks and accepts older databases
without this table.

DELETE intentionally returns `200 {saved:false}` even when the owner no longer
exists: it confirms the requested final state, not wishlist existence. GET
wishlist returns 404 for a missing owner, and PUT rejects that owner. This
contract supports safe retries after a lost response.

PUT/DELETE saved-wishlist handlers explicitly commit before returning success.
Request-scoped dependency cleanup alone runs too late to replace an already-sent
200 response if commit fails. Both mutation paths now return 503 on a database
commit failure; rollback preserves the previous bookmark state.

### Private archived wishes (issue #8)

`items.archived_at` is nullable ISO-8601 UTC text on both databases. Startup adds the column; the importer copies it when present. Only owners receive a `archived` array, newest first. Public snapshots filter archived items in SQL. PUT and DELETE `/api/items/{id}/archived` are owner-only and idempotent. Archiving clears the reservation under the same writer lock used for bookings. Restore appends to the active list. Neither operation rewrites media. As with deletion from a public list, hiding an entry does not revoke previously shared or cached media URLs.

The request-scoped `get_db` dependency rolls back exceptions and closes the connection in `finally`, including rejected ownership checks. A failure-injection test aborts the timestamp write after reservation deletion and verifies both rollback and subsequent writer access.

## Saved wishlist notifications (staged)

`WISHLIST_NOTIFICATIONS=1` enables new intents. `app/notifications.py` inserts them in the save or first item insert transaction. Replays update metadata without generating events. Each random event ID refers to a follower/owner edge; deleting that edge or the item cascades to pending intents. The worker checks current data just before dispatch. An already dispatched HTTP request cannot be recalled. No notification history is synthesized from existing items.

`python -m app.notification_worker` runs in a single sidecar. Every five minutes it reconciles distinct savers for automatic bot preferences, including existing users and late links. A missing preference can also be initialized during delivery. Manual opt-out belongs to the bot and is never reset on unsave. Delivery requires a confirmed bot identity link. Never use matching usernames.

Common `wishlist` vhost: persistent mandatory publish with confirms to `events` / `work`; manual acknowledgements, prefetch one. Only the opaque ID and attempt number travel through RabbitMQ. After confirm the DB retains the event for a five-minute recovery lease. Failure to confirm leaves it due. Failed bot calls release the job after 5, 20, 80 and 320 seconds, then reject to `dead`. A crash can consume an attempt. A stale delivery cannot advance the retry counter. One-day expiry, no guaranteed exactly-once delivery. Monitor age, retries and dead letters. On shutdown keep the outbox, broker data and bot receipts. See homelab `docs/data/rabbitmq/README.md` for staged activation and rollback.

Test with `python -m pytest -q`; only use a disposable PostgreSQL instance for `WISHLIST_TEST_POSTGRES_URL`. For an isolated AMQPS rehearsal provision synthetic credentials, a trusted CA and an empty disposable tenant. Verify mandatory returns without a binding first, then confirmed delivery on `work` through a test bot with fake Telegram. Confirm an unsave removes pending intents, a repeated ID sends at most once and blocked traffic never blocks item creation.

### Telegram account settings

The notification flag also exposes Notifications in the signed-in account menu and an optional first-save suggestion per browser and username. `POST /api/telegram` requires a session, same-origin protections and `X-Wishlist-Settings: 1`. Only server-side session data determines the issuer-bound subject. The API signs with `/run/notify/pairing`, never the worker key. The API creates a 32-byte random challenge, sends only its SHA-256 digest and checks the bot name proof before generating the Telegram link and QR locally. No external QR service. The browser polls pending status while the dialog is open; closing does not cancel. Reopen to replace or cancel. Tokens are valid for ten minutes and should not be shared. Telegram confirmation and unlinking live in Socrat Bot. An uncertain change requires a status refresh, not a blind retry. Never log payloads. No production pairing or legacy import is required to run tests.

## MCP personal access

`/api/mcp` accepts up to 4 MiB per JSON request (declared or streamed); browser multipart uploads are unaffected. `app/mcp_access.py` authenticates before reading inline images and rechecks after receipt, using separate short-lived database scopes. `MCP_TOOLS` in `app/main.py` calls existing handlers with a separate request identity, never mutating a browser session. Keep `/api/mcp/tokens` session-only with the settings header. Both startup schemas and the SQLite → PostgreSQL importer include `mcp_tokens`. See the README for client configuration and `tests/test_mcp.py` for protocol and access boundaries.

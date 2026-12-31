# Request and state boundaries

[Task router](README.md) · [Change recipes](development.md) · [Failure lookup](symptoms.md)

## Serving a page

```mermaid
flowchart LR
  Browser -->|document and assets|Frontend[frontend or main]
  Browser -->|account, list, writes, media|API[main]
  Client -->|MCP|API
  API --> DB[(SQLite or PostgreSQL)]
  API --> Store[local media or S3]
  API -->|optional conversion|Sharp
  Worker --> DB
  Worker <--> RabbitMQ
  RabbitMQ <-->|AMQP mode|Bot
  Worker -->|HTTP mode|Bot
  API -->|HTTP mode pairing|Bot
```

- [Dockerfile](../Dockerfile) packages Python and Node together but starts only `app.main:app`. [main](../app/main.py) owns `/` (signed-in redirect or guest document), login/logout, API and media. It also registers the username page and mounts static assets. [frontend](../app/frontend.py) can serve `/{username}` and `/static` independently, **not** `/` or the API. Its document is read at import, not per request; restart after HTML changes. Both use `document_response` for trace context and `secure_response` for CSP and framing restrictions.
- [Browser `load`](../static/app.js) renders data, not server-side HTML. `GET /api/me` resolves the session; `GET /api/wishlists/{username}` computes its own viewer. Never share-cache that response: even public lists vary by session. Main sets no-store outside media/static. [Telemetry](../OBSERVABILITY.md) connects navigation to backend phases; [browser spans](../static/telemetry.js) go through a validated relay, not an arbitrary OTLP proxy.
- [Settings and asynchronous delivery](integrations.md) use separate identities. No broker round trip is needed to create a gift. [Image conversion](images.md) by contrast runs on the upload path when enabled.

## Identity

`PUBLIC_URL` governs write Origin comparison; cross-site Fetch Metadata also rejects writes. [Body middleware](../app/middleware.py) checks signed session presence before uncapped gallery requests; that is **not** ownership. Check `require_owner` against numeric user ID. Keep session handling outside the body guard. See [configuration](development.md).

`/login` → Authentik → `/login/callback`: Authlib handles state, S256 PKCE, signature, nonce and token claims. The callback also requires matching userinfo and ID-token subjects. `preferred_username` falls back to `nickname`; `valid_username` gates the URL. A threadpool write upserts by `sub`, commits, then replaces session contents with `sub`. A conflicting username is not permission to merge accounts. Keep blocking DB work off the callback event loop (historical lock contention). Access policy belongs in Authentik. See [auth regressions](../tests/test_audit.py).

## Database lifecycle

[connect](../app/db.py) selects PostgreSQL for nonempty `WISHLIST_DATABASE_URL`, otherwise `DATA_DIR/wishlist.sqlite`. That selection is independent of object storage. Do not infer the live writer from old PVC evidence.

| Boundary | SQLite | PostgreSQL |
| --- | --- | --- |
| Initialization | Main import initializes schema, WAL and upgrades, including legacy covers. Each connection enables foreign keys, busy timeout and `UNICODE_NOCASE`. | Main lifespan initializes before traffic. Requires base tables: startup alters `items` and applies `ADDITIVE_SCHEMA`, not a fresh database bootstrap. |
| Identity | Python NFKC + casefold collation; migration can unite duplicate guests and reassign reservations, not merge owners. | Explicit `username_key` / `name_key` use the same Python normalization, including during import. |
| Writes | `BEGIN IMMEDIATE` before race-sensitive read/modify/write decisions. | [Postgres.execute](../app/pg.py) maps that exact string to a transaction advisory lock; leading INSERT/UPDATE/DELETE also lock. A leading WITH is **not** recognized as a write: acquire explicitly as in `postgres_reservation`. SQL `?` replacement is textual. |
| List read | Owner/viewer lookups, joined items and bookings, batched links, photo lookup per item. | One snapshot query: LEFT JOIN keeps empty owners; separate arrays avoid links × photos multiplication. |

`get_db` opens with `initialize=False`, commits on normal exit, rolls back exceptions and closes (returns the PostgreSQL slot to a process pool of 2–8). Do not share the startup SQLite handle between requests. Explicitly commit before success when failure must change the response; see [bookmark regression](decisions.md). Worker transactions are independent. For backup use SQLite's backup API, not a bare live WAL database copy.

[Importer](../migrations/import_wishlist.py) uses **DATABASE_URL**, not the runtime variable. It expects an empty UTF-8 target, applies [base SQL](../migrations/wishlist-postgres.sql), copies a read-only SQLite snapshot by column name, compares content and reseeds identities in a single target transaction. Optional old-source omissions: bookmarks, outbox, [bot ledger](integrations.md#bot-commands), tokens. Preserve the ledger and outbox together; reconcile before resuming publishers after a restore. Integrity, FK and table-set checks use assertions (do not use `-O`). Rows materialize in memory. This copies references, not media; snapshot consistency does not capture subsequent writes. Historical rehearsal: 100 rows matched on isolated PostgreSQL 18 and concurrent synthetic bookings returned 200/409; not a cutover receipt.

## Gift lifecycle

Routes and serializers: [main](../app/main.py). Browser behavior: [editor](frontend.md). MCP also invokes these handlers.

1. Owner `POST /api/wishlists/{username}/items` with `ItemIn`. `request_id` is an optional UUID; retry with the **same** value to reuse `(owner_id, creation_key)`. This updates metadata and replaces links, not a cached response. Only a fresh insert fans out [outbox intents](integrations.md). Without the key a retry can create another item.
2. `PATCH /api/items/{id}` is metadata **replacement**: title required after trimming; omitted price, description and links clear. `safe_links` validates HTTP(S); the model caps links at 20. No photo synchronization required. [Gallery contract](images.md) is separate.
3. `PUT /api/wishlists/{username}/order` compares `previous` to all active IDs sorted by position then ID under the writer lock. `ids` must be a permutation. [orderHandle](../static/order.js) reads DOM order and holds busy through settlement. This is not the photo deletion protocol.
4. Owner PUT/DELETE `/api/items/{id}/archived` are idempotent. First archive clears reservations and sets `archived_at` in one transaction. Restore appends to active order, without restoring bookings. `wishlist_sections` gives owners a newest-first archive; both SQL paths exclude it for others. Neither operation revokes media URLs. `DELETE /api/items/{id}` instead removes the item and attempts storage cleanup.

## Reservation identity

POST `/api/items/{id}/reserve` or `/release` locks before deciding. Missing or archived → 404; owner → 403. Signed-in viewers use their current username regardless of supplied name (an invalid body can still fail schema validation); guests supply a name. Both map to `guests`, **not** a reservation FK to the OIDC subject. Whitespace is collapsed and comparison normalized. A guessed name is not proof of identity; do not assume reservations follow renames like bookmarks.

One booking per item. Same guest reserve succeeds again; another gets 409. Absent or mismatched release returns 403. PostgreSQL uses guarded CTEs; SQLite checks then writes. `item_json` exposes `reserved_by` only to owners of reserved gifts, `can_release` when computed for signed-in nonowners. The [switch](../static/app.js) is optimistic; [wait for settlement](operations.md#reservation-regression-synchronization-2026-12-11) before testing persistence. See [reservation tests](../tests/test_reserve.py).

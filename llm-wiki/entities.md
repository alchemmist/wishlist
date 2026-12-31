# Find a concept by name

[Tasks](README.md) · [Errors](symptoms.md)

| Entity or alias | Start here | Source |
| --- | --- | --- |
| ASGI, `app.main:app`, `app.frontend:app`, document traceparent | [Page flow](architecture.md#serving-a-page) | [main](../app/main.py), [frontend](../app/frontend.py), [container](../Dockerfile) |
| Authentik, Authlib, `users.sub`, `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `PUBLIC_URL`, `SESSION_SECRET` | [Identity](architecture.md#identity) | [callback](../app/main.py) |
| `DATA_DIR`, WAL, `UNICODE_NOCASE`, `ADDITIVE_SCHEMA`, `get_db` | [DB lifecycle](architecture.md#database-lifecycle) | [connect](../app/db.py) |
| `WISHLIST_DATABASE_URL`, psycopg, advisory lock, `Postgres` | [Writer rules](architecture.md#database-lifecycle) | [adapter](../app/pg.py) |
| `DATABASE_URL`, `transfer`, `WISHLIST_TEST_POSTGRES_URL` | [Migration tests](development.md) | [importer](../migrations/import_wishlist.py), [SQL](../migrations/wishlist-postgres.sql) |
| `items`, wish, `ItemIn`, links, `request_id`, `creation_key`, fulfilled, `archived_at` | [Gift lifecycle](architecture.md#gift-lifecycle) | [handlers](../app/main.py) |
| `GiftOrder`, six-dot handle, `position`, `previous` | [Order](architecture.md#gift-lifecycle) | [orderHandle](../static/order.js) |
| `guests`, `reservations`, `reserved_by`, `can_release` | [Booking](architecture.md#reservation-identity) | [API](../app/main.py), [saveReservation](../static/app.js) |
| Composer, sheet, Dynamic Island, `save-progress` | [UI](frontend.md) | [HTML](../static/index.html), [CSS](../static/style.css), [JS](../static/app.js) |
| `item_images`, `PhotoOrder`, cover, `image_key`, legacy `/image` | [Gallery writes](images.md#gallery-contract) | [add_photo](../app/main.py), [body guard](../app/middleware.py) |
| RustFS, `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_PUBLIC_BASE` | [Media](images.md) | [Store](../app/storage.py) |
| `IMAGE_OPTIMIZER_URL`, `OPTIMIZER_PORT`, Sharp/libvips, `MediaCache`, v2 | [Derivatives](images.md) | [client](../app/images.py), [server](../services/image-optimizer/server.cjs) |
| medium-zoom, story zones, warmup | [Gallery loading](frontend.md#gallery-loading) | [scheduler](../static/photos.js), [vendor](../static/vendor/zoom.js) |
| `saved_wishlists`, friends, followers, `can_save` | [Bookmarks](integrations.md#follow-an-owner) | [routes](../app/main.py) |
| `WISHLIST_NOTIFICATIONS`, `wishlist_outbox`, AMQPS, `events`, `work` | [Retry lifecycle](integrations.md#outbox-and-worker) | [enqueue](../app/notifications.py), [worker](../app/notification_worker.py) |
| `WISHLIST_BOT_TRANSPORT`, `wishlist_bot_commands`, `bot-wishlist`, `wishlistNotify`, `wishlistPair`, `results` | [Bot ledger](integrations.md#bot-commands) · [Cutover](operations.md#bot-transport-cutover) | [Commands](../app/bot_commands.py), [TLS adapter](../app/bot_amqp.py) |
| Socrat Bot, Telegram, QR, `X-Wishlist-Settings` | [Pairing](integrations.md#account-settings) | [Command](../app/pairing.py) |
| `WISHLIST_MCP_TOKEN` (client), `mcp_tokens`, `MCP_TOOLS`, Bearer, JSON-RPC, `VERSIONS` | [MCP](integrations.md#mcp-transport) | [dispatch](../app/mcp_access.py), [registry](../app/main.py) |
| OTel, `METRICS_PORT`, `APP_VERSION`, `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, Tempo | [Telemetry](../OBSERVABILITY.md) | [server](../app/telemetry.py), [browser](../static/telemetry.js) |
| `PYTHON`, `E2E_PORT`, Playwright | [Tests](development.md) | [profiles](../playwright.config.js), [provider](../tests/e2e_server.py) |
| QG, Quality Graph, Harbor, deploy-to-socrat | [CI](../CI.md) | [graph](../qg.yaml), [release](../.github/workflows/deploy.yaml) |
| Kosm, PR-Beta, `KOSM_POSTGRES_DSN` | [Previews](operations.md#pr-beta-workflows) | [start](../.github/beta/start.sh), [seed](../.github/beta/prepare_postgres.py) |

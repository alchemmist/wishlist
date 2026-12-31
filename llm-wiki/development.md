# Local development and change recipes

[Setup](../README.md#local-development) · [Failure lookup](symptoms.md) · [Required checks](../CI.md)

## Isolate first

Use Python 3.13 with [dev requirements](../requirements-dev.txt) and Node 24. If the checkout's environment is stale, use `uv run --python 3.13 --with-requirements requirements-dev.txt python -m pytest -q` rather than repairing another user's environment in place.

Use a clean shell without deployment settings, credentials or exporters. In particular **unset** `WISHLIST_DATABASE_URL`, `WISHLIST_TEST_POSTGRES_URL`, `WISHLIST_NOTIFICATIONS` and `WISHLIST_BOT_TRANSPORT` before ordinary tests. [conftest](../tests/conftest.py) sets temporary data and blanks S3/OIDC/optimizer, but does not clear the runtime database selector. It deletes fixture rows before each test. The [E2E server](../tests/e2e_server.py) also inherits environment variables. Never aim either at real data.

```sh
.venv/bin/python -m pytest -q
npm ci
npx playwright install chromium firefox webkit
PYTHON=.venv/bin/python npm run test:e2e
# Focused example, not a substitute for the four profiles:
PYTHON=.venv/bin/python npx playwright test --project desktop-firefox --grep 'reservation|archive'
npm --prefix services/image-optimizer ci
npm --prefix services/image-optimizer test
```

[Playwright](../playwright.config.js) starts local app/provider on `E2E_PORT` (default 19421) and the next port. Change the pair on conflict. Inspect ignored traces/screenshots locally, use synthetic images and mocked clipboard. [PostgreSQL tests](../tests/test_saved_postgres.py) skip without `WISHLIST_TEST_POSTGRES_URL`; only supply a disposable instance, as they create and drop schemas. Report skipped coverage separately.

## Configuration ownership

[main](../app/main.py) reads web configuration at import. Set `PUBLIC_URL` to the actual origin, use a stable `SESSION_SECRET` (required for HTTPS; otherwise a missing key becomes process-random), and configure OIDC as in [setup](../README.md#local-development). Use a temporary `DATA_DIR` for local runs; it also holds local media and cache. Restart after changing settings. [Database selectors](architecture.md#database-lifecycle), [media modes](images.md), [notification mounts](integrations.md#outbox-and-worker) and [telemetry](../OBSERVABILITY.md#configuration) are independent. Do not copy deployment secrets into examples or tests.

## Change recipes

Run focused pytest files with `.venv/bin/python -m pytest -q PATH`, then the applicable suites above. Each row links to the knowledge that must track changed behavior.

| Change | Edit together and preserve | Prove it |
| --- | --- | --- |
| Add a gift field or endpoint | Follow `ItemIn` → add/edit → both list projections → `item_json` in [main](../app/main.py). Decide omission semantics and viewer privacy. Check [editor](../static/app.js), MCP schema and [gift contract](architecture.md#gift-lifecycle). | [API regressions](../tests/test_regressions.py), [audit](../tests/test_audit.py), [MCP](../tests/test_mcp.py); compare owner, guest, archived and empty snapshots. |
| Evolve persistence | Follow `archived_at` in [connect](../app/db.py), [base SQL](../migrations/wishlist-postgres.sql), [importer](../migrations/import_wishlist.py) and [preview bootstrap](../.github/beta/prepare_postgres.py). Update table allowlist, optional legacy handling, comparisons and identity reseeds. Do not rely on CREATE IF NOT EXISTS to alter a table. | [SQLite upgrade](../tests/test_saved_wishlists.py), [PostgreSQL](../tests/test_saved_postgres.py): fresh/legacy/reordered columns, repeated startup and rollback. Update [DB lifecycle](architecture.md#database-lifecycle). |
| Extend [MCP](integrations.md#mcp-transport) | Follow `reorder_items`: add strict model and registry adapter, reuse authorization and transaction paths. Never expose session or pairing controls. | [Protocol tests](../tests/test_mcp.py): discovery, unexpected fields, wrong owner, revoked credential and tool failures. Update [client guide](../README.md#connect-an-mcp-client). |
| Change [notifications](integrations.md#outbox-and-worker) | Trace [enqueue](../app/notifications.py) through schema, transaction and [worker](../app/notification_worker.py). Keep network outside writer locks. Treat bot contract changes separately from queue envelopes. | [Fake channel tests](../tests/test_notifications.py): rollback, duplicate create, unsave/resave, archive, exhaustion; [AMQP](../tests/test_bot_amqp.py): signatures, proof, timeout, replay, receipt validation, rotation and rollback fences; [browser spec](../tests/e2e/wishlist.spec.js) for settings. |
| Change [UI](frontend.md) | Match [markup](../static/index.html), [styles](../static/style.css), [event handlers](../static/app.js) and [order](../static/order.js). Check pending, failure, cancellation and keyboard focus. | Extend [E2E](../tests/e2e/wishlist.spec.js) with gated responses; run desktop and mobile, reduced motion and narrow width. |
| Change [image format or cache](images.md) | Coordinate [Store](../app/storage.py), [optimizer client](../app/images.py), [codec](../services/image-optimizer/server.cjs), media ETag, preview key, URL version and [scheduler](../static/photos.js). Keep legacy originals readable. | [Media tests](../tests/test_images.py), [native contracts](../services/image-optimizer/test.cjs), E2E delayed load, edge pixels, retry and request counts. |
| Add [instrumentation](../OBSERVABILITY.md) | Align [browser producer](../static/telemetry.js), `BrowserSpan` validation, [server allowlists](../app/telemetry.py) and bounded labels. | [Privacy tests](../tests/test_telemetry.py) and browser propagation scenario; no personal content in evidence. |
| Update a CI check | Follow [CI generation](../CI.md#source-of-truth); align pins, jobs, [CI assertions](../tests/test_ci_config.py) and generated set. | `qg validate`, CI pytest file and changed command. Do not change admin settings to validate. |

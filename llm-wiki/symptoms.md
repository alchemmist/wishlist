# Diagnose by observation

[Task router](README.md) · [Isolated test commands](development.md). Unless labeled historical these are code paths, not reports of production failures.

| Observation | First useful check | Reference |
| --- | --- | --- |
| `/` missing but username pages load | Check routing to main versus frontend-only ASGI. Restart after document edits. | [Serving](architecture.md#serving-a-page) |
| HTTPS startup refuses `SESSION_SECRET` or callback loses state | Check stable configuration and public origin across requests; do not dump cookies. | [Local setup](../README.md#local-development) |
| Login 503 vs 400 vs 409 | Missing settings or provider timeout vs rejected callback/username vs account collision. Start a new login, never replay the code (`a3141a4`). | [Identity](architecture.md#identity) |
| `Cross-site requests are not allowed` | Compare Origin to `PUBLIC_URL` and inspect Fetch Metadata. Settings require an additional header. | [security_headers](../app/main.py) |
| `Conflicting usernames` | Owner collision during migration; stop, preserve backup, investigate normalized keys. Guest merge rules do not apply. | [DB lifecycle](architecture.md#database-lifecycle) |
| Missing `items` at PostgreSQL startup | Verify the base schema exists in the intended disposable environment. Additive initialization is not import. | [SQL](../migrations/wishlist-postgres.sql) |
| `Database is temporarily unavailable` | Operational error → 503, Retry-After 1. Check writer contention, pool availability and connection cleanup before retrying; retain idempotency keys. | [DB adapter](../app/pg.py) |
| `Wishlist changed` vs `Expected each gift exactly once` | 409 stale `previous`: reload active order. 422 invalid permutation: compare IDs, exclude archive. | [Order](architecture.md#gift-lifecycle) |
| `Already reserved` or `Name does not match` | Refresh booking state. Distinguish another holder from absent booking on release; check account vs guest context. | [Identity rules](architecture.md#reservation-identity) |
| Checked switch but absent after reload (historical CI) | Wait until enabled, then assert state before navigation. | [WebKit incident](operations.md#reservation-regression-synchronization-2026-12-11) |
| Bookmark disappears on refresh | Check mutation commit vs failed follow-up list fetch. Do not equate DELETE success with owner existence. | [Commit regression](decisions.md), [UI](frontend.md) |
| Stop left some photos; `Invalid photo order` | Reconcile server UUIDs before retry. Unknown or repeated IDs fail; omission deletes. | [Gallery](images.md#gallery-contract) |
| 413 or `Sign in first` | Identify exact path, verb and multipart type. Ordinary cap 256 KiB; session gate precedes uncapped gallery reads; MCP counts encoded JSON. | [Middleware](../app/middleware.py) |
| Media 404 vs `Photo is temporarily unavailable` | Missing/unsafe/direct derivative key vs preparation error (503, retry after 2s). Separate optimizer from object access. | [media](../app/main.py), [tests](../tests/test_images.py) |
| Wrong slide, cropped zoom or stuck Loading original | Check selected generation, load before decode, per-figure cleanup and intrinsic geometry. | [Zoom](frontend.md#full-uncropped-zoom) |
| Telegram missing, 409 or 503 | Check feature flag and session; refresh status on conflict. For unavailable service check issuer, pairing mount and bot response without exposing QR. | [Pairing](integrations.md#account-settings) |
| `Invalid bot receipt`, `uncertain`, `missing` or settings timeout | Compare web/worker modes, consumer, projection and pending age. Correlate UUID with bot receipts. Never infer no effect or switch transports on timeout. | [AMQP recovery](operations.md#bot-transport-cutover) |
| No follower alert / `Notification worker reconnect` | Separate missing intent, consumption after unsave, retry lease, TLS projection and bot skip. Inspect exception type, not payload. | [Delivery](integrations.md#outbox-and-worker) |
| `Valid MCP token required`, unsupported version or HTTP 200 without result | Check expiry/revocation, header vs initialize, RPC error vs tool `isError`. | [MCP](integrations.md#mcp-transport) |
| Slow list or incomplete trace | Separate browser readiness, DB lock and network; allow sampling window. | [Trace queries](../OBSERVABILITY.md#slow-wishlist-or-reservation) |
| Green PR without beta link | Check draft/fork/head eligibility, then trusted workflow rollout and public revision. | [Beta](operations.md#pr-beta-workflows) |
| Checked commit no longer main HEAD | Superseded release: follow latest trusted run, never bypass guard. | [Release](operations.md#release-boundary) |

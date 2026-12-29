# Bookmarks, notification delivery and personal clients

[Request boundaries](architecture.md) · [Diagnosis](symptoms.md)

## Follow an owner

[main](../app/main.py) resolves both ends server-side. `GET /api/saved-wishlists` lists private bookmarks. PUT `/api/saved-wishlists/{username}` rejects self and missing owners. DELETE confirms `{saved:false}` even for a missing owner, so a lost response is retryable. Both commit before success. `saved` and `can_save` in the list snapshot are viewer-specific. The composite `(user_id, owner_id)` in [saved_wishlists](../app/db.py) survives renames, but DELETE resolves the current username: refresh first after a rename because success for an obsolete name need not remove the original edge. Foreign-key cascades remove related intents. [Tests](../tests/test_saved_wishlists.py) cover retries and failures; [UI](frontend.md) handles local removal before refresh.

## Outbox and worker

`WISHLIST_NOTIFICATIONS=1` gates new API intents and settings, **not** the independent [worker](../app/notification_worker.py). Do not treat flipping it as draining or stopping delivery. These are implementation contracts, not evidence that the broker or bot is active.

1. [enqueue](../app/notifications.py) writes a random event ID in the mutation transaction. New bookmark → null item (preference initialization); first gift insert → one intent per follower. No replay of old gifts. Unsave or item deletion cascades. Archiving is checked at consumption, not a cascade.
2. `python -m app.notification_worker` expects initialized shared storage. Match the web `OIDC_ISSUER` (different issuer means different subject; an absent variable raises `KeyError` outside reconnect handling). Set the same DB configuration: worker SQLite defaults to `/data`, web defaults to repository `data` outside the container. Every five minutes `reconcile` prunes events older than a day and fills missing preference jobs per saver, including late links. Opt-out state belongs to Socrat Bot; never identify recipients by matching usernames.
3. `publish` takes up to ten due rows, sends persistent mandatory messages to `events` with routing key `work`, confirms before moving due time five minutes ahead. Only ID and attempt travel via RabbitMQ. Failure before leasing can redeliver. TLS configuration comes from the `/run/rabbitmq` projected version; the loop watches version changes. Reconnect after handled failures waits ten seconds.
4. Single worker, prefetch one, manual acknowledgements. `consume` validates envelope, reloads current data and discards expired/archived or obsolete work. It increments attempts under lock **before** signed bot HTTP outside the transaction. Confirmed `sent`, `skipped`, `initialized` and `duplicate` all delete the row. Retry delays: 5, 20, 80, 320 seconds; fifth failure rejects without requeue. The exhausted row remains ineligible until expiry or cascade and can block a replacement preference intent. Dead-letter routing depends on broker policy. A crash can spend an attempt; an in-flight call cannot be recalled. No exactly-once guarantee.

Check due age and attempt distribution, broker returns, leases and dead letters without logging payloads. Preserve outbox, broker state and bot receipts on shutdown. [Notification tests](../tests/test_notifications.py) are not live delivery evidence. For an authorized isolated rehearsal use disposable AMQPS, fake Telegram and a test bot: distinguish unbound mandatory returns from confirmed delivery, verify duplicate suppression at the receiver and unsave cancellation. No real pairing needed.

## Account settings

`/api/me` advertises notifications when enabled. [Browser settings](../static/app.js) POST `/api/telegram` with session, `X-Wishlist-Settings: 1` and [Command](../app/pairing.py) (`status`, `connect`, `cancel`, `disconnect`, `enable`, `disable`; version for concurrency). The API releases the DB connection before calling the bot. Subject derives from issuer and session user's sub. Pairing signs with `/run/notify/pairing`, delivery with `/run/notify/key`.

Connect sends a digest of a random challenge, verifies bot-name proof and generates link and QR locally. Keep both private. The UI gives a ten-minute confirmation window, polls every three seconds while displaying a pending link and remembers dismissed follow suggestions per browser username. [Browser coverage](../tests/e2e/wishlist.spec.js) mocks the Telegram API. Confirmation is external; closing the polling dialog does not cancel. Reopen for status before replacing a pending link or retrying an uncertain change. The bot, not the browser, owns link and preference state.

## MCP transport

[Client setup](../README.md#connect-an-mcp-client) · [transport](../app/mcp_access.py) · [registry and settings](../app/main.py) · [tests](../tests/test_mcp.py)

- Session plus settings header required for GET/POST `/api/mcp/tokens` and DELETE by token ID. Creation returns the secret once; `mcp_tokens` stores digest, label, expiry and owner. Default 90 days, range 1–365. Listing metadata does not prove validity. Tokens grant account-level wishlist reads and writes across browser logout; revocation is owner-scoped.
- POST `/api/mcp` uses Bearer, not browser cookies. Authenticate before reading, release DB slot, parse JSON and authenticate again before dispatch. [Middleware](../app/middleware.py) bounds declared and streamed JSON to 4 MiB including base64. This is not the multipart gallery limit.
- Stateless JSON-RPC: `initialize` chooses a supported revision (fallback first in `VERSIONS`); unsupported explicit protocol header fails HTTP 400. `ping`, `tools/list`, `tools/call`; valid envelopes without ID return 202 before parameter validation, without executing a tool. No SSE or batch dispatch.
- `MCP_TOOLS` supplies descriptions, Pydantic schemas and adapters. Dispatch rejects unknown top-level tool arguments, validates strict JSON, constructs a separate request with the token subject and invokes existing handlers. Archive adapters must preserve the correct verb. Tool output is JSON serialized into text content. Handler HTTP exceptions roll back and become `result.isError`; malformed RPC/arguments use JSON-RPC errors instead. Do not infer success from HTTP 200 alone.

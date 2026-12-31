# Decisions reconstructed from changes

These are implemented choices, not a record of formal approvals. Earlier image acceptance and residual risks are in [history](history.md); use [architecture](architecture.md) for current behavior.

## Keep retries separate from rollback — current

[7e498d8](https://github.com/alchemmist/wishlist/commit/7e498d8) introduced ordered galleries. [ab3ecbf](https://github.com/alchemmist/wishlist/commit/ab3ecbf) separates metadata saves from unnecessary gallery work. The [editor](../static/app.js) can stop outstanding transfers, not undo successful requests. Keep stable create and photo IDs across retries; storage cleanup in [main](../app/main.py) cannot make object writes atomic with DB changes. Avoid a full reload or gallery rewrite for a text edit.

## Reuse connections without skipping schema work — current

`da985ad` added opt-in PostgreSQL; `4ac2158` introduced session reuse and one-round-trip list loading. `65c2101` corrected startup: warming a pool is insufficient because request connections skip initialization. Keep [lifespan](../app/main.py) initialization and [startup coverage](../tests/test_saved_postgres.py) together. The separate SQLite default still matters to local development and import.

## Acknowledge durable changes, not intermediate UI states — current

`e0b9d06` fixed false bookmark success on commit failure: dependency teardown can be too late to replace HTTP 200. Preserve explicit commits and [failure injection](../tests/test_saved_wishlists.py). This does not imply every endpoint explicitly commits.

`e6267f6` made reservations optimistic. `6f33683` and `a1183bd` address a different boundary: a checked but disabled switch is not server acknowledgement. [CI incident evidence](operations.md#reservation-regression-synchronization-2026-12-11) explains why tests gate responses rather than sleeping. `08e8df3` also keeps another viewer's booking checked.

## Bound inline requests separately — current

`830a606` limits [MCP](integrations.md#mcp-transport) because inline base64 has multiple in-memory copies. Do not extend the exception for authenticated multipart streaming to this route or restore retired photo caps. [Middleware](../app/middleware.py) is covered by [MCP](../tests/test_mcp.py), [chunked and unauthenticated body](../tests/test_audit.py) and [large gallery](../tests/test_regressions.py) tests.

## Move beta builds behind source verification — supersedes earlier split

`3eee89a` added PostgreSQL-backed previews. `520655b` moved build and verification into the default-branch delivery graph. The old PR-side build description is historical; the [request workflow](../.github/workflows/pr-beta-build.yml) now signals only. See [current trust boundaries](operations.md#pr-beta-workflows). No further motivation inferred.

## Share one durable bot result stream — opt-in

Web replicas must not compete for each other's pairing replies. The [worker](integrations.md#bot-commands) owns AMQP, with a shared DB ledger so the originating web request alone can consume its private reply. A missing confirm or receipt is not evidence that a mutation did not run. Preserve immutable commands across restarts and use [coordinated rollback](operations.md#bot-transport-cutover), not automatic transport failover.

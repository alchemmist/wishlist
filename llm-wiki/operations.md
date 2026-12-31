# Delivery, observability and evidence

[Local tests and isolation](development.md) · [CI generation, pins and required checks](../CI.md) · [Diagnostics](symptoms.md)

## Release boundary

[Release workflow](../.github/workflows/deploy.yaml) accepts a successful same-repository main Quality Graph push or manual main graph run, not the status reporter or PR results. It checks out the **run head SHA**, builds and publishes to Harbor, then compares against current main **before** passing the digest to deploy-to-socrat. A pushed image alone is not delivery. Do not bypass this guard or retry stale SHAs.

```sh
SHA=$(git rev-parse HEAD)
gh run list --repo alchemmist/wishlist --commit "$SHA" --json databaseId,name,status,conclusion
```

Use a full SHA; short hashes can give empty results. A historical Harbor TLS handshake timeout was transient: inspect the failed step before considering a trusted rerun; do not disable TLS or rotate credentials on that evidence alone.

## Bot transport cutover

Follow the [release guard](#release-boundary). `Wishlist release` pushes `harbor.socrat.alchemmist.xyz/wishlist/wishlist:<workflow_run.head_sha>` and automatically requests deployment of the **build digest** after the current-main check. Verify the digest in Homelab for both API and worker. Image rollout alone must leave transport `http`. Coordinate these separate GitOps changes with the bot operator:

1. Back up both databases. Roll web first for additive schema, then worker on the same release. Keep `WISHLIST_NOTIFICATIONS=1`, identical `WISHLIST_DATABASE_URL` and `OIDC_ISSUER`, separate raw keys (at least 32 bytes): web `/run/notify/pairing`, worker `/run/notify/key`, matching the bot. Keep legacy `/run/rabbitmq`, HTTP endpoints and policies available for rollback. No frontend or ingress change. Do not expose `/internal/*`.
2. Provision durable direct `events` → `work` and `responses` → `results` with like-named routing keys and operator dead lettering in vhost `bot-wishlist`. Producer user `bot-wishlist`: no configure, write only `^events$`, read only `^results$`. Bot `responder-bot-wishlist` has only write `^responses$`, read `^work$`. All bot workers must have `0030_amqp` and receipt fences. Authorize the expiring `bot-wishlist` principal for `wishlist:notify wishlist:pair` and enable this channel in `BOT_AMQP_CHANNELS` on the bot, preserving other reviewed channels.
3. Allow only the single worker (`python -m app.notification_worker`, no overlapping replicas) TLS egress to the broker on 5671. Mount Secret `socrat-rabbitmq-bot-wishlist` read-only as a whole projected directory `/run/bot-amqp/bot-wishlist/` with `..data`, no subPath. Require `RABBITMQ_HOST` (full service DNS matching SAN), `RABBITMQ_PORT=5671`, `RABBITMQ_USERNAME=bot-wishlist`, `RABBITMQ_VHOST=bot-wishlist`, `RABBITMQ_PASSWORD`, `ca.crt` (PEM), `RABBITMQ_CA_SHA256` (lowercase hex of exact PEM bytes). Worker checks generation between commands and reconnects on rotation; heartbeat 30s, manual ACK, prefetch one. The old ID-only broker hop is unused in AMQP mode.
4. Rehearse ACLs, negative confirms, unbound returns, dead letters, TLS rotation, restart/replay, both signatures, version conflicts and Telegram confirmation with synthetic data, isolated queues and fake Telegram. Pause new settings/notification mutations; finish HTTP calls and drain old queue, retries and leases. Review any exhausted rows. Stop HTTP emitter before starting AMQP. Set `WISHLIST_BOT_TRANSPORT=amqp` on worker then API, avoiding mixed serving replicas; resume only once ready. No timeout fallback. After validation remove unneeded HTTP and legacy broker access from active workloads, retaining rollback configuration.
5. Monitor queue depth, dead letters, private `socrat_amqp_*` on the bot, worker reconnects, and counts by `op,outcome`, oldest pending `issued`, `attempts`, `confirmed` in [the ledger](integrations.md#bot-commands). Investigate denial, missing, uncertain, result expiry or size errors by UUID against bot inbox, audits and Wishlist receipts, not by resending. Broker confirmation is not Telegram delivery.
6. Rollback: pause API actions and new staging (`WISHLIST_BOT_TRANSPORT=drain` on API and worker), drain already staged commands and results, reconcile in-flight IDs and uncertainty. Stop worker; coordinate revoking only this grant/channel, restore old projection and egress, switch both workloads to `http` only for known unsubmitted work. Never clear attempt fences, regenerate IDs, blindly requeue or downgrade the DB. Keep [retention](integrations.md#bot-commands) running. Browser users should refresh account status before another change.

## Production acceptance

Owning source: read `../homelab/AGENTS.md` first, then `charts/wishlist/` and `deploy/wishlist/values.yaml` there. Check `postgresEnabled` and `frontendEnabled` against rendered configuration and actual workloads. Earlier single-pod SQLite and image rollout observations are historical. Preserve both SQLite claims (see [boundaries](../AGENTS.md)); never infer permission to prune a retained ConfigMap or volume from OutOfSync.

For authorized read-only verification compare desired and actual image digests, revision and readiness for each enabled workload before checking behavior. A rollout can still report the old spec while GitOps catches up. Verify actual preview bytes, selection and uncropped zoom, not just HTTP 200. No owner impersonation, real gift edits, bucket backfill or infrastructure changes for routine tests. Healthy does not prove backup consistency, restore readiness or telemetry delivery.

## PR beta workflows

[PR signal](../.github/workflows/pr-beta-build.yml) requests delivery only. The default-branch [workflow](../.github/workflows/pr-beta.yml) validates workflow path, same-repository open non-draft PR and current SHA. It builds and smoke-tests on a separate runner from `publish` (environment `socrat-beta`). `rollout` checks the read-only Argo/Kosm projection for that SHA, Synced, Healthy and ready, then public `/static/beta-revision.txt` and title before linking the PR. A green request is not a verified preview.

[Beta start](../.github/beta/start.sh) maps the required `KOSM_POSTGRES_DSN` to the runtime selector, generates a session secret and runs web and optimizer together. [Preparation](../.github/beta/prepare_postgres.py) requires a matching `kosm_` database and role. Under advisory lock it records base SQL, sorted `migrations/postgres/*.sql` if present and synthetic fixtures by name. Editing an already recorded script does not replay it. This preview mechanism is not the normal [application startup](architecture.md#database-lifecycle).

## Observability

[Signal definitions, privacy and trace queries](../OBSERVABILITY.md) · [server](../app/telemetry.py) · [browser](../static/telemetry.js).

Inspect route/status and trace ID, not raw URLs or bodies. Check metrics listener and collector reachability separately from exporter delivery. Distinguish inventory failure from empty tables. Browser relay admission and sampling can drop spans. Allow the configured tail window after flushing; synthetic retention delays are not benchmarks. Earlier investigation found numeric request-body attributes removed by privacy scrubbing; use `wishlist.upload.receive_seconds` and `wishlist.upload.bytes`, not weaker filtering.

## Historical checks

### Telemetry evidence

- `756a5b59006bba95cdbbd9cf5f355db8`: browser→Traefik→Wishlist→DB и matching Loki,
  раннее подтверждение observability. Retention delay не benchmark.
- `8fd8f57610559c088409b3871a995f2a`: earlier real anonymous image run,
  123retained spans,26image.load/26image.decode, exact Loki match1.
- `f8ce472228afc6e7a4bd2f3d921322c7`: final synthetic image pipeline14spans,
  numeric input/output/engine attrs сохранились в raw Tempo.
- `1a845075e48f62279d6c99e7edc3a40e`: anonymous empty telemetry POST204,
 12body bytes, intentional2.2s client delay; receive_seconds~2.100554 survives scrubber.
  Не реальный photo upload и не throughput benchmark.

Исторические traces могут уйти по retention. Репозиторные обезличенные evidence
нужны именно поэтому; не обещать вечную доступность trace по ID.

### Saved-wishlist verification

`tests/test_saved_wishlists.py` covers privacy, CSRF, Unicode lookup, idempotency,
concurrent saves, renames, cascade deletion, and repeated SQLite migration.
`tests/test_saved_postgres.py` runs optionally with `WISHLIST_TEST_POSTGRES_URL`
against an isolated test PostgreSQL server. It creates and removes uniquely
named schemas and checks old/new SQLite import, repeated startup migration,
and save/list/delete APIs. Never run this against production.
Two scenarios passed locally on temporary PostgreSQL 18 on 2026-12-10.
Playwright covers persistence across OIDC sessions, removal, guest restrictions,
read/write failures and Retry in all four profiles.
The original full local verification passed: 82 pytest checks (including two
PostgreSQL scenarios), 178 Playwright checks with two expected skips, qg validate,
Python/JavaScript syntax, optimizer contracts, and Python/npm dependency audits.
Desktop 1280px and mobile 320px were inspected with synthetic accounts.
These are local results, not evidence of a production rollout.

PR #2 review: `late wishlist and saved-list JSON` delays response.json(), starts
a newer load and verifies owner/action URL, hidden controls after a 404, and the
bookmark list. All four profiles pass. Removing either post-JSON version guard
individually produces the expected old/new owner failure; production guards
were not changed.

PR #2 follow-up: injected SQLite commit failures reproduced false HTTP 200 on
both bookmark mutations. Explicit pre-response commits fix this; both regression
cases pass.
PostgreSQL integration also imports a source table with reversed owner_id/user_id
column order, validating the existing named COPY/SELECT mapping.

See [slow wishlist and reservation diagnosis](../OBSERVABILITY.md#slow-wishlist-or-reservation) for the browser trace boundaries and Tempo queries.

PostgreSQL startup applies additive schema migrations before serving traffic. Pool warm-up alone is not sufficient; request-scoped connections intentionally skip initialization.

### Reservation regression synchronization (2026-12-11)

Main CI run 48728513417 blocked release 48729058467 because the guest-name test
reloaded after an optimistic aria-checked change but before the reserve response
was consumed. Its WebKit trace recorded the POST starting at 11413.358ms, reload
at 11442.385ms, and `Load request cancelled`; the remembered name was still empty.
The reserve test helper now waits for the switch to be re-enabled after the
request settles, including error paths. Callers still assert success or failure.
The guest-name scenario holds the first response behind an explicit gate while
asserting the optimistic checked/disabled state, then releases it and waits for
settlement before reloading. The second confirmation also waits for settlement.
This gate is fault injection, not a production change or a latency measurement.
The delayed scenario failed before the wait and passed afterward. Three related
scenarios passed three times in each of four browser profiles (36 checks).
The delayed-response route targets the first created item ID, requires POST,
and asserts that the switch is disabled while its response is pending. A counter
must equal one before the page reloads. Pointing the route at the
second item makes the test fail, so missing the intended injection cannot pass
silently. The second confirmation intentionally uses the normal response path.
CI run 48744686566 exposed the same assumption in the separate signed-in flow:
the owner page could reload before the final reserve POST reached the server,
so reservation details were absent. This is reproduced by delaying that exact
item's second reserve request by 250ms. The scenario now waits for each mutation
to settle before reloading or reading another account's view. The dedicated
optimistic-UI test still asserts the immediate state before releasing its gate,
then waits for its final release before ending. Guest persistence, signed-in
persistence and optimistic recovery passed 36 repeated checks across all profiles.

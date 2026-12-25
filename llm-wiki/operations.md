# Тесты, release, observability и runbooks

## Локальная среда

Python3.13, Node24; точные зависимости pinned в requirements*/package locks.
Основной путь воспроизведения:

```sh
python3.13 -m venv .venv
.venv/bin/python -m pip install -r requirements-dev.txt
npm ci
npx playwright install chromium firefox webkit  # Linux: --with-deps
.venv/bin/python -m pytest -q
PYTHON=.venv/bin/python npm run test:e2e
npm --prefix services/image-optimizer ci
npm --prefix services/image-optimizer test
npm --prefix services/image-optimizer audit --omit=dev
.venv/bin/qg validate
```

В исходной сессии отдельный Python env `/tmp/wishlist-audit-py313` работал, но это
не обязательная/долговечная зависимость. Создать свой env, если его больше нет.
Unit tests: temporary SQLite/local media, RSA OIDC helpers, boto Stubber,
telemetry/privacy/schema/CI regression contracts. Playwright поднимает собственные
app/OIDC на19421/19422,2workers, без production credentials. `PYTHON` выбирает
interpreter, `E2E_PORT` — другую пару портов. Не убивать чужие8765/8766/18765
или другие процессы вслепую, если возник конфликт порта.

Частичные browser проверки:
```sh
PYTHON=.venv/bin/python npx playwright test --grep 'gallery preloads|starting another original'
PYTHON=.venv/bin/python npx playwright test --project desktop-firefox
```

Evidence: ignored `test-results/`, `playwright-report/`, `reports/playwright/junit.xml`.
Не коммитить реальные пользовательские фото/личный clipboard в fixtures. Скриншоты
при визуальной проверке просматривать, а не делать вывод по имени файла; предпочитать
инструмент, возвращающий image inline. Не сохранять лишние screenshots с user data.

## Если старое локальное окружение сломалось

На момент создания wiki(2026-11-20) существующая `.venv` оказалась Python3.15.2
с неполными deps (`opentelemetry.sdk`, PyYAML отсутствовали); старый `/tmp` env
не сохранился. Это не результат тестов приложения. Не менять чужую среду вслепую:
можно запускать изолированно через uv с pinned requirements/Python3.13:

```sh
uv run --python 3.13 --with-requirements requirements-dev.txt python -m pytest -q
uv run --python 3.13 --with-requirements requirements-quality.txt qg validate
```

## Quality Graph

`qg.yaml` (not qg.yml); Quality Graph CLI/GitHub provider 0.2.13, runtime/publisher
immutable release SHA `16acf2f73af9e1c89d61e20758efe26c7fd74c1e`.
На baseline12 blocking nodes: graph, workflow syntax(actionlint), Python/JS syntax,
native image-optimizer contracts/audit, pytest, Python/npm audits и4browser jobs.

После изменения декларации:
```sh
.venv/bin/qg generate
.venv/bin/qg validate
.venv/bin/qg generated-files
```
Коммитить весь generated set:3quality workflows, `.quality-graph/manifest.json`,
managed block `.prettierignore`. Не править generated workflow вручную.
Jobs secretless/read-only checkout без persisted credentials; deploy отдельно.
`CI.md` — детали bootstrap/trusted publisher/required-check synchronization.
Не менять branch protection/admin settings как побочный эффект обычного validate.

## Release boundary

`.github/workflows/deploy.yaml` получает успешный trusted main `workflow_run`:
checked repository/branch/event, checkout именно head_sha, concurrency wishlist-release,
Harbor login/build/push (GHA build cache), current-main SHA guard, deploy-to-socrat.
PR/fork не допускается до deploy secrets. Устаревший SHA нельзя выкладывать.
Manual release: запустить Quality Graph на main, не обходить тесты.

```sh
SHA=$(git rev-parse HEAD)
gh run list --repo alchemmist/wishlist --commit "$SHA" \
  --json databaseId,name,status,conclusion
gh run watch RUN_ID --repo alchemmist/wishlist --interval 15 --exit-status
```
Для `gh --commit` использовать FULL SHA: короткий SHA может вернуть пустой список.
Harbor TLS handshake timeout встречался transient на docker login. Сначала читать
конкретную ошибку, затем rerun failed trusted run при уместности. Не отключать TLS,
не сбрасывать credentials и не выдавать fail за успешно доставленный release.

Deploy action записывает digest в `../homelab/charts/wishlist/values.yaml` и
`deploy/wishlist/values.yaml`. Argo CD применяет owning source. В Homelab сначала
его AGENTS.md и wiki. Сохранять параллельные commits; fetch/merge перед push,
без force. Нельзя live image override или blanket sync/prune.

## Production acceptance

```sh
helm template wishlist ../homelab/charts/wishlist --namespace wishlist \
  -f ../homelab/deploy/wishlist/values.yaml
kubectl -n wishlist rollout status deployment/wishlist --timeout=120s
kubectl -n wishlist rollout status deployment/wishlist-image-optimizer --timeout=120s
kubectl -n wishlist get pods -o wide
curl -fsS https://wishlist.alchemmist.xyz/ >/dev/null
```

Rollout status может относиться к СТАРОМУ spec, если Argo ещё не применил новый
commit. Сравнивать desired/actual digest, revision, новый код/поведение публичного
endpoint. Проверять payload, decode/selection/full uncropped zoom, не только200HTML.
Для data-preserving acceptance — anonymous read-only browser, синтетические свои
pixels и изолированные object keys с cleanup; не фальшивый owner login, не DB writes.
Не массово «пересохранять» реальные карточки ради замеров. Любой backfill отдельно
описать: что добавлено, какие originals/DB не менялись, errors/retry/cleanup.

SQLite claim wishlist-socrat5 на socrat-5; retained wishlist-data не удалять.
Старый extraneous ConfigMap может держать OutOfSync: проверить diff, не prune blindly.
Healthy != integrity/DR или exporter delivery. Новые image waves сначала готовят
optimizer/image, затем Recreate web; всё ещё single-pod stateful availability.

## Observability

Dashboard: https://grafana.socrat.alchemmist.xyz/d/wishlist-performance.
Инфраструктурный owning source и acceptance в Homelab docs/wiki/evidence.
Официальный read-only Grafana MCP — предпочтительный интерфейс к Tempo/Loki/
Prometheus-Thanos; Argo MCP — read-only state/events. Инструкции/credential-helper
порядок — в Homelab AGENTS.md. Не выводить credential-helper output и private keys.

App OTel bounded mTLS exporter -> existing Collector
`https://10.250.0.3:44318/v1/traces`; scoped renewable client identity
`otel-app-tls-wishlist`. Не читать root CA private key. Optimizer сам сертификат/
credentials не получает; client processing spans в Wishlist покрывают private RPC.
Metrics8001 только приватно, Collector egress должен разрешать Wishlist8001.
HTTP metrics bounded route/method/status, operations histograms, aggregate DB inventory.
Если readonly inventory read не удался — success0 и не подставлять фиктивные zero counts.

Browser relay: allowlisted names/attrs, max32spans/batch,256KiB API body, bounded
queues и global60-token burst/refill2batches/s. Это не arbitrary OTLP proxy и не
полный audit log. Нельзя labels с usernames, URLs, filenames, titles, cookies, bodies,
SQL parameters. SQL spans только verb, exceptions только sanitized type.
W3C traceparent, Server-Timing links связывают fetch/XHR/native img server spans.

Важные этапы: browser page/save/fetch/upload/render/resource/image.load/image.decode;
server HTTP full response, body receive, db.*, validation, image.optimize.master/
preview + native engine ms/input/output bytes, S3 put/download и cache preparation.
`wishlist.upload.receive_seconds` и `wishlist.upload.bytes` заменили numeric
request_body attrs, которые центральный privacy scrubber удалял. Scrubber не ослабляли.

Shared tail sampler: decision30s, errors/5xx/≥2s retained, ordinary10%. Быстрый
trace не обязательно сохранится; queue/sampling могут дать partial spans.
После force_flush нужно дождаться tail window. Задержка для retention — synthetic,
НЕ latency benchmark. Отделять backend processing от real end-to-end owner Save.

## Проверенные telemetry evidence IDs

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

## PR beta workflows

`pr-beta-build.yml` builds and tests internal, non-draft PRs with read-only permissions.
`pr-beta.yml` runs on `workflow_run` from the default branch. Only `publish` uses
`socrat-beta`. After publication, `verify` uses the validated PR number and SHA
from job outputs, checks the public revision and page, then rechecks the PR before
writing the link. Verification belongs to the default-branch run, not the PR checks.

### Wishlist PR beta delivery

The PR event only signals delivery. The default-branch workflow validates the current
same-repository head, builds and smoke-tests it with synthetic PostgreSQL data on an
unprivileged runner, and publishes the archive on a separate runner in `socrat-beta`.
The final rollout job polls the read-only Argo/Kosm status projection, then verifies
`/static/beta-revision.txt` and the page title over HTTPS before linking the PR.
Current routes use `wishlist-pr-<number>.kosm.socrat.alchemmist.xyz`.

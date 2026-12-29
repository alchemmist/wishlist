# Gallery and media pipeline

## Gallery contract

[Handlers](../app/main.py) · [Save and retries](frontend.md#save-and-retries) · [Regression tests](../tests/test_regressions.py)

- PUT `/api/items/{id}/images/{uuid}` appends. An existing photo UUID on this gift returns its existing URLs, not a byte replacement. Another gift → 409. Storage occurs before the final writer lock; recheck ownership and duplicate IDs under lock, clean up a losing upload. First insert sets the legacy `items.image_key` cover.
- PATCH `/api/items/{id}/images` is a **retained set in order**. Duplicate or foreign IDs → 422; omitted photos are deleted, empty clears the cover. No `previous` guard like gift reorder. Commit precedes removed-object cleanup. Legacy POST `/image` under the item replaces the gallery with one photo; DELETE `/image` clears all.
- [Store](../app/storage.py) uses local files unless the S3 group is configured. A partial endpoint/access/secret group fails startup. Provision the bucket separately. `S3_PUBLIC_BASE` overrides full URLs, not optimized preview routes. Without `IMAGE_OPTIMIZER_URL` validated input is stored as-is and preview URL equals full URL. Local tests in this mode do not prove the optimized path.

## Optimized upload

[Client and cache](../app/images.py) · [Sharp server](../services/image-optimizer/server.cjs) · [Native contracts](../services/image-optimizer/test.cjs)

`Store.put_file` validates JPEG, PNG, GIF or WebP containers without decoding an unbounded pixel array in Python. The private Node adapter accepts binary POSTs, never remote URLs. It uses a temporary directory per conversion and cleans it in `finally`. GET `/health` confirms HTTP availability, not image fidelity. Use the native tests for orientation, alpha and animation.

1. `/master` applies orientation, preserves ICC, strips other metadata and writes full-resolution lossless WebP. This may **increase** JPEG or lossy WebP size and cannot reduce browser uplink time.
2. `/preview` takes that master, fits inside 480×960 without enlargement and writes display-only WebP quality 90, alpha quality 100. The client streams and verifies output (180s HTTP timeout, 5s connect). Processing spans end before downstream persistence. No silent fall back to storing unoptimized input on conversion failure.
3. Persist master then preview; failed preview persistence triggers master cleanup. Cache writes are best effort. S3 uses path-style access, a 64-connection pool and managed transfer from 8 MiB with 5 MiB chunks. That threshold is not an upload limit. Close streaming response bodies even on errors.

## Cache identity

`GET /media/{key}` serves the master. With optimization, `?preview=1&v=2` selects the display route, backed by `_previews/v2/{key}.webp`. The `v` query is a cache buster, **not** server-side version selection. [media](../app/main.py) derives immutable ETags from variant (`preview-v2` or `master`) and key, not file bytes. Keep URLs, ETags, durable keys and cleanup in sync. Direct derivative paths are not public API. Preserve conditional 304 and byte range support.

[MediaCache](../app/images.py) hashes unversioned `preview` or `master` plus key. Changing only the URL does not invalidate existing disk files. Striped in-process locks coordinate preparation; atomic replace and oldest-mtime pruning target 1 GiB, not a hard quota. The current write is protected. A cache miss checks durable storage before conversion. Missing legacy derivative → use or fetch original, generate into disposable cache, **not** an automatic durable backfill. Never rewrite historical originals. See [browser scheduling](frontend.md#gallery-loading) and [media tests](../tests/test_images.py).

## Infrastructure isolation (snapshot)

Owning source: `../homelab/charts/wishlist/`, prod values `deploy/wishlist/values.yaml`.
Optimizer: same namespace Wishlist-only ingress8081, deny all egress, no credentials,
no service-account token/PVC; UID/GID1000, non-root/read-only rootfs/scratch.
CPU request250m/no CPU limit, memory request256Mi/limit2Gi, scratch/ephemeral4Gi.
postStart чистит ТОЛЬКО свои `wishlist-image-*` interrupted temp jobs при каждом
container start, не пользовательские/PVC files. Проверять actual hooks/readiness.
Web: memory request128Mi/limit512Mi, ephemeral4Gi; `/data/media-cache` отдельный
2Gi emptyDir. Authoritative1Gi SQLite claim не заполнять media cache.
Optimizer resources sync-wave-1: same-node image pull/readiness до wave0 Recreate
web. Первоначальный cold pull давал временный503; pre-pull уменьшает это окно.
Single-pod SQLite всё равно не zero-downtime HA.

## Реальное расследование до исправлений

Grafana MCP, trace `d4ee505c2beea3d00306d989edf0ae42`:
16photos/17.076s Save, overlapping S3 puts0.287–3.570s,
commit sum~106ms, validation sum~153ms. Sum S3 puts~20.84s — перекрывающиеся
интервалы, НЕ20.84s exclusive critical path. Другой Save4photos/14.014s,
trace `790bffe3aa50dcf9987b927cfc96b809`, puts2.078–3.168s.
Read traces включали~15.6s и interrupted/late streams near56s.
Не вся задержка доказана как S3; старые request_body timing attrs scrubber удалял.
Новые safe numeric receive/bytes нужны для дальнейшей диагностики, не повод
ослаблять scrubber. Старые результаты не являются post-change upload benchmark.

## Production acceptance 2026-11-16

Анонимный Chromium через production URL,19items/53photos:
-53/53 HTTP200,53/53decoded/selectable slides, errors0, full-master requests0.
-53preview bytes2,025,542 vs original46,193,502 (~22.8× меньше для просмотра всех).
-Последний fresh-client run: first3covers538ms, last network media responseEnd1796ms
  от navigation. Полный script wall10.6s включает дополнительные UI checks/wait.
-Отдельный forced-empty-server-cache run: first3~1943ms, all53successful с S3
  derivatives; cache eviction не менял DB/S3. Это локальные замеры, не SLA/benchmark
  любой сети. Не называть их universally cold/warm без проверки cache conditions.
-Backfill53new derived objects, zero originals rewritten/deleted, DB unchanged.
-Source format snapshot36PNG/10WebP/7JPEG.

Synthetic production write/read/delete probe:1200×1800RGBA master,480×720preview,
exact decoded master pixels; both objects cleanup confirmed. Trace
`f8ce472228afc6e7a4bd2f3d921322c7`,14 retained spans. Measured pipeline~0.279s
относится к простой synthetic картинке, НЕ реальной batch latency. Extra2.1s sleep
был только для unchanged tail retention. User Save под owner identity не повторяли.
Полный JSON/условия: Homelab `migration-evidence/wishlist-images-20261116.json`.

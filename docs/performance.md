# Composition performance

Measured on 2026-10-28 on the production host: 2 logical CPUs (1 physical core with SMT), 3,557 MiB RAM, no swap. The default scheduler selects at most 2 worker processes on this host and reserves 512 MiB of available RAM for the web service and operating system. Larger decoded inputs reduce concurrent admission based on estimated buffer memory.

All single-image and batch requests share a persistent process pool. Native library threads are capped at one per worker. A batch finishes all products for one template before scheduling the next template. Concurrent batches share the same limits. Worker failures retain normal per-image failure reporting; submitted jobs finish before input cleanup.

Each worker retains preparation data for only its latest template. Keys include the resolved path, file metadata, mode, dimensions, outline/logo options, and manual region. Cached masks and overlay layers are read-only. Separate overlay layers retain the original alpha-compositing order and rounding. JPEG encoding, quality search, sharpening, pixel limits, and detection algorithms are retained. JPG files are stored directly in ZIP archives without redundant ZIP recompression.

## Server HTTP benchmark

Deterministic 405×720 templates and an 800×600 textured product, output 1080×1920. Times include upload and progress polling. Each row is one test run and should not be interpreted as a universal speed guarantee. The first new request also pays for process/model startup; later requests reuse them.

| Workload | Before | After | Reduction |
| --- | ---: | ---: | ---: |
| JPG overlay, 4 products | 5.864 s | 3.933 s | 33% |
| Cutout with slot, 4 products | 1.590 s | 1.153 s | 27% |
| Auto with transparent PNG, 4 products | 1.713 s | 1.370 s | 20% |
| Auto with slot, 4 products | 1.594 s | 1.157 s | 27% |
| Template replacement, 2 templates | 0.640 s | 0.580 s | 9% |
| Mixed auto templates, 8 outputs | 3.294 s | 2.561 s | 22% |
| Health request during single composition | 1.715 s | 0.003 s | — |

All 26 batch output JPEGs and the single output had identical SHA-256 values before and after. Three real OSS templates were also checked across four modes and both output orientations (24 comparisons), with identical files or matching original errors. Concurrency checks covered simultaneous batches, damaged product images, output order, color pairing, and a subsequent manual-region request. The sampled main/worker RSS total in that check peaked at 362 MiB; input-dependent peak usage can be substantially higher.

## Repeating checks

- `python -m unittest discover -s tests -q`
- `python tools/benchmark_composition.py --core food_compositor/core.py --root runtime/benchmark --repeats 3`
- `python tools/benchmark_http.py --source <disposable-checkout> --root <temporary-results>`

The HTTP benchmark starts a temporary service. Use a disposable checkout because the service manages batch status under its runtime directory. `requests` is needed for the HTTP benchmark; `httpx` is needed only for API unit tests.

`BATCH_WORKERS` may lower concurrency. Hardware and memory caps still apply to higher values. The worker count and memory budget are recorded in service logs when the pool starts. The memory estimate and headroom are admission controls, not a replacement for operating-system resource limits.

## Incremental upload validation — 2026-12-02 (local)

Compared deployed commit `fa8bac2` (one multipart upload before composing) with the local incremental-upload implementation. Tests used disposable services and separate account/input/output directories; no production deployment or OSS writes were performed. Image composition algorithms, JPEG settings, output size limits and the shared worker pool were unchanged.

Environment: Windows, Intel Core i7-10875H, 16 GB RAM, **one composition worker for both versions**. These are local HTTP measurements, not production-server throughput estimates. Existing background applications were not shut down. The upload-limited scenario used a shared 1 MiB/s upload budget and 50 ms of additional delay per submission/file request. Polling was every 50 ms; browser display can additionally wait for its normal polling interval and image loading.

Nine real-compositor comparisons covered rectangular and rounded green slots, nearby green decoration, portrait/landscape output, PNG/JPG overlay, automatic transparent-template handling, multiple template replacements, manual replacement/cutout and mixed per-template modes. All **30 corresponding JPEG files were byte-for-byte identical**, with matching dimensions, pairing and order. Repeated 48-output speed batches also checked file hashes and reuse of preview bytes as final results.

The main speed batch used **3 templates × 16 distinct products = 48 outputs**, 17,165,143 input bytes, output 1080×1920. Each value below is the median of three runs after the preceding functional cases had initialized the worker. The incremental HTTP test's file sessions were independent; the many-small-files follow-up below additionally reused each upload lane's connection.

| Measurement | Before | Incremental upload |
| --- | ---: | ---: |
| Local connection, all 48 outputs complete | 38.504 s | 38.553 s |
| Limited upload, first preview ready | 17.441 s | 1.945 s |
| Limited upload, all 3 template previews ready | 19.551 s | 4.087 s |
| Limited upload, all 48 outputs complete | 54.782 s | 54.374 s |
| Limited upload, transfer/preparation complete | 16.892 s | 18.123 s |
| Limited upload, status-request p95 latency | 3.25 ms | 3.22 ms |

The first preview became available about 89% earlier in this upload-limited case. End-to-end completion changed by less than 1%; this does **not** establish faster image processing. Overlapping the initial sample renders with transfer largely offset the extra file-request overhead for this input size.

### Initial incremental-upload tradeoff: many very small product files

A separate case used 100 distinct 96×72 JPEG products and one green-slot template, totaling only **182,601 input bytes**, still outputting 1080×1920. Uploads were limited/delayed as above, and the new client reused a connection per upload lane. Means of two completed runs:

| Measurement | Before | Incremental upload |
| --- | ---: | ---: |
| First preview ready | 0.958 s | 0.860 s |
| Transfer/preparation complete | 0.393 s | 6.013 s |
| All 100 outputs complete | 30.793 s | 35.675 s |

Output files remained identical, but total time increased about **16%**. The very small files are a deliberately request-overhead-heavy case, not representative of large product photographs. This initial implementation sent sequential product PUTs and waited for upload completion before rendering the remaining products. The follow-up below addresses those waits; the measurements in this section are retained as the initial baseline.

An initial old-version small-file run hit the harness's 240-second timeout and was excluded; completed repeated runs above did not reproduce that timeout. Raw local evidence is under `runtime/progressive-benchmark/` (`run1/results.json`, `small/results.json`, and logs). The isolated benchmark services were stopped after testing.

Regression coverage for the same implementation: 108 backend tests (plus 38 subtests), 50 frontend tests, successful TypeScript/Vite build, and actual browser checks of preview generation during held uploads, two progress bars, whole-image display/zoom, mobile layout, final ordering and cancellation retaining finished samples. Backend suites include accounts/remembered login/password changes, template pairing, ZIP/individual downloads, archive/trash/cache behavior, image conversion and disk/resource guards. Local readiness, session, template-list and converter-capabilities endpoints also returned HTTP 200. Archive writes/deletes were tested with isolated fake OSS storage rather than the shared live library.

## Grouped transfers and overlapping remaining renders — 2026-12-02 (local)

The follow-up preserves the same image algorithms, dimensions, quality/encoding rules, output ordering and worker limits. Only transfer grouping and scheduling changed. The first product and first template still transfer individually to start the preview pass promptly. Two independent transfer lanes group the remaining original file bytes into at most 32 files / 8 MiB per request; larger individual files retain the single-file endpoint and existing size limits. No image decoding, resizing, transcoding or ZIP compression occurs in the browser upload path.

The server atomically publishes each complete file from a group according to its immutable planned index and byte length. All template samples are composed first. Then complete product files can be used in the usual template order while later uploads continue. Final task completion and input cleanup wait for the explicit upload-complete acknowledgement. Cancel, disconnect, truncation, duplicate-upload rejection, owner checks and disk guards remain in place. A progress update that had hit the normal write throttle is also flushed while waiting for the next input, without repeatedly writing unchanged status.

Compared the saved initial incremental implementation with the grouped version using the same fixtures, isolated service roots, one worker and reused per-lane HTTP connections. The limited link again shares 1 MiB/s with 50 ms delay per request. Means of two runs per case:

| Measurement | Initial incremental | Grouped + overlapping |
| --- | ---: | ---: |
| 48 outputs, limited upload, all results complete | 51.939 s | 48.390 s |
| 48 outputs, limited upload, transfer/confirmation complete | 17.832 s | 17.191 s |
| 48 outputs, limited upload, first preview ready | 1.906 s | 1.974 s |
| 100 tiny products, transfer/confirmation complete | 5.987 s | 0.883 s |
| 100 tiny products, all results complete | 33.769 s | 31.579 s |
| 48 outputs, fast local link, all results complete | 36.727 s | 39.373 s |

In these limited-link cases, total completion improved about 6–7%, and tiny-file transfer/confirmation improved about 85%. These are local scenario-specific measurements, not a guarantee for every input or the production host. Fast-link runs did not demonstrate a computation speedup: a subsequent before/after control measured 39.471 s / 40.386 s (2.3% slower in that run), while the former implementation itself had risen from the earlier 36.727 s mean. This does not isolate a stable processing-rate change from local runtime variation; do not advertise a fast-link or CPU speedup. Composition code and the number of renders are unchanged, and preview results are reused directly.

All 30 JPEGs across the nine quality cases matched the deployed baseline byte-for-byte. Every corresponding result in the repeated 48-output and 100-output runs also matched, with identical dimensions, template/product order and preview/final file bytes. Current automated checks passed 111 backend tests and 52 frontend tests, plus the production build. Group-specific tests verify partial-stream publication before the group finishes, remaining renders before the final product arrives, the final acknowledgement barrier, malformed groups, byte/count limits, cancellation during a group, conflicting file claims and cross-owner rejection. Actual Edge browser checks with 3 templates × 3 products verified the grouped request payload's exact original bytes, previews and a moving carousel while the remaining product group was held, two progress bars, complete poster aspect ratio, zoom, mobile layout, all 9 correctly ordered outputs and cancellation retaining the 3 completed samples. The first browser preview appeared in 3.522 seconds in that local run; this includes UI polling and is not a production SLA.

Raw local evidence: `runtime/grouped-benchmark/results.json`, `benchmark.log`, `fast-control.json`, and `runtime/grouped-backend-tests.log`. Benchmark processes use separate input/output/account directories; no production deployment or shared OSS writes were performed.

### Idle history wall — 2026-12-03

The idle wall uses a separate local metadata/image cache and does not enter the composition pool. A foreground request counter covers uploads, exports, converter work and ASGI background composition; optional warming stops while that counter is nonzero. Its browser component unmounts on submission and aborts metadata/image requests. Current results remain visible after completion. Server caching is capped at 512 MiB and honors the existing disk reserve. Selected-day images and the next day's first screen are warmed ahead of time; first installation still needs a catalog and images, while restarts reuse the durable cache.

In local headless Edge with 1,000 fixture records and a prewarmed cache, 12 desktop cards (8 mobile) were mounted. An eight-second requestAnimationFrame sample averaged 144.1 callbacks/s, with a 7.3 ms p95 interval and no interval over 34 ms. This describes this machine's browser scheduling, not guaranteed GPU presentation or FPS on other devices. The actual 6,000-record day, loaded from the same OSS namespace's existing server catalog, displayed its first 12 cards in 1.599 seconds locally after warming. No archive records or production code were modified for this verification.

The same 48-output mixed auto/cutout/overlay batch was compared with committed baseline `db540dd`, using one worker, an initial warmup, the same files and incremental grouped upload. Baseline runs took 38.128 / 38.073 seconds (mean 38.101); wall-enabled runs took 38.820 / 39.121 seconds (mean 38.971). This is about 2.3% longer in these sequential local runs; it does not justify claiming a speedup or an absolute zero-cost feature. All 192 compared output JPEGs matched the baseline byte-for-byte, with identical dimensions, ordering and preview reuse. Browser integration held a remaining product upload, verified the three live template previews and both progress bars, and observed zero gallery requests and zero background gallery image reads during composition; all nine final images remained visible afterward.

Validation included 120 backend tests, 56 frontend tests, the production build, desktop/mobile full-image fit, hover glow, original-image enlargement, bounded pagination through 1,000 records, and cache expiry/date rollover/deletion/restart/disk-budget cases. Follow-up cache journal tests passed after reducing synchronous work on bulk archive mutations. Evidence: `runtime/idle-gallery-qa/result.json`, `performance/results.json`, `backend-tests.log`, and `runtime/idle-gallery-local/browser-result.json`.

#### Compact perspective wall and whole-image fitting follow-up

The subsequent presentation uses perspective columns with compact, uniform slots. Photos retain their natural aspect ratios inside each slot; portrait images become narrower rather than being cropped or stretched. Shadows follow the photo itself, without a card backing. Side margins account for perspective and hover depth so landscape photos remain inside the viewport horizontally. The top/bottom remain scrolling entry/exit boundaries. The layout reduces column count on tall panels and only mounts viewport rows plus overscan; it does not mount the entire archive. A bounded 12-blob fallback pool maintains continuity when the next cached file is not ready, while retrying it before progressing.

The updated local Edge integration mounted 65 desktop photos and 18 mobile photos for the tested viewports. With 1,000 fixture records and a warm cache, all initial tracks were ready in 976 ms; an eight-second rAF sample averaged 144.1 callbacks/s, p95 7.1 ms, with no interval above 34 ms. These remain browser scheduling measurements on this machine, not a guarantee of GPU presentation on other devices. Tests checked natural image proportions, no rounded-corner clipping, side bounds, hover, original enlargement, pagination/recycling, mobile overflow, and paused motion in the lightbox. A real nine-output auto/cutout/overlay integration verified zero gallery requests/background image reads during composition, live template previews and both progress bars, and retained final results. All 59 frontend tests and the production build passed. The composition engine, export encoding and upload protocol were not changed by this presentation follow-up. The latest `runtime/idle-gallery-qa/result.json` and screenshots replace the earlier browser-only evidence, while the 48-output comparison above remains the earlier backend measurement.

#### Alternating landscape and portrait batches

The wall now keeps separate paginated feeds for landscape and portrait images, using measured original dimensions rather than file names. Unknown legacy dimensions are learned in idle batches of at most 24 local file headers, prioritizing the selected day; after two such batches a due catalog refresh is allowed through. Learned dimensions persist across restarts and catalog refreshes. HTTP listing remains local metadata only, and orientation discovery does not change the day's identity version. Warmup prepares both orientations within the existing cache budget.

Only one orientation is visible/animated at a time. A ready next batch replaces it after 24 seconds of active viewing; hovering, modals, background tabs and offscreen walls pause the countdown. A single available orientation keeps playing; if the initial landscape cache is cold, a ready portrait batch can appear first. Both grids preserve full-image proportions and independent pagination positions. Near-square originals that round to square thumbnails retain the measured original classification.

The 1,000-record local browser integration completed landscape → portrait → landscape, checking no mixed orientations, inactive tracks paused, hover/zoom, full proportions and side bounds on desktop/mobile. Both groups together mounted 74 desktop photos and 28 mobile photos; initial preparation took 1,027 ms with the fixture cache. The eight-second rAF sample averaged 144.1 callbacks/s, p95 7.1 ms, with no interval above 34 ms (the same measurement limitations above apply). The nine-image composition integration again observed zero gallery requests/background image reads and retained all results. Separate browser cases verified portrait-only playback and cold-landscape fallback. Validation: 62 frontend tests, 28 backend tests across gallery/request-limits/catalogs, and the production build passed. Evidence: `runtime/idle-gallery-qa/result.json`, `orientation-edge-cases.json`, `desktop.png`, and `portrait-batch.png`.

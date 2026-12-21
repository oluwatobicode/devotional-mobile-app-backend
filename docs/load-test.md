# Load test (block 6.4)

**Date:** 2026-12-21 · **Code:** `e7fdb37` (Phase 6) · **Scripts:** [`load/`](../load/README.md)

## Set-up

| What        | Value                                                                                                                                                       |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Machine     | MacBook Pro, Apple M1 Pro (8 cores: 6 performance, 2 efficiency), 32 GB. k6 ran on the same machine.                                                        |
| API         | Production build (`node dist/main`, `NODE_ENV=production`, pino info logs to a file), one process, port 3100. Node 24.18.                                   |
| Postgres    | 17.12 in Docker Desktop (8 CPUs / 7.7 GB VM), stock settings: `shared_buffers` 128 MB, `work_mem` 4 MB, `max_connections` 100. Own database `lamba_load`.   |
| Redis       | 7 in Docker, db 11.                                                                                                                                         |
| Prisma pool | `PrismaPg` default: node-postgres pool of **10** per process (no setting in the code).                                                                      |
| Worker      | Off (the fake push tokens would have gone to Expo). The word-of-the-day job was run on its own with the worker's `WordMorningService` (`load/wotd.mjs`).    |
| Throttling  | The real per-user limits (no switch exists). Scripts spread load over 2,000 users; the hot-spot test shares one user's limit. No 429s were seen in any run. |

**Data:** 2,000 users made with the project's own helpers (`newUserData`, wrapped data keys), 80% in `Africa/Lagos`. Each uploaded ~6 months of history through the real first sign-in upload (`X-Sync-Import: initial`): ~550 changes per user, about 575 synced rows (258 day ticks, 80 prayer sessions with encrypted notes, 25 encrypted prayer points with verses, 125 chapters, 63 highlights / bookmarks, 15 sermon progress + 5 encrypted notes, 2 plans). 320 circles of 5, 60 sermons, 3,000 approved placeholder verses, push tokens for half the users. 1.1 M synced rows, 620 MB before the max-size push tests.

**Numbers on this Mac are not VPS numbers.** An M1 Pro core is faster than a typical VPS vCPU, but every query crosses Docker Desktop's VM and port forwarding, which a Linux box with Postgres on localhost doesn't pay. Read them as relative costs and limits; re-run the same scripts on the VPS (see `load/README.md`).

## Results

Latencies are per HTTP request unless the row says otherwise. "Errors" are non-2xx or failed requests. CPU: 100% = one core.

### First sign-in upload (`import.js`)

Each user: one push of 500 changes and one of ~50, with `X-Sync-Import: initial`.

| Concurrent users | Pushes/s | Changes/s | p50    | p95    | p99    | Errors | API CPU | Postgres CPU |
| ---------------: | -------: | --------: | ------ | ------ | ------ | -----: | ------: | -----------: |
|               10 |      7.0 |     1,860 | 2.3 s  | 2.9 s  | 3.1 s  |     0% |    100% |         150% |
|               12 |      7.9 |     2,100 | 1.9 s  | 3.6 s  | 4.5 s  |     0% |    100% |         150% |
|               50 |      6.3 |     1,640 | 8.2 s  | 14.7 s | 18.4 s |   1.2% |    100% |         150% |
|              200 |     20.8 |     1,510 | 10.0 s | 20.6 s | 23.1 s |  43.7% |    100% |         160% |

All errors were `500` "Unable to start a transaction in the given time": pushes waiting more than `maxWait` (10 s) for one of the 10 pool connections.ex

### Sync pull (`pull.js`)

Full pull from `since=0` (~575 rows, one page):

| VUs | Pulls/s | p50    | p95    | p99    | Errors | API CPU | Postgres CPU |
| --: | ------: | ------ | ------ | ------ | -----: | ------: | -----------: |
|  10 |      90 | 105 ms | 143 ms | 174 ms |     0% |    108% |          61% |
|  50 |      92 | 536 ms | 596 ms | 622 ms |     0% |    103% |          59% |
| 200 |      98 | 2.06 s | 2.13 s | 2.24 s |   8.4% |    103% |          60% |

Incremental pull (~20 new rows):

| VUs | Pulls/s | p50    | p95    | p99    | Errors | API CPU | Postgres CPU |
| --: | ------: | ------ | ------ | ------ | -----: | ------: | -----------: |
|  10 |     481 | 18 ms  | 35 ms  | 60 ms  |     0% |     90% |         146% |
|  50 |     585 | 81 ms  | 114 ms | 136 ms |     0% |     99% |         162% |
| 200 |     600 | 310 ms | 415 ms | 769 ms |  0.22% |    106% |         155% |

Pull errors: `500` "Unable to start a transaction" after the default 2 s `maxWait` (pull uses `$transaction` without options).

### Sync push (`push.js`)

Typical morning batch (5–20 changes, avg ~12: a tick, a prayer point and finished session, chapters, highlights, Bible position):

| VUs | Pushes/s | p50    | p95    | p99    | Errors | API CPU | Postgres CPU |
| --: | -------: | ------ | ------ | ------ | -----: | ------: | -----------: |
|   1 |       24 | 38 ms  | 67 ms  | 78 ms  |     0% |     39% |          23% |
|  10 |       93 | 102 ms | 174 ms | 249 ms |     0% |     93% |         136% |
|  50 |       99 | 485 ms | 672 ms | 838 ms |     0% |     94% |         132% |
| 200 |       90 | 2.16 s | 2.74 s | 2.82 s |   1.0% |     86% |         133% |

The 200-VU errors were TCP resets while 200 connections opened at once (macOS `somaxconn` 128), not the API.

Size-limit batch: 500 prayer points, each with ~2,000 characters of text and a ~1,500-character testimony (~1.8 MB body):

| VUs | Pushes/s | p50    | p95    | p99    | Errors | API CPU | Postgres CPU |
| --: | -------: | ------ | ------ | ------ | -----: | ------: | -----------: |
|   1 |     0.44 | 2.24 s | 2.50 s | 2.54 s |     0% |     38% |          24% |
|  10 |     1.78 | 5.16 s | 7.09 s | 7.21 s |     0% |     91% |         133% |
|  50 |     3.80 | 10.2 s | 15.2 s | 15.8 s |  54.8% |     91% |         128% |

With one VU the API is 62% idle: a big push is bound by round trips (about 4 per change: savepoint, read, write, release), not CPU. Errors are pool timeouts again.

### Hot spot: one user, 3 devices pushing at the same moment (`hotspot.js`)

| Batch                          | Alone (1 device) | 3 at once: p50 | p95    | max    | Errors |
| ------------------------------ | ---------------: | -------------: | ------ | ------ | -----: |
| Typical (15 rounds)            |            38 ms |          95 ms | 184 ms | 219 ms |     0% |
| Size limit, 1.8 MB (4 rounds)  |           2.24 s |         3.99 s | 7.19 s | 7.76 s |     0% |
| Import, 500 changes (3 rounds) |     not measured |         2.38 s | 3.90 s | 4.12 s |     0% |

Pushes queue on the user's advisory lock as designed; nothing failed and no rate limit was hit (3 pushes every 3 s = 60 a minute). Postgres logged `pg_advisory_xact_lock` waits of up to **5.2 s**, and each waiting push holds a pool connection while it waits.

### Mixed morning peak (`mixed.js`)

One iteration = one person opening the app: incremental pull, push (typical batch), `GET /me/word-of-the-day`, `/me`, `/plans`, `/sermons`, `/circles`, the first circle's board; two think pauses of 0–0.5 s. Words for the day were already saved by the job.

Closed model (VUs looping):

| VUs | Sessions/s | Requests/s | Session p50 | Session p95 | Request p95 | Errors | API CPU | Postgres CPU |
| --: | ---------: | ---------: | ----------- | ----------- | ----------- | -----: | ------: | -----------: |
|  10 |       16.9 |        135 | 584 ms      | 927 ms      | 49 ms       |     0% |     40% |          34% |
|  50 |       59.9 |        472 | 814 ms      | 1.24 s      | 128 ms      |     0% |    103% |         118% |
| 200 |       59.3 |        467 | 3.30 s      | 4.62 s      | 1.06 s      |  0.11% |    104% |         130% |

Open model (sessions started per second, the better capacity measure):

| Offered | Achieved | Session p50 | Session p95 | Request p95 | Errors | API CPU | Postgres CPU |
| ------: | -------: | ----------- | ----------- | ----------- | -----: | ------: | -----------: |
|    20/s |     19.8 | 577 ms      | 943 ms      | 45 ms       |     0% |     46% |          36% |
|    40/s |     39.6 | 621 ms      | 973 ms      | 64 ms       |     0% |     77% |          73% |
|    60/s |     55.3 | 6.48 s      | 8.82 s      | 2.09 s      |     0% |    105% |         115% |

Per endpoint p95 at 40 sessions/s: push 124 ms, pull 31 ms, board 25 ms, circles 20 ms, word of the day 16 ms, me 11 ms, sermons 7 ms, plans 5 ms. At 60/s every endpoint queues behind the busy event loop (board 2.8 s, word 1.6 s, push 560 ms).

**One API process tops out at ~55 morning sessions/s on this Mac; it is healthy up to ~40/s.**

Three API processes (ports 3100–3102, `--max-old-space-size=512` each) did **not** raise it here: 57 sessions/s at 60 offered, 54 at 100 (2.5% errors), 71 at 140 (4.3% errors, all pool timeouts). The Mac itself was out of CPU (0% idle: the Docker VM ~200%, Docker's network proxy ~80%, kernel ~55%, each Node process starved to ~45%). This shows the limit of the test machine, not of scaling out; repeat it on the VPS.

### Word of the day

Job run (`wotd.mjs`) at 02:05 Lagos time, 1,600 users in `Africa/Lagos`, 3,000 approved verses:

| Run                         | Time   | Per user | Notes                                                                                   |
| --------------------------- | ------ | -------- | --------------------------------------------------------------------------------------- |
| First of the day            | 15.2 s | 9.5 ms   | 1,600 words, 800 morning pushes queued, 0 failed. 13.4 s of CPU: CPU-bound. 500 MB RSS. |
| Again the same hour (saved) | 1.4 s  | 0.9 ms   | Every word already there; 800 "already queued".                                         |
| Next day (profiled)         | 15.2 s | 9.5 ms   | Same cost.                                                                              |

Profile of the first run: scoring and ranking all 3,000 verses (`scoreVerse`, `rankVerses` full sort) ~25% of the time, Prisma ~16%, loading the user's signals ~6%.

`GET /me/word-of-the-day` alone at 50 VUs:

| Case                                      | Req/s | p50    | p95    | API CPU | API RSS     |
| ----------------------------------------- | ----: | ------ | ------ | ------: | ----------- |
| Cold: not saved yet, computed per request |    51 | 941 ms | 1.26 s |    123% | → 1.0 GB    |
| Warm: saved by the job                    | 2,021 | 23 ms  | 35 ms  |     91% | 1.5 GB peak |

The cold path loads all 3,000 approved verses from Postgres on every request.

### Sign-in (`signin.js`)

| VUs | Sign-ins/s | p50    | p95    | API CPU |
| --: | ---------: | ------ | ------ | ------: |
|  10 |         11 | 790 ms | 1.40 s |    322% |
|  50 |         11 | 4.26 s | 7.87 s |    337% |

bcrypt cost 12 on libuv's 4 threads: about 11 a second per process, using 4 cores.

## Bottlenecks

1. **The Node event loop, not Postgres.** Every scenario stops at ~100% of one core for the API while Postgres sits at 0.6–1.6 cores and never had more than 4 active queries. `pg_stat_activity` under load shows connections `idle in transaction` waiting on the client (`ClientRead`). CPU per request on this Mac: typical push ~10 ms, full pull ~10 ms, incremental pull ~1.7 ms, saved word 0.5 ms, cold word ~20 ms, 500-change import push ~140 ms, 1.8 MB push ~0.5 s, one morning session ~18 ms.
2. **Where that CPU goes** (profile of 40 s at 40 sessions/s): Prisma's client runtime ~33% of busy time (query building, result mapping; ~75 µs per query), node-postgres ~6%, `dates.ts` ~5% (`localToday` and `normalizeTimeZone` build a new `Intl.DateTimeFormat` on every call; the board's `fits()` calls it per member per circle), logging and socket writes ~4%, GC ~2.5%. The theme classifier is ~3% of a 1.8 MB push.
3. **Pool of 10 connections per process.** Pushes keep their connection for the whole push, including time spent queued on the user's advisory lock and time waiting for the busy event loop. Under load, requests wait for a connection and fail after `maxWait` (2 s for pull, 10 s for push) with a **`500`**: 0 at 10 concurrent imports, 1.2% at 50, 44% at 200; 8% of full pulls at 200 VUs; 55% of max-size pushes at 50.
4. **Round trips per change in a push.** Each change is savepoint + read + write + release; a 500-change push is ~2,000 round trips and takes 2.2 s even on an idle server. The streak at the end of each push also reads every `DayTrack` of the user (grows forever, ~260 rows after 6 months here).
5. **Memory.** The API starts at ~320 MB RSS and, with no heap limit, grows to 0.65–1.1 GB under load (1.5 GB peak) and doesn't give it back quickly. With `--max-old-space-size=512` it stayed at 450–590 MB with the same throughput and no out-of-memory errors.
6. **Postgres is fine for now.** Pull heads query: 1.5 ms (index-only scans on `(userId, rev)` for 12 tables, primary keys for the other 2). No statement other than `COMMIT` and advisory-lock waits passed 50 ms (`auto_explain`). Some `COMMIT`s of big pushes took 0.1–0.9 s (WAL flush on Docker's disk). Cache hit ratio 96.8% with 128 MB `shared_buffers` and a 1.1 GB database; no temp files; no deadlocks. No missing indexes found on the paths tested.
7. **Disk.** ~310 KB per (quite active) user for 6 months, including indexes. `DayTrack` indexes are 2.2× its table (4 indexes: uuid key, `(userId, localDate, track)`, `(userId, rev)`, `(localDate, track)`).
8. **Redis is small.** A session is ~250 bytes, a refresh token ~180, the user's session set ~150+; throttle keys expire in a minute. About 0.5–1 KB per active user plus short-lived caches.

## Recommended fixes (not applied)

| #   | Priority | Fix                                                                                                                                                                                                                                                              | Evidence                                                                                               |
| --- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| 1   | High     | Make the pool size a setting: `new PrismaPg({ connectionString, max: env.DATABASE_POOL_MAX })` (default 10), plus a `connectionTimeoutMillis`. Use ~15 per API process, ~8 for the worker.                                                                       | Every load error was a pool wait; Postgres had idle capacity.                                          |
| 2   | High     | Answer pool / transaction-start timeouts (Prisma `P2028`, "Unable to start a transaction") and connection errors with **`503` + `Retry-After`** (e.g. `SERVER_BUSY`), not `500`, so the app's outbox backs off and retries.                                      | 2,000+ `500`s in these runs, all retryable.                                                            |
| 3   | High     | Run **2 API processes** on a 4-vCPU box (PM2 cluster or two systemd units behind nginx) with `NODE_OPTIONS=--max-old-space-size=768` (512 on a 2-vCPU / 4 GB box), and keep the worker a separate process.                                                       | API is single-core bound in every scenario; memory stays bounded with the flag at the same throughput. |
| 4   | Medium   | Bound the wait for the user's sync lock (`SET LOCAL lock_timeout = '10s'` before `pg_advisory_xact_lock`, or `pg_try_advisory_xact_lock` with a short retry) and answer `503` when it runs out, so a few phones of one user can't pin pool connections for long. | Lock waits up to 5.2 s, each holding a connection (hot-spot test).                                     |
| 5   | Medium   | Cache `Intl.DateTimeFormat` per time zone in `localToday` / `normalizeTimeZone` (`src/common/utils/dates.ts`), as `morning-time.ts` and `evening-zones.ts` already do.                                                                                           | ~5% of API CPU at the morning peak; hottest in `board.service.ts` `fits()`.                            |
| 6   | Medium   | Cache the approved verse list in memory (a few minutes, cleared when staff approve / edit) for the on-request word in the API, like the job passes `verses` in.                                                                                                  | Cold `GET /me/word-of-the-day`: 51/s and RSS to 1 GB, vs 2,021/s warm.                                 |
| 7   | Medium   | Add a duration metric / alert for the word-of-the-day run and the push queue backlog (6.4 alerts). At ~10 ms per user here (~15 ms on a VPS), 100 k users in Lagos take ~25 min of one core; it must end before the next hourly run.                             | Job is CPU-bound: 15.2 s for 1,600 users.                                                              |
| 8   | Low      | Word picker: take the top 5 without sorting all 3,000 scores (`rankVerses` in `picker.ts`).                                                                                                                                                                      | Scoring + full sort ~25% of the job.                                                                   |
| 9   | Low      | Fewer round trips in a push: skip the savepoint for changes that can't throw, or batch add-only types (`dayTrack`, `chapterRead`, `milestone`) with one `INSERT … ON CONFLICT DO NOTHING`. Consider a bounded window for the streak's `DayTrack` read.           | 500-change push = ~2,000 round trips, 2.2 s on an idle server.                                         |
| 10  | Low      | Bind the API to `127.0.0.1` behind nginx (nginx sets `X-Forwarded-For`). With `trust proxy 1` and the port open, a client can send its own `X-Forwarded-For` and dodge per-IP limits: `signin.js` does exactly that.                                             | Sign-in test ran past the 20/min per-IP limit with made-up IPs.                                        |
| 11  | Low      | Turn on `pg_stat_statements` in production for slow-query monitoring.                                                                                                                                                                                            | Not available in the dev container (needs `shared_preload_libraries`).                                 |

## VPS tuning (one box: API, worker, Postgres, Redis)

| Setting                                         | 2 vCPU / 4 GB                | 4 vCPU / 8 GB                |
| ----------------------------------------------- | ---------------------------- | ---------------------------- |
| API processes                                   | 1                            | 2                            |
| Worker processes                                | 1                            | 1                            |
| Node heap (`--max-old-space-size`)              | API 512, worker 512          | API 768 each, worker 512     |
| Prisma pool (after fix 1)                       | API 15, worker 8             | API 15 each, worker 8        |
| Postgres `max_connections`                      | 50                           | 60                           |
| `shared_buffers`                                | 1 GB                         | 2 GB                         |
| `effective_cache_size`                          | 2.5 GB                       | 5 GB                         |
| `work_mem`                                      | 8 MB                         | 8 MB                         |
| `maintenance_work_mem`                          | 128 MB                       | 256 MB                       |
| `max_wal_size` / `checkpoint_completion_target` | 2 GB / 0.9                   | 2 GB / 0.9                   |
| `random_page_cost`                              | 1.1 (SSD)                    | 1.1 (SSD)                    |
| Redis `maxmemory`                               | 256 MB, `noeviction`, AOF on | 256 MB, `noeviction`, AOF on |
| PgBouncer                                       | Not needed                   | Not needed                   |

- **Connections:** 2 × 15 + 8 = 38 plus a few for psql, backups and migrations, well under 60. PgBouncer starts to pay off with more processes or more boxes; if it comes, it needs transaction pooling to keep the advisory lock and the interactive transaction on one server connection (it does), and Prisma's prepared statements must work through it.
- **`work_mem`:** the queries are small, indexed and made no temp files; more memory is better spent on `shared_buffers` (hit ratio was 96.8% with 128 MB).
- **Redis:** sessions, refresh tokens, throttle counters, idempotency replies (24 h), board and app-status caches and BullMQ queues; well under 100 MB for 100 k users. Keep `noeviction` (BullMQ).
- **Disk:** plan ~0.3 MB per active user per 6 months (data and indexes), plus WAL and backups.

## Rough capacity

On this Mac one API process serves ~40 morning sessions/s comfortably (p95 under 1 s per session, 64 ms per request) and saturates at ~55/s. A session is one person opening the app: 8 requests including one pull and one push, ~18 ms of API CPU.

A VPS vCPU is roughly 0.5–0.7× an M1 Pro core, so assume **~25 sessions/s per API process**: ~25/s on 2 vCPU (1 process, sharing the box with Postgres) and ~50/s on 4 vCPU (2 processes). Most users share one time zone, so the peak is real: if 40% of daily users open the app in the busiest hour, 1.5 times each, and the busiest 15 minutes take 40% of that hour, the peak is about DAU × 0.00027 sessions/s. That gives ~90 k DAU for 25/s and ~180 k for 50/s. **Halve it for safety** (longer real histories, cold caches, CPU steal, the worker and pushes running at the same time): plan on **~40 k daily active users on 2 vCPU / 4 GB and ~80–90 k on 4 vCPU / 8 GB**. Check this with `mixed.js` on the VPS before launch.

What breaks first is not the steady morning but bursts of first sign-in uploads: one process applies ~2,000 changes/s (~3.5 new users/s). A burst beyond that queues, and without fixes 1–2 above, users see `500`s once ~50 uploads wait at once.

## Clean-up

All processes started for the test (API instances, k6) were stopped. The `lamba_load` database was dropped and Redis db 11 flushed (recreate with `load/README.md`). k6 stays installed through Homebrew.

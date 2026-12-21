# Load tests

k6 scripts for the sync API and the morning peak (block 6.4). Results: [`docs/load-test.md`](../docs/load-test.md).

They run against a **production build on its own port (3100)**, its own database (`lamba_load`, same server as `DATABASE_URL`) and Redis db 11. `with-env.mjs` builds those URLs from `.env` and runs a command with them; it prints nothing secret, blanks the mail / push / YouTube / Bible keys and refuses to seed any database but `lamba_load`.

## Set up

```bash
brew install k6
npm run build
# create the database, migrate, seed (plans, challenges, app status)
docker exec lamba-postgres-1 psql -U lamba -d postgres -c 'CREATE DATABASE lamba_load'
node load/with-env.mjs npx prisma migrate deploy --config prisma7.config.ts
node load/with-env.mjs npx prisma db seed --config prisma7.config.ts
# 2,000 users (data keys made with the project's own helpers), 60 sermons, 3,000 approved verses, circles of 5, push tokens
node load/with-env.mjs node load/seed.mjs
# API on :3100 (leave the worker off: it would send push to Expo for the fake tokens)
node load/with-env.mjs node dist/main
```

Access tokens last 15 minutes, so make fresh ones before each run (`DEVICES=3` for the hot-spot test):

```bash
node load/with-env.mjs node load/tokens.mjs        # load/.out/tokens.json (git-ignored)
```

## Scenarios

| Script       | What                                                                                                                                                                                       | Example                                             |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------- |
| `import.js`  | First sign-in upload: ~6 months of history per user (~550 changes, 2 import pushes). Also how the history gets in.                                                                         | `FROM=0 TO=300 VUS=10 k6 run load/import.js`        |
| `pull.js`    | `MODE=full`: every page from `since=0`. `MODE=incremental`: from the user's latest rev.                                                                                                    | `MODE=full VUS=50 DURATION=60s k6 run load/pull.js` |
| `push.js`    | `MODE=typical`: 5-20 changes (ticks, a prayer point and session, reading). `MODE=max`: 500 long prayer points (~1.8 MB).                                                                   | `MODE=typical VUS=50 k6 run load/push.js`           |
| `mixed.js`   | Morning peak: pull, push, word of the day, me, plans, sermons, circles, a board. `VUS=` (closed) or `RATE=` sessions/s (open). Needs `node load/with-env.mjs node load/cursors.mjs` first. | `RATE=10 DURATION=60s k6 run load/mixed.js`         |
| `hotspot.js` | One user, 3 devices pushing at the same moment (`MODE=` typical, max or import).                                                                                                           | `MODE=max ROUNDS=5 k6 run load/hotspot.js`          |
| `word.js`    | `GET /me/word-of-the-day` alone; `ONCE=1` asks once per user (cold, after deleting the day's words).                                                                                       | `ONCE=1 VUS=50 k6 run load/word.js`                 |
| `signin.js`  | Email sign-in (bcrypt) throughput; sends a made-up `X-Forwarded-For` per request to stay under the per-IP limit.                                                                           | `VUS=10 k6 run load/signin.js`                      |
| `wotd.mjs`   | One word-of-the-day job run at 02:05 Lagos time (users in Africa/Lagos).                                                                                                                   | `node load/with-env.mjs node load/wotd.mjs`         |

`monitor.sh <api-pid> <out.csv>` samples API CPU / memory, the Postgres container and connections every 2 s while a test runs.

Rate limits are the real ones (per user, per minute). The scripts spread load over many users so they don't hit them; the hot-spot test shares one user's limit on purpose.

## Clean up

Stop the API, then `docker exec lamba-postgres-1 psql -U lamba -d postgres -c 'DROP DATABASE lamba_load'` and `redis-cli -n 11 FLUSHDB`.

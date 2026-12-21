# Runbook notes (draft for the VPS deploy)

**Status:** a collection of requirements for the upcoming deploy work, not the final runbook. Gathered in block 6.4 from [security-review.md](security-review.md) and [load-test.md](load-test.md). The deploy agent turns this into the real runbook (with the production compose file or systemd units and the nginx / Caddy config, which don't exist yet).

**Target:** one Vultr VPS, Ubuntu 24.04, running the API (`dist/main`), the worker (`dist/worker`), Postgres and Redis on the same box, nginx or Caddy in front for TLS.

---

## 1. Box size and processes

| Setting                            | 2 vCPU / 4 GB             | 4 vCPU / 8 GB             |
| ---------------------------------- | ------------------------- | ------------------------- |
| API processes                      | 1                         | 2 (PM2 cluster or two systemd units, nginx `upstream`) |
| Worker processes                   | 1                         | 1                         |
| Node heap (`--max-old-space-size`) | API 512, worker 512       | API 768 each, worker 512  |
| `DATABASE_POOL_MAX` (API, each)    | 15 (the default)          | 15 (the default)          |
| `WORKER_DATABASE_POOL_MAX`         | 8 (the default)           | 8 (the default)           |
| Postgres `max_connections`         | 50                        | 60                        |

- Set the heap with `NODE_OPTIONS=--max-old-space-size=768` (or 512) in each unit. Without it the API grew to 1–1.5 GB under load; with 512 it stayed at 450–590 MB at the same throughput (load-test "Memory").
- Connections: 2 × 15 + 8 = 38, plus a few for psql, backups and migrations: under 60. PgBouncer is not needed at this size; if it comes, it must use transaction pooling (the sync advisory lock and interactive transactions stay on one server connection).
- `DATABASE_CONNECT_TIMEOUT_MS` (default 10000): how long a query waits for a pool connection (or for a new one to open) before the API answers `503 SERVER_BUSY`.
- Capacity estimate: ~40 k daily active users on 2 vCPU / 4 GB, ~80–90 k on 4 vCPU / 8 GB. Re-run `load/mixed.js` on the VPS before launch (see `load/README.md`).

## 2. Network and firewall

- **API binding (H1):** the API listens on `HOST`, which defaults to `127.0.0.1` when `NODE_ENV=production`. Leave `HOST` unset in production. The startup log says `API started (NODE_ENV=production) on 127.0.0.1:3000`; a non-loopback `HOST` in production logs a warning. Check with `ss -ltnp`: only nginx/Caddy (80, 443) and sshd on public addresses.
- **Firewall:** ufw or nftables: allow 22 (preferably from known IPs), 80 and 443; deny the rest.
- **Docker bypasses ufw (H2).** Docker writes its own iptables rules, so a published port is open whatever ufw says. In production, publish **no** ports for Postgres and Redis: either install them natively bound to `127.0.0.1`, or use a production compose file with no `ports:` (the API on the same Docker network) or with explicit `127.0.0.1:` bindings. The dev `docker-compose.yml` now binds `127.0.0.1` only, but it is a dev file with dev passwords: never deploy it.
- The worker opens no ports. Keep it that way (no Bull Board in production, or behind auth / VPN).
- SSH: keys only, `PasswordAuthentication no`, `PermitRootLogin no`, fail2ban (or equivalent), unattended security upgrades.

## 3. Reverse proxy (nginx or Caddy)

- **Client IP (H1):** the API keeps `trust proxy 1` (exactly one hop). nginx must **set**, not append, the header:

  ```nginx
  proxy_set_header X-Forwarded-For   $remote_addr;
  proxy_set_header X-Forwarded-Proto $scheme;
  proxy_set_header Host              $host;
  ```

  Don't use `$proxy_add_x_forwarded_for` (it keeps what the client sent). Caddy's `reverse_proxy` does the right thing by default; don't add `trusted_proxies` unless a CDN is added. If a CDN (Cloudflare) is ever put in front, `trust proxy` must change to match it: revisit H1.
- HTTPS only, port 80 redirects to 443, TLS 1.2+, automatic renewal (Caddy by default; certbot timer for nginx). HSTS is already sent by helmet.
- `client_max_body_size 3m` (sync push takes 2 MB); `proxy_read_timeout 30s`.
- `limit_req` per IP on `/v1/auth/`, `/v1/admin/auth/` and `/v1/sermons*`, plus a broad one (e.g. 20 r/s, burst 100) everywhere. Keep them generous: CGNAT and church Wi-Fi put many phones behind one IP. (The API itself now limits `/v1/sermons` to 600 and `/v1/health` to 60 a minute per IP.)
- `/v1/health`: allow from loopback and the uptime monitor only, or accept that it is public (it is rate limited and runs one real check per 5 s per process).
- **Access logs (L5):** a `log_format` without query strings that masks `/v1/invites/<code>` (or turn access logging off for `location /v1/invites/`). The API's own request log already masks the code (`/v1/invites/:code`). Rotate and keep 14 days.
- After deploy: `curl -I https://<api-host>/docs` must be 404 (Swagger is off in production).

## 4. Postgres

- Listens on `127.0.0.1` only (`listen_addresses = 'localhost'`); `pg_hba.conf` `scram-sha-256` for local TCP, no `trust`.
- A dedicated app role (owns the database, not a superuser) with a long random password. **The app refuses to start in production with the dev password `lamba`** (`DATABASE_URL`). Migrations run as that role (or a separate migrator role): `npx prisma migrate deploy` in the release step, before the new API starts.
- Tuning (load-test "VPS tuning"):

  | Setting                                         | 2 vCPU / 4 GB | 4 vCPU / 8 GB |
  | ----------------------------------------------- | ------------- | ------------- |
  | `max_connections`                               | 50            | 60            |
  | `shared_buffers`                                | 1 GB          | 2 GB          |
  | `effective_cache_size`                          | 2.5 GB        | 5 GB          |
  | `work_mem`                                      | 8 MB          | 8 MB          |
  | `maintenance_work_mem`                          | 128 MB        | 256 MB        |
  | `max_wal_size` / `checkpoint_completion_target` | 2 GB / 0.9    | 2 GB / 0.9    |
  | `random_page_cost`                              | 1.1 (SSD)     | 1.1 (SSD)     |

- **`pg_stat_statements`** for slow-query monitoring: `shared_preload_libraries = 'pg_stat_statements'` (needs a restart), then `CREATE EXTENSION pg_stat_statements;` in the app database. Look at the top statements by `total_exec_time` weekly at first.
- Disk: plan ~0.3 MB per active user per 6 months (data and indexes), plus WAL and backups. Per-user caps on synced prayer points (3,000) and sessions (10,000) bound one account's worst case (M4).

## 5. Redis

- `bind 127.0.0.1 ::1`, `protected-mode yes`.
- **Password (H2):** `requirepass` (or an ACL user) with a long random password, in the URL: `REDIS_URL=redis://:<password>@127.0.0.1:6379` (or `redis://<user>:<password>@…`). Both the app client and BullMQ read the password from `REDIS_URL`. **The app refuses to start in production with a Redis URL without a password.**
- **Memory (H3):** `maxmemory 256mb`, `maxmemory-policy noeviction` (BullMQ needs it: never drop queue keys), `appendonly yes`. Alert when `used_memory` passes 70% of `maxmemory` (about 180 MB). Expected use is well under 100 MB for 100 k users: sessions, refresh tokens, throttle counters, idempotency records (now at most 500 per user per 24 h, bodies over 8 KB not kept), board and app-status caches, queues.
- Rename or disable `FLUSHALL`, `FLUSHDB`, `CONFIG`, `DEBUG` for the app (`rename-command`), or use an ACL user without `@dangerous`.
- Redis isn't backed up as a source of truth: after a restore people sign in again and queued jobs are lost (mail is retried by the user).

## 6. The app processes

- Unprivileged user (e.g. `lamba`), never root. systemd units with `User=lamba`, `NoNewPrivileges=yes`, `ProtectSystem=strict`, `ProtectHome=yes`, `PrivateTmp=yes`, `ReadWritePaths=` only where needed, `Restart=on-failure`. (Or containers running as non-root with no published ports.)
- **`NODE_ENV=production` is required** (M3): the app no longer defaults it and refuses to start without it. Both units set it; the startup log line shows it.
- Install with `npm ci --omit=dev` after a build step (`npm ci`, `npx prisma generate`, `npm run build`), so jest, glob and other dev tooling never reach the server (security review I1). Production logs are plain JSON (no `pino-pretty`).
- **Env file:** one file, e.g. `/etc/lamba/lamba.env`, owner `root:lamba`, mode `0640`, read by both units with `EnvironmentFile=`. Out of the repo, out of backups, out of shell history.
- **Fresh secrets:** `openssl rand -base64 48` for `JWT_SECRET`, `openssl rand -base64 32` for `ENCRYPTION_MASTER_KEY`. The app refuses the public CI values (and anything containing `ci-only`) in production. Keep a copy of the master key in the team's password manager: losing it loses every user's private text.
- **First super admin:** `npm run admin:create` on the server (the password goes in on stdin). Give the setup code to the person directly, not through chat.
- Deploy order: build → `prisma migrate deploy` → restart worker and API (the worker finishes its current job on SIGTERM).

## 7. Backups (M6)

No backup code in the app; all on the box.

- **What:** a nightly `pg_dump -Fc` of the app database.
- **Encrypted on the box, to a key that is not on the box:** pipe the dump through `age -r <public key>` (or `gpg --encrypt -r <key id>`). The private key lives off the VPS (password manager / an admin's machine). Example: `pg_dump -Fc lamba | age -r age1… > lamba-$(date +%F).dump.age`.
- **Off the box:** upload to Vultr Object Storage (S3-compatible) with `rclone` or `aws s3 cp --endpoint-url …`, using a key that can write only to the backup bucket (no delete, if the provider supports it; otherwise versioning on).
- **Never in the same backup:** the env file and the master key. Whole-disk snapshots (Vultr snapshots) include `/etc/lamba/lamba.env`: treat them as secret, or keep them off, or keep the env file outside the snapshotted disk.
- **Retention:** 14 daily + 4 weekly (about 30 days), enforced by a bucket lifecycle rule. Alert if a night's upload is missing.
- **Privacy:** a deleted account lives on in backups until they expire (up to ~30 days). Say so in the privacy policy ("deleted from backups within 30 days"). The data in a dump is still encrypted per user, but the dump also holds every wrapped data key, so dump + master key = everything.
- **Restore test (before launch, then every quarter, dated here):**
  1. Download the newest dump to a separate machine or a throwaway VPS.
  2. `age -d -i <private key> lamba-….dump.age > lamba.dump`.
  3. `createdb lamba_restore && pg_restore -d lamba_restore lamba.dump`.
  4. `DATABASE_URL=…/lamba_restore npx prisma migrate status` shows no pending migrations.
  5. Start the API against it with the production master key (on that machine only) and sign in with a test account; a prayer point decrypts in a pull.
  6. Drop the restore database and delete the decrypted file. Write the date and the dump's size here.

## 8. Monitoring and alerts

- Sentry DSN set for the API and the worker (`SENTRY_DSN`). Prisma error messages are redacted before they are logged or sent (L4).
- Uptime check on `/v1/health` (503 `UNHEALTHY` when Postgres or Redis is down).
- Alerts:
  - disk above 80%;
  - Redis `used_memory` above 70% of `maxmemory`;
  - BullMQ backlog (`mail`, `push`) growing for 15 minutes;
  - **word-of-the-day job duration:** each hourly run must finish well before the next (~10–15 ms per user per run: 100 k users in one zone ≈ 25 min of one core); alert when a run takes over 30 minutes or overlaps the next;
  - failed sermon syncs;
  - 5xx rate above 1%;
  - `SERVER_BUSY` warnings (logged at most once a minute per process; a steady stream means the pool or CPU is too small);
  - bursts of `TOO_MANY_ATTEMPTS` and `TOTP_INVALID`;
  - staff sign-ins (a daily digest);
  - a missing nightly backup.
- Log retention: journald / pino output rotated, 14–30 days. Logs hold user ids and paths, never bodies.

## 9. Behaviour the operator should know

- `503 SERVER_BUSY` (with `Retry-After: 3`) replaces the old `500`s when the pool or a transaction start times out, and when a push waits more than 5 s for the same user's other push (sync lock). The app retries.
- Idempotency records are capped at 500 per user per 24 h (`429 RATE_LIMITED` past it) and bodies over 8 KB are not kept (the replay answers the status with no body).
- Sign-in: 5 failures per email per IP (an IPv6 /64 counts as one IP) lock that pair for 15 minutes; 20 failures per email from any IPs lock the email for an hour. A password reset clears both.
- In-process caches (per API process): the sermon list (60 s), the approved verse list (60 s, and reloaded as soon as a verse changes), `/v1/health` (5 s), app status (30 s).

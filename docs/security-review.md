# Lamba API — pre-launch security review (block 6.4)

- **Date:** 2026-12-21
- **Commit reviewed:** `e7fdb37` (Phase 6), working tree clean
- **Target:** a single VPS running the API (`dist/main`) and the worker (`dist/worker`), with Postgres and Redis on the same machine and nginx or Caddy in front for TLS.

## Scope

- Everything under `src/` except `src/generated`.
- `prisma/schema.prisma` and its migrations.
- `.env.example`, `src/config/env.validation.ts`, `docker-compose.yml` and `.github/workflows/ci.yml`.
- `docs/backend.md`, and the decisions sections of `docs/build-plan.md`.
- The git history (all 5 commits) and the dependency tree (`npm audit`).

Out of scope: the mobile app, the `lamba-admin` web panel, the church portal (not built), and the VPS itself (it doesn't exist yet; see the checklist at the end).

## Method

- **Manual code review** of every security-relevant path:
  - auth: email/password, Google, Apple, JWT, refresh, sessions, suspension, email links;
  - staff auth: TOTP and setup codes;
  - every route that takes an id;
  - guards and their order;
  - crypto;
  - validation and NUL handling;
  - raw SQL;
  - the CSV import and the passage HTML parser;
  - outbound HTTP clients;
  - logging, Sentry and the audit log;
  - the error filter;
  - env validation;
  - account deletion.
- **Proofs.** Throwaway jest specs (kept outside the repo) ran the real `AppModule` against an isolated database (`lamba_secreview_test`) and Redis db 14. Both were dropped afterwards.
- **Secrets scan:** `git log -p --all` was searched for key formats (Google `AIza…`, Resend `re_…`, PEM private keys, Sentry DSNs, Postgres URLs with passwords, Expo tokens) and for committed `.env`, `.p8` and `.pem` files. Every version of `.env.example` was also checked.
- **Dependencies:** `npm audit --omit=dev` and `npm audit`.

Accepted risks already recorded in `build-plan.md` are not repeated as findings. Where one now looks more serious, it is called out.

## Summary

| #   | Severity | Finding                                                                                              | Proof     |
| --- | -------- | ---------------------------------------------------------------------------------------------------- | --------- |
| H1  | High     | API listens on every interface with `trust proxy 1`: `X-Forwarded-For` spoofs the client IP for every IP limit and the audit log | Confirmed |
| H2  | High     | `docker-compose.yml` publishes Postgres (password `lamba`) and Redis (no auth) on `0.0.0.0`; Docker bypasses ufw | Observed  |
| H3  | High     | The idempotency store lets one free account fill Redis (about 27 KB per request, kept 24 h); Redis is `noeviction`, so a full Redis stops auth and queues | Confirmed |
| M1  | Medium   | IP limits count each IPv6 address on its own (except invites), and there is no cross-IP limit per account: distributed password guessing and account farming | Confirmed |
| M2  | Medium   | Invite codes hold about 20 bits; guessing one gives a circle's shared testimonies and requests, guarded only by limits that M1 and H1 weaken | Reasoned  |
| M3  | Medium   | `NODE_ENV` defaults to `development`, which silently turns off every production safeguard                    | Reasoned  |
| M4  | Medium   | No per-user storage cap: sync push accepts 60 × 2 MB a minute per account (disk exhaustion)             | Reasoned  |
| M5  | Medium   | Public routes without a rate limit run full database reads on every call (`/v1/sermons`, `/v1/health`) | Reasoned  |
| M6  | Medium   | Backups on a self-managed VPS: the doc assumes backups encrypted by the host; the master key and wrapped data keys can end up in the same backup | Reasoned  |
| L1  | Low      | Google / Apple ID tokens aren't bound to a nonce                                                    | Reasoned  |
| L2  | Low      | The legacy unbound data-key AAD (`lamba:dek:v1`) is still accepted in production                              | Reasoned  |
| L3  | Low      | No way to rotate the master key without a code change                                                 | Reasoned  |
| L4  | Low      | 5xx exceptions go to logs and Sentry with their full message; Prisma errors can quote query arguments | Reasoned  |
| L5  | Low      | Request logs (and nginx's by default) record invite codes in the URL path                                      | Reasoned  |
| L6  | Low      | Email-link tokens sit in the https query string                                                          | Reasoned  |
| L7  | Low      | Sign-up and email change send mail to any address, with a name the sender chose (spam / phishing relay)    | Reasoned  |
| L8  | Low      | An author can rewrite a reported or hidden testimony in place, so the moderator sees edited text           | Reasoned  |
| L9  | Low      | Staff TOTP lockout resets every 15 minutes, with no alert                                             | Reasoned  |
| L10 | Low      | Any user can spend the YouVersion quota with arbitrary translation ids                                   | Reasoned  |
| L11 | Low      | CI workflow: no `permissions:` block; actions not pinned                                              | Observed  |
| I1–I9 | Info   | Dependencies, enumeration, Redis contents, deletion leftovers, and what was checked and is fine          | —         |

## Status after the fix pass

The same day, the fixes below were made in the working tree after this review (see `docs/build-plan.md` 6.4, "As built"). Deployment steps are in `docs/runbook-notes.md`.

| #   | Status | Where |
| --- | ------ | ----- |
| H1  | Fixed, plus runbook | `HOST` listen address; nginx header in the runbook |
| H2  | Fixed, plus runbook | Compose on `127.0.0.1`; production refuses weak stores; production services in the runbook |
| H3  | Fixed | Idempotency size and count caps; Amen and pray limits |
| M1  | Fixed | IPv6 `/64`; per-email budget |
| M2  | Fixed | 8-character invite codes |
| M3  | Fixed | `NODE_ENV` required; production secret checks; no Swagger in production |
| M4  | Fixed | Sync row caps |
| M5  | Fixed | Sermon and health caches and limits |
| M6  | Runbook | Backups and restore test |
| L1  | Later | Needs the app |
| L2  | Fixed | Legacy AAD removed |
| L3  | Later | Key rotation |
| L4  | Fixed | Prisma error redaction |
| L5  | Fixed, plus runbook | Log path masking; nginx format |
| L6  | Later | Needs the web page |
| L7  | Accepted for now | — |
| L8  | Fixed | `409 TESTIMONY_LOCKED` |
| L9  | Later | Staff lockout and alerts |
| L10 | Fixed (partly) | Listed ids only; 404 cache. No Bible-specific limit |
| L11 | Fixed | CI permissions and pinned actions |

---

## High

### H1. Client IP is spoofable when the API port is reachable

- **Status (fix pass):** Fixed in code, rest in the runbook. The API listens on `HOST` (default `127.0.0.1` in production) and warns if it isn't loopback; `trust proxy 1` stays. nginx must set `X-Forwarded-For $remote_addr` (`docs/runbook-notes.md`).

- **Location:**
  - `src/app.setup.ts:75` (`app.set('trust proxy', 1)`);
  - `src/main.ts:14` (`app.listen(env.PORT)`: no host, so it binds `::`, every interface);
  - every consumer of `req.ip`:
    - `src/modules/auth/sign-in-lockout.service.ts:18-19`;
    - `src/common/throttle/user-throttler.guard.ts:10`;
    - `src/modules/circles/guards/invite-ip-throttle.guard.ts:62`;
    - `src/modules/admin/auth/admin-auth.controller.ts:131-135`;
    - the audit log IP.
- **Issue:** `trust proxy 1` tells Express to take the client IP from the right-most `X-Forwarded-For` entry. That's correct only when every request arrives through exactly one proxy that sets the header itself. The API binds every interface. If port 3000 is reachable from the internet (no firewall, a Docker `ports:` mapping, a cloud security group left open), or if the proxy passes on the client's header unchanged, each request picks its own IP. The same happens if a CDN is later put in front of nginx: then there are two hops and the CDN's IP is used.
- **Exploit (confirmed):**
  - With the same `X-Forwarded-For`, the 6th and 7th wrong passwords answer `429 TOO_MANY_ATTEMPTS`.
  - With a new `X-Forwarded-For` per try, 15 wrong passwords in a row all answered `401` and never locked.
  - The same holds for:
    - sign-up (10 a minute per IP);
    - forgot-password, refresh and the default limits for signed-out requests;
    - the invite look-up / accept limit of 30 an hour per IP;
    - staff step 1.
  - Audit rows record whatever IP the attacker sends.
- **Fix:**
  1. Listen on loopback only: `app.listen(env.PORT, env.HOST ?? '127.0.0.1')`, with `HOST` added to the env schema.
  2. Firewall the port anyway.
  3. In nginx, set the header to the real peer: `proxy_set_header X-Forwarded-For $remote_addr;`. In Caddy, `reverse_proxy` does this by default; don't add `trusted_proxies` unless there's a CDN.
  4. If a CDN is ever added, set `trust proxy` to that hop count or the CDN's ranges, and document it.
  5. Optionally, read the proxy setup from env (`TRUST_PROXY`) so it can't silently mismatch.

### H2. Docker Compose publishes Postgres and Redis on every interface

- **Status (fix pass):** Fixed in code, rest in the runbook. Compose binds Postgres and Redis to `127.0.0.1`. Production refuses a Redis URL without a password and the dev Postgres password `lamba`. The production services and nginx config are runbook work.

- **Location:** `docker-compose.yml:9-11` (`POSTGRES_PASSWORD: lamba`, `ports: 5432:5432`) and `:34-35` (Redis `6379:6379`, no `requirepass`). On the review machine both were listening on `0.0.0.0` / `[::]`.
- **Issue:** Fine for a laptop, dangerous if the same file is used on the VPS. Docker writes its own iptables rules, so **ufw does not block published ports**.
- **Exploit:**
  - **Redis, open and without a password, gives:**
    - plaintext reset and verify tokens in queued or failed `mail` jobs (`src/mail/mail.queue.ts:12-17`), so accounts can be taken over;
    - the ability to delete or flood sessions;
    - jobs injected for the worker (it would mail any address from Lamba's domain);
    - `FLUSHALL`, which signs everyone out and drops queues.
  - **Postgres with `lamba/lamba` gives:** the whole database. The free text stays safe only while `ENCRYPTION_MASTER_KEY` doesn't leak.
- **Fix:**
  - Don't publish ports in production. Either install Postgres and Redis natively bound to `127.0.0.1`, or use a production compose file that has no `ports:` and puts the API on the same Docker network, or binds `127.0.0.1:5432:5432`.
  - Give Postgres a strong, unique password.
  - Give Redis `requirepass` (or an ACL user) and put the password in `REDIS_URL`.
  - See the checklist.

### H3. Redis memory exhaustion through the idempotency store

- **Status (fix pass):** Fixed. Replies over 8 KB aren't stored (only status and a hash; a replay answers `Idempotent-Body: omitted`). At most 500 records per user per 24 h, then `429`. Amen and pray: 60 an hour each. Redis `maxmemory` guidance is in the runbook.

- **Location:**
  - `src/common/idempotency/idempotency.interceptor.ts:157-188` (stores the whole response body, sealed, for every new key);
  - `src/common/idempotency/idempotency.rules.ts:20` (24 h TTL);
  - the routes:
    - `POST /circles/:id/testimonies/:testimonyId/amen` (`testimonies.controller.ts:141`);
    - `POST /circles/:id/requests/:requestId/prayers` (`requests.controller.ts:133`);
    - nudges, gaps and accept, which return the whole circle;
  - all of them run under only the default limit of 120 a minute, or a tight but per-route limit;
  - `docker-compose.yml` sets Redis to `noeviction`.
- **Issue:**
  - Every request with a fresh `Idempotency-Key` stores the base64 of the encrypted response body for 24 hours. There's no cap per user.
  - Amen returns the testimony, and a testimony's text may be 5,000 characters of 4-byte emoji, so a single record is around 27 KB. Routes that return the whole circle (20 testimonies + 20 requests) return several hundred KB.
  - With `noeviction`, a full Redis refuses writes, so:
    - sign-in, refresh and the session guard answer 503 (they fail closed);
    - the idempotency store fails closed;
    - BullMQ (mail, push, jobs) stops;
    - and if `maxmemory` isn't set, the kernel's OOM killer takes Redis or the API down with it.
- **Exploit (confirmed):**
  - Two accounts, one circle, one testimony of 5,000 "🙏".
  - 60 Amens with new keys left **61 keys, about 26.7 KB each, TTL 86,400 s** in Redis.
  - At the default 120 a minute, **one account keeps about 4.6 GB in Redis**; a few free accounts fill a small VPS.
  - Prayers on a request and nudges amplify it the same way.
- **Fix (any of these, the first two together are best):**
  1. Don't keep large bodies. Store `{status, resource id}` and rebuild the answer on replay, since the routes are already safe to repeat. Or keep the body only below a size such as 4 KB.
  2. Cap live idempotency records per user: a per-user counter key; above about 200 in 24 h, answer `429`.
  3. Give Amen and pray their own `@Throttle` (e.g. 60 an hour).
  4. Set Redis `maxmemory` with an alert at 70%, and watch `used_memory` (see the checklist). `noeviction` must stay for BullMQ.

---

## Medium

### M1. IPv6 counted per address; no cross-IP limit per account

- **Status (fix pass):** Fixed. The global limiter and the sign-in lockout group IPv6 by `/64`. A per-email budget of 20 failures an hour answers `429 TOO_MANY_ATTEMPTS` the same way for unknown emails.

- **Location:**
  - `src/modules/auth/sign-in-lockout.service.ts:18-19` (key = email hash + **full** IP);
  - `src/common/throttle/user-throttler.guard.ts:10` (`ip:${ip}`, full IP);
  - only `invite-ip-throttle.guard.ts:18` buckets IPv6 by `/64`.
- **Issue:**
  - A single home line or VPS usually holds a whole IPv6 `/64` (2^64 addresses). Each address gets its own:
    - 5 password tries per email;
    - 10 sign-ups a minute;
    - 20 sign-ins a minute.
  - Nothing limits failures for one email across IPs.
- **Exploit (confirmed in the H1 proof):** 8 wrong passwords from 8 addresses of one `/64` all answered `401`, never `429`. An attacker can guess one account's password from many addresses (bcrypt cost 12 is the only brake). They can also create accounts without limit, which feeds H3, M2 and M4.
- **Fix:**
  - Use `ipBucket()` (IPv6 → `/64`) in the global tracker and in the lockout key.
  - Add a per-email failure budget across all IPs: e.g. 20 failures an hour → `429` for that email from new IPs. Reset clears it, as today. Lock the attacker's IPs, not the account owner's: keep the email + IP lock as the main one, and make the cross-IP budget slow attackers down (with a delay) rather than lock the owner out.
  - Consider a sign-up check (App Attest / Play Integrity, or a CAPTCHA on the web) before launch marketing.

### M2. Invite codes are about 20 bits; a lucky guess reads a circle

- **Status (fix pass):** Fixed. New codes have 8 characters (`LAMBA-XXXX-XXXX`, about 40 bits); old 4-character codes keep working until renewed.

- **Location:** `src/modules/circles/invite-code.ts:7` (4 characters from 31 → 923,521 codes); `src/modules/circles/invites.controller.ts:44-47`; decision B in Phase 4 (every member sees the code).
- **Issue:**
  - Looking a code up shows the circle's name, member count and owner's name.
  - Accepting it shows every member, the board, and the newest 20 testimonies and requests, **decrypted** (they're the circle's shared text).
  - The only defences are 10 an hour per user and 30 an hour per IP (`/64`).
- **Exploit:** with L live circles, each guess succeeds with probability L / 923,521. At 5,000 live circles that's about 0.5% a guess, so about 1 in 20 accounts finds a circle within its first hour. Accounts are cheap (M1), and per-IP limits fall to H1 or to many `/64`s, so a modest botnet harvests circles. Accepting is noisy: the owner gets "X joined", which is the main real-world brake.
- **Fix:**
  - Longer codes, e.g. `LAMBA-XXXX-XXXX` (about 40 bits); the app's `normalizeCode` and the screens need the change.
  - Or keep 4 characters and add a **global** budget of failed look-ups, alerting on spikes, plus a per-account-age limit (new accounts 3 an hour).
  - Optional: owner approval for joins. This interacts with decision B; flag it for the product owner.

### M3. A missing `NODE_ENV` silently means development

- **Status (fix pass):** Fixed. `NODE_ENV` is required. Production refuses the CI secrets and the `.env.example` placeholders. Swagger is off in production.

- **Location:** `src/config/env.validation.ts:37-39` (`.default('development')`). The checks that depend on it:
  - production-only required keys: `:86-114`;
  - Swagger: `src/app.setup.ts:87`;
  - CSP: `:79`;
  - log level and transport: `src/config/logger.config.ts:16-19`;
  - Sentry sampling.
- **Issue:** a systemd unit or `.env` on the VPS without `NODE_ENV=production` starts the app as development:
  - `/docs` (the full API map) is public;
  - `RESEND_API_KEY`, Google and Apple keys and the playlist are no longer required;
  - with no Resend key, emails are only logged;
  - the logger asks for `pino-pretty`, a devDependency, which crashes or pulls dev tooling into production;
  - debug logs are on.
- **Fix:**
  - Make `NODE_ENV` required with no default, or default to `production`, with dev and test setting it explicitly (the e2e setup already does).
  - Log the effective `NODE_ENV` at startup.
  - Add a startup check that refuses known CI or example secrets in production (see I7).

### M4. No per-user storage limit through sync

- **Status (fix pass):** Fixed. Each user can keep at most 3,000 prayer points and 10,000 sessions (deleted ones count). New rows over the cap are refused per change with `SYNC_LIMIT_REACHED`.

- **Location:** `src/modules/sync/sync.controller.ts:46-48` (60 pushes a minute); `src/app.setup.ts:19` (2 MB body); appliers accept up to 500 new rows a push with text up to 2,000 to 5,000 characters each (`prayer-point.applier.ts:22-24`, `prayer-session.applier.ts:33`, `sermon-note.applier.ts:22`).
- **Issue / exploit:** one signed-in account can write about 60 MB a minute of new prayer points or notes, encrypted, so Postgres's own compression gains little. That's tens of GB a day per account, and a single-VPS disk fills. Accounts are free (M1).
- **Fix:**
  - Per-user caps per type, e.g. 5,000 prayer points, 20,000 sessions, 2,000 sermon notes. Past a cap, a change is refused with a new reason, like `LIMIT_REACHED`.
  - Or a per-day byte budget.
  - Disk-usage alerting (see the checklist).

### M5. Public routes without a rate limit do full database reads

- **Status (fix pass):** Fixed. `/v1/sermons` is cached 60 s per process and limited to 600 a minute per IP (also `/today`). `/v1/health` is cached 5 s and limited to 60 a minute per IP.

- **Location:**
  - `src/modules/sermons/sermons.controller.ts:32-34` (`@Public() @SkipThrottle()`): `SermonsService.list()` reads every visible sermon on each call, with no cache;
  - `/v1/health`: `SELECT 1` plus a Redis `PING` on each call;
  - `/v1/plans` and `/v1/challenges`: full reads, with an ETag but computed each time.
- **Issue:** a deliberate choice (church Wi-Fi shares one IP), but on one VPS an unauthenticated flood of `/v1/sermons` ties up the Prisma pool and CPU for everyone.
- **Fix:**
  - Cache the list in memory for 30–60 s, as `app-status` does.
  - Add a generous per-IP `limit_req` in nginx for these paths (e.g. 10 r/s, burst 50), which church Wi-Fi won't hit.
  - Restrict `/v1/health` to loopback or the monitor's IP in nginx, or serve a cheap liveness route publicly and keep the deep check private.

### M6. Backups on a self-managed VPS (accepted assumption now weaker)

- **Status (fix pass):** Runbook. Encrypted off-box backups, keeping the master key away from them, and a monthly restore test are in `docs/runbook-notes.md`.

- **Location:** `docs/backend.md` §7 ("Database backups are encrypted by the host and expire on the host's retention schedule").
- **Issue:**
  - That sentence assumed a managed database. On a VPS, `pg_dump` files hold every user's wrapped data key and all ciphertext.
  - If the same backup (or a VPS snapshot) also holds `.env`, the encryption protects nothing.
  - Deleted users live on in every backup until it's purged. `backend.md` §16 promises real deletion, and Apple's guidance expects it.
- **Fix:**
  - Encrypt dumps on the box with a public key whose private half isn't on the VPS (e.g. `age -r`).
  - Ship them off-box.
  - Never back up `.env` with them; keep the master key in a password manager or secret store.
  - Fix a retention (e.g. 14–30 days), state it in the privacy policy, and do a restore test (block 6.4).
  - Provider snapshots of the whole disk include `.env`: treat them as secret, or keep secrets outside the snapshotted disk.

---

## Low

### L1. Social ID tokens aren't bound to a nonce

- **Status (fix pass):** Later. Needs the app to pass a nonce.

- **Location:** `src/modules/auth/google-auth.service.ts:56-59`; `src/modules/auth/apple-auth.service.ts:105-110`.
- **Issue:** the audience, issuer, expiry and signature are all checked; there's no `nonce`. A token that leaks (a log on the phone, a proxy, a malicious SDK in the app) can be replayed to sign in until it expires (Google about 1 h). The same token also passes account-deletion and email-change confirmation for 5 minutes after `iat`.
- **Fix:** the app makes a random nonce and passes it to Google (the `nonce` parameter in Google Sign-In / Credential Manager) and Apple (the SHA-256 of it, as `nonce`), then sends the raw nonce to the API. The API checks the token's `nonce` claim and spends the nonce once in Redis. Coordinate with the app.

### L2. The legacy unbound data-key AAD is still accepted

- **Status (fix pass):** Fixed. The `lamba:dek:v1` fallback is gone. The dev database had no v1 keys, so nothing needed rewrapping.

- **Location:** `src/common/crypto/crypto.service.ts:173-189`; `src/common/crypto/aes-gcm.ts:19`.
- **Issue:** keys wrapped with `lamba:dek:v1` aren't bound to a user id. Only dev databases have them. Someone with write access to the production database could copy such a blob between rows and still have it unwrap.
- **Fix:** production starts empty, so remove the fallback before launch, or disable it when `isProduction`.

### L3. The master key can't be rotated

- **Status (fix pass):** Later. Master-key rotation comes with the key-management work after launch.

- **Location:** `src/common/crypto/master-key.ts:40-45` (the keyring is always `{1: ENCRYPTION_MASTER_KEY}`).
- **Issue:** the format supports versions, but there's no way to add a key 2 and rewrap. A suspected leak would need a code change under pressure.
- **Fix:**
  - Accept `ENCRYPTION_MASTER_KEYS` (version → key) plus `ENCRYPTION_MASTER_KEY_CURRENT`.
  - Add a CLI that rewraps every `User.dekWrapped` (and drains pending `apple-revoke` jobs).
  - Write the steps in the runbook.

### L4. 5xx details go to logs and Sentry

- **Status (fix pass):** Fixed. Prisma uses `errorFormat: 'minimal'`. The error filter logs Prisma errors as name, code and stack only, and Sentry's `beforeSend` blanks Prisma error messages.

- **Location:** `src/common/filters/http-exception.filter.ts:50-51`; `src/prisma/prisma.service.ts:13`.
- **Issue:** unexpected errors are logged and sent with their full message. A `PrismaClientValidationError` or an unknown request error prints the call with its arguments: emails, names, ids, sometimes byte blobs. Clients still only see `INTERNAL`, which is good.
- **Fix:**
  - `new PrismaClient({ adapter, errorFormat: 'minimal' })`.
  - A Sentry `beforeSend` that drops `exception.values[].value` for Prisma error classes, or keeps only `name` and `code`.

### L5. Invite codes in access logs

- **Status (fix pass):** Fixed in the API log (`/v1/invites/:code`). The nginx `log_format` is in the runbook.

- **Location:** `src/config/logger.config.ts:30-34` logs `url` without its query, but the code is in the path (`/v1/invites/LAMBA-AB2C/accept`). nginx's default `combined` format logs it too.
- **Fix:** in the serializer, rewrite `/v1/invites/<code>` → `/v1/invites/:code`. Use the same idea in an nginx `log_format`, or turn access logging off for that location.

### L6. Email-link tokens in the https query string

- **Status (fix pass):** Later. Needs the web fallback page.

- **Location:** `src/mail/mail.links.ts:30-34` (`${APP_WEB_URL}/reset-password?token=…`).
- **Issue:** the fallback page's server logs, any analytics script on it, and `Referer` headers to its assets would hold live reset tokens (1 h) and verify tokens (24 h).
- **Fix:**
  - Put the token in the fragment (`#token=`) for the web link; the page reads `location.hash` and hands it to the app.
  - Serve the page with `Referrer-Policy: no-referrer` and no third-party scripts.

### L7. Mail relay with a name the sender chose

- **Status (fix pass):** Accepted for now. Sign-up stays at 10 a minute per IP (now `/64` for IPv6); a per-recipient mail cap comes later.

- **Location:** `src/modules/auth/auth.controller.ts:65` (10 sign-ups a minute per IP); `src/modules/auth/email-verification.service.ts:56-74`; `src/modules/users/account.service.ts:155-179`.
- **Issue:** anyone can make Lamba send "Welcome" and "Verify your email" to any address. The greeting holds a name of up to 80 characters that the sender chose, so a link or phone number can go in it. Combined with M1, this is a spam or phishing channel that hurts the sending domain's reputation.
- **Fix:**
  - Don't use the name in mail to an unverified address, or strip URL- and phone-like text from names in mail.
  - Cap mails per recipient (e.g. 3 a day for any template other than reset).

### L8. Reported testimonies can be rewritten

- **Status (fix pass):** Fixed. Sharing again over a hidden testimony, or one with an open report, answers `409 TESTIMONY_LOCKED`.

- **Location:** `src/modules/circles/testimonies/testimonies.service.ts:98-116` (sharing again with the same `pointId` updates the row in place, whatever its `hiddenAt` or open reports).
- **Issue:** after members report a testimony, its author can replace the text. The moderator's report detail then decrypts the new text, and `hide` / `dismiss` decide on something nobody reported.
- **Fix:** refuse the update while `hiddenAt` is set or an open report exists (`409`). Or snapshot the reported text (encrypted, with the author's key) when the report is made.

### L9. Staff TOTP lockout resets every 15 minutes

- **Status (fix pass):** Later. A longer lockout and alerts on staff TOTP failures.

- **Location:** `src/modules/admin/auth/admin-auth.constants.ts:4-5`.
- **Issue:** with a staff password known, the attacker gets 5 guesses every 15 minutes, 480 a day. With 3 codes valid in each window, that's about 0.14% a day of getting in. Nobody is told.
- **Fix:**
  - Lock for longer as failures pile up (e.g. 20 in a day → locked until a super admin resets it).
  - Email the staff member, and alert, on any TOTP failure burst and on a staff sign-in from a new IP.

### L10. YouVersion quota can be spent by any user

- **Status (fix pass):** Fixed. Only translation ids in the cached list go upstream; upstream 404s are cached for 10 minutes. The per-user Bible limit was not added; the general 120 a minute still applies.

- **Location:** `src/modules/bible/dto/chapter-params.dto.ts:7-12` (any translation id from 1 to 999,999,999); `bible.service.ts`.
- **Issue:** each unknown translation, book and chapter is a cache miss that goes upstream. The default 120 a minute per user, across a few accounts, spends the per-key YouVersion limit, and the Bible goes down for everyone.
- **Fix:** check the id against the cached translation list before calling upstream; cache 404s briefly; add a per-user limit on Bible routes (e.g. 30 a minute).

### L11. CI hardening

- **Status (fix pass):** Fixed. `permissions: contents: read`; actions pinned to commit SHAs.

- **Location:** `.github/workflows/ci.yml` (no `permissions:`; `actions/checkout@v5` and `setup-node@v5` by tag).
- **Fix:** add `permissions: { contents: read }` at the top and pin the actions to commit SHAs. The impact is low: CI holds no real secrets.

---

## Info

- **I1. Dependencies.**
  - `npm audit --omit=dev`: 3 high, all one advisory: `effect` ≤ 3.22 ReDoS (GHSA-7589-6fvf-x4pw), through `@prisma/config` ← `prisma`. It's used only when the Prisma CLI parses its config, never on request data, so it isn't reachable. npm's "fix" is a downgrade to Prisma 6: don't take it; update when Prisma ships a patched `effect`.
  - `npm audit` (with dev): adds 19 moderate in jest, `glob`, `minimatch` and `@nestjs/cli`, all build or test tooling. Not shipped if production installs with `npm ci --omit=dev` (see the checklist).
- **I2. Enumeration.**
  - Sign-up says `409 EMAIL_IN_USE`, a product choice common in mobile apps. Sign-in, forgot-password and staff step 1 answer the same way whether or not the account exists, and the timing matches: a dummy bcrypt runs for unknown and passwordless accounts.
  - `ACCOUNT_SUSPENDED` is only said after the right password.
  - Circle, testimony and request ids from outside a circle are `404`, the same as for an unknown id.
- **I3. Redis holds plaintext.**
  - Queued mail jobs hold reset and verify tokens, emails and names until sent; failures keep them up to 24 h (tokens expire sooner).
  - Session records hold the user agent.
  - Board caches hold names.
  - It's fine only while Redis is private and password-protected (H2).
- **I4. What deletion leaves behind.**
  - **Third parties:** Resend's logs (emails with links), Sentry events (user ids), push receipts at Expo.
  - **On the server:** backups (M6), and the staff-typed `reason` text in audit rows (`admin-users.service.ts:435`), which may name the person.
  - The audit trail keeps no ids (by design). List these in the privacy policy.
- **I5. Accepted risks re-read.**
  - **Token takeover (Phase 4 D):** unchanged, low.
  - **Every member sees the invite code (B):** acceptable once M2 is fixed; today it widens M2, because any member's shared screenshot leaks the code.
  - **The word-of-the-day push to a suspended user:** still rare and harmless.
- **I6. Sessions and the refresh race.**
  - Two refreshes at once from the real app make the second look like a replay, which ends the session (a forced sign-out, not a security problem).
  - The app should serialize refreshes.
- **I7. Secrets.**
  - **History is clean:** no `.env`, `.p8`, `.pem`, API keys, DSNs or URLs with passwords in any commit; `.env.example` never held real values. `.gitignore` covers `.env` and `.env.*.local`.
  - The CI-only `JWT_SECRET` and `ENCRYPTION_MASTER_KEY` (`ci.yml:37-38`) are public. Nothing stops them being used in production: add the refusal from M3, e.g. refuse any value containing `ci-only`, and refuse the base64 of the CI key.
  - **Same JWT secret for app and staff tokens:** audience pinning keeps them apart, but a separate `ADMIN_JWT_SECRET` would limit a leak's blast radius. Optional.
- **I8. No CORS, no cookies.** The API sets no CORS headers, so the `lamba-admin` web app must call it from its server (Next.js route handlers) or the API must allow exactly the panel's origin. Don't use `origin: *`. There are no cookies, so no CSRF.
- **I9. Checked and fine.**
  - **Access tokens:** HS256 pinned, issuer and audience pinned, `exp` / `sid` / `jti` required, 15 minutes. App and staff audiences are separate both ways. The session is checked in Redis on every request, failing closed.
  - **Refresh tokens:** single-use through a Lua `GETDEL`, replay ends the session, SHA-256 stored.
  - **Revocation:** sessions end on sign-out, password change and reset, suspension, deletion and staff demotion. Suspension is race-safe both ways.
  - **Passwords:** bcrypt 12, NFC, the 72-byte limit enforced (no silent cut), a common-password list, a lockout counted before the check (atomic).
  - **Email tokens:** 32 random bytes, SHA-256 stored, single use with a conditional update, 1 h / 24 h. Reset ends every session and every other reset link. An email change retires old verify and reset links, so an old link can't verify a new address.
  - **Social sign-in:** Google checks the audience list, the issuer (the library) and expiry. Apple checks RS256, issuer, audience, `exp` and `iat`. Linking needs both sides verified, so pre-hijack attempts end at `ACCOUNT_EXISTS`.
  - **Staff two-factor:** the TOTP is checked in constant time, replays are refused atomically, the setup code is one-time, hashed and expires in 24 h, the secret is encrypted with the person's own key, and tickets are single-use and hashed.
  - **Authorization:**
    - admin routes are default-deny on the matched route;
    - the role is read from the database on each request;
    - staff can't act on themselves, only super admins act on staff, and the last super admin is kept;
    - `CircleMemberGuard` / `CircleOwnerGuard` check UUIDs, and outsiders get `404`;
    - every testimony, request, member and gap lookup is scoped to `circleId` (and the session to its owner);
    - push-token deletes, word feedback and reports are scoped to the caller.
  - **Validation:**
    - Zod on every body and query (unknown keys stripped, so no mass assignment);
    - strings and arrays bounded;
    - NUL refused globally (sync push handles it per change);
    - unvalidated `@Param`s are only compared with Prisma's parameters (the id columns are text, so no cast errors);
    - admin cursors are validated after decoding.
  - **Raw SQL:** every `$queryRaw` / `$executeRaw` uses tagged templates. The two `$executeRawUnsafe` (cleanup, savepoints) and `Prisma.raw` (sync) interpolate only constant table and column names.
  - **Regular expressions:** no catastrophic patterns on user input. The passage HTML parser is a linear tokenizer with a 1 MB cap. The CSV reader is a linear state machine, used from the CLI only.
  - **Outbound calls:** fixed HTTPS hosts only (YouVersion, YouTube, Expo, Apple, Google, Resend), so no SSRF. Params are validated or encoded. Timeouts are set on YouVersion, YouTube, Apple (10 s) and Expo (`AbortSignal.timeout`). Resend's and Google's certificate fetches use their SDK defaults.
  - **Crypto:**
    - AES-256-GCM with a random 96-bit IV per seal and a 128-bit tag;
    - the version byte is inside the AAD;
    - every field has its own context;
    - data keys are bound to their user (v2);
    - detached seals use their own AAD;
    - keys print as `[UserKey]`.
  - **Responses and headers:** errors never carry stacks or internal reasons; body-parser errors map to 4xx; helmet is on (CSP in production); `x-powered-by` is off; Swagger is off in production (if M3 is fixed).
  - **Logs, Sentry, push and audit:** request logs hold no bodies, query strings or auth headers. Sentry collects no headers, bodies, queries, user info or database data. Push texts carry no shared text. Audit meta holds field names only.

---

## Proofs run

Throwaway specs in the session scratchpad, against an isolated database and Redis db 14, both dropped afterwards.

- **A, IP spoofing (H1, M1):**
  - 7 wrong passwords with one `X-Forwarded-For` → `401 ×5, 429 ×2`.
  - 15 with a new IPv4 each → `401 ×15`.
  - 8 from one IPv6 `/64` → `401 ×8`.
- **B, idempotency growth (H3):**
  - 60 Amens with new keys on a testimony of 5,000 emoji → 61 records (with the accept) of about 26.7 KB each, TTL 86,400 s.
  - At 120 a minute that's about 4.6 GB per account over 24 h.

---

## Deployment checklist for the VPS

### Network

- [ ] Firewall (ufw or nftables) on: allow 22 (preferably from known IPs only), 80 and 443; deny everything else.
- [ ] **Don't rely on ufw for Docker-published ports.** Publish nothing from Postgres or Redis. If you must, bind `127.0.0.1:` explicitly (H2).
- [ ] The API listens on `127.0.0.1:3000` only (H1). Check with `ss -ltnp`: nothing but nginx/Caddy and sshd on public addresses.
- [ ] The worker opens no ports (it doesn't today; keep it that way: no Bull Board in production, or put it behind the VPN or auth).
- [ ] SSH: keys only, `PasswordAuthentication no`, `PermitRootLogin no`, fail2ban or an equivalent; unattended security upgrades on.

### Reverse proxy and TLS

- [ ] HTTPS only. Redirect port 80 to 443. TLS 1.2+ with automatic renewal (Caddy does this by default; certbot timer for nginx). HSTS is already sent by helmet.
- [ ] Headers to the API:
  - nginx: `proxy_set_header X-Forwarded-For $remote_addr; proxy_set_header Host $host; proxy_set_header X-Forwarded-Proto $scheme;`;
  - Caddy: the defaults.
  - The API keeps `trust proxy 1` (one hop). If a CDN (e.g. Cloudflare) is added later, revisit this (H1).
- [ ] `client_max_body_size 3m` (sync push is 2 MB) and sensible timeouts (`proxy_read_timeout 30s`).
- [ ] `limit_req` per IP on `/v1/auth/`, `/v1/admin/auth/` and `/v1/sermons*`, plus a broad one (e.g. 20 r/s, burst 100) on everything (M5). Remember CGNAT and church Wi-Fi: keep it generous.
- [ ] `/v1/health` allowed only from loopback and the uptime monitor, or a shallow public liveness route (M5).
- [ ] Access logs: a `log_format` that drops query strings and masks `/v1/invites/<code>` (L5); rotate them and keep them 14 days.
- [ ] `/docs` returns 404 in production. Verify after deploy: `curl -I https://api…/docs`.

### Postgres

- [ ] Listens on `localhost` / `127.0.0.1` only (`listen_addresses`), with `pg_hba.conf` `scram-sha-256` for local TCP and no `trust`.
- [ ] A dedicated role for the app (owner of the database, not a superuser) with a long random password. Migrations run as that role, or as a separate migrator role.
- [ ] Backups: a nightly `pg_dump -Fc`, encrypted to a public key that's **not** on the VPS (`age -r …`), copied off-box, kept 14–30 days, with an alert if a night is missed (M6). A restore test is done and dated in the runbook.
- [ ] `.env` and the master key are **never** in the same backup. Treat whole-disk snapshots as secret.

### Redis

- [ ] `bind 127.0.0.1 ::1`, `protected-mode yes`, `requirepass` (or an ACL user) with a long random password in `REDIS_URL` (H2).
- [ ] `maxmemory` set (e.g. 50–60% of RAM) with `maxmemory-policy noeviction`: BullMQ needs it. Alert on `used_memory` above 70% (H3).
- [ ] `appendonly yes` (as in compose). Rename or disable `FLUSHALL`, `FLUSHDB`, `CONFIG` and `DEBUG` (`rename-command`) for the app user, or use an ACL user without `@dangerous`.
- [ ] Redis isn't backed up as a source of truth (sessions and queues). After a restore, users simply sign in again.

### The app processes

- [ ] Run the API and the worker as an unprivileged user (e.g. `lamba`), not root. systemd units with:
  - `User=lamba`, `NoNewPrivileges=yes`, `ProtectSystem=strict`, `ProtectHome=yes`, `PrivateTmp=yes`;
  - `ReadWritePaths=` only where needed;
  - `Restart=on-failure`.
  - Or containers that run as non-root with no published ports.
- [ ] `NODE_ENV=production` set explicitly in both units, until M3 makes it required. Check the startup log.
- [ ] Install with `npm ci --omit=dev` (after `nest build` and `prisma generate` in a build step), so jest, glob and the rest of the dev tooling (I1) never reach the server.
- [ ] **Secrets:** one env file (e.g. `/etc/lamba/lamba.env`) owned by `root:lamba`, mode `0640`, read by both units via `EnvironmentFile=`. The API and the worker share:
  - `DATABASE_URL`, `REDIS_URL`;
  - `JWT_SECRET` (the API only strictly needs it; the worker doesn't sign tokens);
  - `ENCRYPTION_MASTER_KEY` (both: the worker decrypts for pushes, Apple revoke and word of the day);
  - `RESEND_API_KEY`, Apple keys, `EXPO_ACCESS_TOKEN`, YouVersion and YouTube keys.
  - Keep the file out of the repo, out of backups and out of the shell history.
- [ ] **Generate fresh secrets:** `openssl rand -base64 48` for `JWT_SECRET`; `openssl rand -base64 32` for `ENCRYPTION_MASTER_KEY`. Never the CI values (I7). Store a copy of the master key in the team's password manager: losing it loses every user's private text.
- [ ] Run `prisma migrate deploy` on deploy, as part of the release step, before starting the new API.
- [ ] Create the first super admin with `npm run admin:create` (the password goes in on stdin). Give the setup code to the person directly, not through chat.

### Monitoring and alerts (block 6.4)

- [ ] Sentry DSN set (API and worker).
- [ ] Uptime check on `/v1/health`.
- [ ] Alerts on:
  - disk above 80% (M4);
  - Redis memory above 70% (H3);
  - the BullMQ backlog (`mail`, `push`) growing for 15 minutes;
  - failed sermon syncs;
  - a 5xx rate above 1%;
  - bursts of `TOO_MANY_ATTEMPTS` and `TOTP_INVALID` (L9);
  - staff sign-ins (a daily digest).
- [ ] Log retention: journald / pino output rotated, with a 14–30 day window. Logs hold user ids and paths, never bodies.

### Before launch (from the findings)

1. H1: bind to loopback and set the proxy header.
2. H2: production compose or native services without public ports; Redis password.
3. H3: cap or shrink idempotency records, and limit Amen and pray.
4. M3: require `NODE_ENV`; refuse CI and example secrets in production.
5. M1: bucket IPv6 by `/64` everywhere, and add a per-email failure budget.
6. M6: encrypted off-box backups, and a restore test.
7. L2: drop the legacy AAD fallback while the production database is still empty.
8. Decide M2 (longer codes) with the app team before the app's invite screens ship.

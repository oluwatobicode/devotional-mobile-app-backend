# Lamba API — build plan

What gets built in each block, how we know it's done, and how agents work through it.
The phases and blocks match the README; the reasoning behind each rule is in [backend.md](backend.md).
When a block's scope changes, update this file and the README in the same change.

---

## How the work runs

### One phase at a time

```
 Builder agents (one per block)  →  Reviewer agent  →  Test agent  →  You review and commit
   parallel where "needs" allow       whole phase        whole phase
```

1. **Builder agent, one per block.** Builds the block **and its tests**, runs every check, and reports back. Blocks whose needs are all done can run at the same time (e.g. 1.2 and 1.3).
2. **Reviewer agent, once per phase.** A fresh agent that hasn't seen the builders' reasoning. Reads the whole phase's changes against this plan, `backend.md` and the conventions in the README. Fixes clear problems directly and lists anything that needs your decision.
3. **Test agent, once per phase.** Writes the tests that cross block boundaries (e.g. sign up → sync → board), edge cases and race conditions, runs the full suite, and reports failures. It doesn't change product code; bugs go back to a builder.
4. **You** review the summary and commit.

### Rules for builder agents

- **Isolation.** Each builder works in its own git worktree on a branch named `block/<id>` (e.g. `block/1.2`), and commits there. Parallel builders never touch the same checkout.
- **Own database and Redis.** Each builder uses its own Postgres database (`lamba_block_1_2`) and Redis db index, so parallel e2e runs can't clash. Create it with `createdb` inside the compose container and run `prisma migrate deploy` against it.
- **Read first:** the block below, the `backend.md` sections it names, the README conventions, and the existing code in `src/common`.
- **Stay in scope.** Build only your block. If something outside it must change (schema, a shared file), keep it minimal and call it out in the report.
- **Schema changes** go in a new Prisma migration named after the block (`npx prisma migrate dev --name block_2_5_apple`).
- **Done means** all of these pass: `npm run typecheck`, `npm run lint:check`, `npm test`, `npm run test:e2e`, and the block's "Done when" list. Tick the block's boxes in the README.
- **Report:** what was built (files, endpoints), decisions made, anything that deviates from this plan or `backend.md`, and open questions.

### Rules for every block

- Responses match the app's TypeScript types (from the app repo). Never invent a shape the app already has.
- Errors use `AppException` with a code from `messages.config.ts` and a friendly message.
- Every input is validated with a Zod schema in the module's `dto/`.
- Private text is never logged, never returned to anyone but its owner, and stored encrypted.
- Third-party services sit behind one provider file, which tests replace with a fake.

---

## Before Phase 2: things only you can provide

| #   | What                                                                                                                                                                                                               | Needed by          |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------ |
| Q1  | ~~Path to the app repo~~ **Answered:** `/Users/macbook/Documents/treasure/lamb-app`. Handoff doc: `lamb-app/docs/backend.md`; types in `lamb-app/src/lib/` and `src/stores/`                                       | 1.3, 2.x, 3.1, 4.x |
| Q2  | ~~Shared streak cases~~ **Answered:** created in 3.1 from the app's `src/lib/progress.ts` (the app has no tests yet): `test/fixtures/streak-cases.json`. Portable JSON; the app can copy it and run the same cases | 3.1                |
| Q3  | **The https fallback domain** for email links (e.g. `https://lamba.app/reset`)                                                                                                                                     | 2.4                |
| Q4  | **Hosting choice** for staging (API, worker, Postgres, Redis; a region near Lagos)                                                                                                                                 | end of Phase 1     |
| Q5  | **Apple and Google credentials** (bundle id, team id, key, client ids)                                                                                                                                             | 2.5                |
| Q6  | ~~The 7 challenges and the reading plans to seed~~ **Answered:** copied from the app (`circles.json` `challenges`, `reading-plans.json`) to `prisma/data/`, upserted by `prisma/seed.ts` (4.1, 4.1a)               | 4.1, 3.4           |

### Schema additions this plan needs

Found while planning; each is added by the block that needs it:

| Field                                                       | Block | Why                                                                              |
| ----------------------------------------------------------- | ----- | -------------------------------------------------------------------------------- |
| `User.localImportAt DateTime?`                              | 3.5   | Lets the one-time upload of existing local data skip the 3-day date window, once |
| `User.suspendedAt DateTime?`                                | 5.4   | "Suspend user" moderation action                                                 |
| `User.totpSecretEnc Bytes?`, `User.totpEnabledAt DateTime?` | 5.2   | Staff two-factor sign-in                                                         |
| `Testimony.hiddenAt`, `CircleRequest.hiddenAt`              | 5.5   | Auto-hide at 3 open reports (columns added in 4.8; lists already leave them out) |

---

## Phase 1 — Foundation and sermons

### 1.1 Project setup — done

### 1.2 App status — needs: 1.1

**Build**

- `src/modules/app-status/`: `GET /v1/app-status?platform=ios|android` (public) → `AppStatusResponse` from `lamb-app/src/lib/app-status.ts`: `{ minVersion, maintenance, message: string | null, storeUrl?, statusUrl? }`. `storeUrl` / `statusUrl` can differ per platform.
- `Cache-Control: public, max-age=60` (the handoff doc asks for ~1 minute).
- Reads `AppSetting` `app_status`; cached in memory 30 s and in Redis.
- **Static fallback:** if Postgres and Redis both fail, return a hard-coded safe default with 200.
- **Maintenance guard** (global): while `maintenance` is on, every route returns `503 { error: { code: "MAINTENANCE" } }`, except routes marked `@AllowDuringMaintenance()` (app-status, health).
- Seed a default `app_status` row (`prisma/seed.ts`, created here).

**Done when**

- E2e: normal, maintenance on (other routes 503, app-status 200), database down (fallback returned).
- E2e: the 121st request in a minute to a throttled route returns 429 `RATE_LIMITED` (first real test of 1.1's rate limit).

### 1.3 Sermons — needs: 1.1

**Build**

- `src/types/sermon.types.ts`: the `Sermon` type from `lamb-app/src/lib/sermons.ts` plus `publishedAt` (handoff doc §1.2): `{ id, title, duration (seconds), preacher?, series?, part?, topic?, publishedAt }`. Topics are the lowercase ids `faith | prayer | purpose | family | finance | purity` (the database enum is uppercase; map it). Optional fields are left out, not `null`.
- `series` is set only for series of 2 or more sermons (handoff doc §1.2).
- `youtube.provider.ts`: `listPlaylistItems`, `getVideos` (batches of 50, timeout, retry on 5xx/429, key never logged).
- `title-cleaner.ts`, `topic-guesser.ts`: pure functions.
- `sermon-sync.service.ts`: the 8 steps in backend.md §10.
- `jobs/sermon-sync.job.ts`: weekly repeatable job (fixed scheduler id), runs at worker start if there are no sermons; `npm run sermons:sync` to run by hand.
- `GET /v1/sermons` → `{ playlistId, sermons: Sermon[] }` (same shape as the app's `src/data/sermons.json`): newest first, without removed / hidden / non-embeddable; ETag + `If-None-Match` → 304; `Cache-Control: public, max-age=300`.
- `GET /v1/sermons/today?date=YYYY-MM-DD`: `AppSetting` `today_sermon`, else the app's daily cycle (`days since 1970 % count` over the newest-first list, same as `todaysSermon()` in the app). `date` is the phone's local day; defaults to today in Lagos.

**Done when**

- Unit: title cleaner and topic guesser against real titles. `lamb-app/src/data/sermons.json` already holds cleaned titles, preachers, series and topics for the playlist: use it as the expected output where the raw titles are available, and save fixtures in `test/fixtures/`. Skip rules for Shorts / private / non-embeddable.
- E2e with a fake provider: insert, update, soft delete, coming back, `ADMIN` topic kept, ETag gives 304.
- A real sync against YouTube fills the local database (run by hand, needs `YOUTUBE_API_KEY`).

---

## Phase 2 — Accounts

backend.md §6 (auth), §7 (encryption), §16 (deletion).

### 2.1 Crypto and security helpers — needs: 1.1

**Build** (`src/common/crypto/`, `src/common/utils/`)

- `generateDataKey()`, `wrapKey(dek, aad)` / `unwrapKey(wrapped, aad)` with the master key (AES-256-GCM). A user's key is wrapped with AAD `lamba:dek:v2:<userId>` (bound to that user; `createUserKey(userId)`, so `newUserData` picks the id); detached one-off keys with `lamba:detached-key:v1`. Old `lamba:dek:v1` user keys are read and rewrapped on first use (dev data only).
- `encrypt(dek, text) → Bytes` / `decrypt(dek, bytes) → text`. Format: `version(1) | iv(12) | tag(16) | ciphertext`.
- `CryptoService.forUser(userId)`: loads and unwraps the user's key, cached in memory for 5 minutes.
- `password.ts`: bcrypt (cost 12), at least 8 characters, rejects the 10,000 most common passwords (list in `src/common/utils/common-passwords.txt`).
- `token.ts`: `randomToken()` (32 bytes, base64url), `sha256()`.
- `ENCRYPTION_MASTER_KEY` and `JWT_SECRET` become required.

**Done when**

- Unit: round trip; a changed byte fails to decrypt; wrong key fails; version byte present; common password rejected.

### 2.2 Email — needs: 1.1

**Build** (`src/mail/`)

- `mail.service.ts`: the only file that talks to Resend. Sends through a BullMQ `mail` queue so failures retry.
- Without `RESEND_API_KEY` (dev, test): logs the email instead of sending.
- Templates as functions returning `{ subject, html, text }`: welcome, verify-email, reset-password, password-changed, email-changed, account-deleted.

**Done when**

- Unit: each template renders with its links; no template includes private data.
- E2e: queueing an email in test mode records it in a fake transport.

### 2.3 Sessions and email sign-in — needs: 2.1

**Build** (`src/modules/auth/`)

- `POST /auth/sign-up` `{ name, email, password, timezone? }` → creates `User` (with a new wrapped data key) and default `Preferences`. `timezone` defaults to `Africa/Lagos`. Emails are trimmed and lower-cased.
- **User shape** (handoff doc §2, `lamb-app/src/stores/auth.ts`): `{ id, name, email, emailVerified, joinedAt, campus? }`. One mapper (`auth.mapper.ts`) builds it everywhere.
- **Exact messages the app already shows:** `Email already in use`, `Wrong email or password`.
- `POST /auth/sign-in`, `POST /auth/refresh`, `POST /auth/sign-out`.
- Returns `{ user, accessToken, refreshToken, expiresIn }`.
- Access token: `jose` HS256, 15 minutes, `{ sub, sid, jti }`.
- Session `lamba:session:{sid}` in Redis, 30-day sliding TTL, extended at most once an hour; `lamba:user-sessions:{userId}` set.
- Refresh token: opaque; stored as `refresh:{sha256}`; spent with `GETDEL` and rotated. A spent token is remembered (`refresh-used:{hash}` → sid); presenting it again kills that session.
- Global `SessionGuard` (skips `@Public()`), `@CurrentUser()` decorator.
- Lockout: 5 failures per email + IP → 15 minutes (`TOO_MANY_ATTEMPTS`). Each try is counted atomically _before_ the password is checked (a success clears it), so parallel requests can't get more than 5 guesses.
- Rate limiter tracks signed-in requests by user id.
- Redis down: sessions, refresh and the lockout fail closed with `503 AUTH_UNAVAILABLE` (never 500, never skipped).
- Codes: `EMAIL_IN_USE`, `WRONG_CREDENTIALS`, `WEAK_PASSWORD`, `TOO_MANY_ATTEMPTS`, `SESSION_EXPIRED`, `UNAUTHORIZED`, `AUTH_UNAVAILABLE`.

**Done when**

- E2e: sign up → sign in → call a protected route → refresh → old refresh token replayed kills the session → sign out makes the access token fail immediately.
- E2e: lockout after 5 failures; same error message for unknown email and wrong password.

### 2.4 Email verification and password reset — needs: 2.2, 2.3

**Build**

- `POST /auth/verify-email` `{ token }`, `POST /auth/verify-email/resend`.
- `POST /auth/forgot-password` `{ email }`: always 200; 3 an hour per email.
- `POST /auth/reset-password` `{ token, password }`: signs out every session; sends password-changed.
- Tokens: 24 h verify, 1 h reset, only SHA-256 stored in `EmailToken`, single use.
- Links: `lambapp://verify-email?token=…` and `lambapp://reset-password?token=…` with the https fallback (Q3).
- Welcome + verify emails sent at sign-up.
- Forgot-password for a Google / Apple-only account sends a "how you sign in" email instead of a reset link (same answer to the caller).
- Codes: `LINK_INVALID` (unknown, expired, used: one message), `WEAK_PASSWORD`, `AUTH_UNAVAILABLE`.

**Done when**

- E2e: verify works once, expired / used / unknown tokens fail with one message; forgot-password for an unknown email still 200 and sends nothing; reset signs out other sessions.

### 2.5 Google and Apple sign-in — needs: 2.3

**Build**

- `google-auth.service.ts`: verifies the ID token against `GOOGLE_CLIENT_IDS`.
- `apple-auth.service.ts`: verifies the identity token with Apple's keys (`aud` = bundle id); exchanges the authorization code for a refresh token (client secret signed with the `.p8` key) and stores it encrypted; saves the name on first sign-in.
- `POST /auth/google` `{ idToken, timezone }`, `POST /auth/apple` `{ identityToken, authorizationCode?, name?, timezone }`.
- Linking rules from backend.md §6: link only when both sides are verified; otherwise `ACCOUNT_EXISTS` ("Sign in with your password, then link Google in Settings").
- A new account needs a provider-verified email (Google `email_verified`; Apple `email_verified` true / "true", missing = unverified); otherwise `400 SOCIAL_EMAIL_UNVERIFIED`. Already linked identities sign in regardless.
- Apple env keys become required.
- Codes: `ACCOUNT_EXISTS`, `SOCIAL_SIGN_IN_FAILED`, `SOCIAL_EMAIL_MISSING`, `SOCIAL_EMAIL_UNVERIFIED`, `SIGN_IN_METHOD_UNAVAILABLE`.

**Done when**

- E2e with fake providers: new user, returning user, link to a verified account, refuse to link to an unverified one, Apple name kept from the first sign-in only.

### 2.6 Account — needs: 2.4

**Build** (`src/modules/users/`)

- `GET /me` (`{ user, signInMethods }`), `PATCH /me` (name, campus, timezone, email).
- Changing email: sets `emailVerifiedAt = null`, sends verify to the new address and email-changed to the old one.
- **Changing email must be re-confirmed** (a different address after trim + lower-case; the same address is a no-op). Name, campus and time zone need nothing.
  - Password accounts send `currentPassword`. Missing → `400 CURRENT_PASSWORD_REQUIRED`; wrong → `400 WRONG_PASSWORD`.
  - Accounts without a password send a fresh provider sign-in, as `DELETE /me` does: `{ provider: 'google', idToken }` or `{ provider: 'apple', identityToken }`. Fresh = token `iat` within the last 5 minutes; otherwise `REAUTH_FAILED`.
  - Checked before anything else is answered (even `EMAIL_IN_USE`). Shared with delete account (`AccountConfirmService`).
- `POST /me/password` `{ currentPassword, newPassword }`: signs out other sessions, sends password-changed. Wrong current password: `That isn't your current password` (the app's wording).
- Change password, email change and delete account share one per-user counter: 5 wrong passwords → 15 minutes (`429 TOO_MANY_ATTEMPTS`).
- Codes: `WRONG_PASSWORD`, `SAME_PASSWORD`, `WEAK_PASSWORD`, `NO_PASSWORD`, `CURRENT_PASSWORD_REQUIRED`, `CONFIRM_WITH_PROVIDER`, `PROVIDER_NOT_LINKED`, `REAUTH_FAILED`, `EMAIL_IN_USE`, `TOO_MANY_ATTEMPTS`, `AUTH_UNAVAILABLE`.

**Done when**

- E2e: each field updates; email change flow; wrong current password rejected.
- E2e: email change without confirmation → 400; wrong password → 400 and counted; lockout → 429; right password → changed; Google-only account with a fresh token → changed; a token for another identity → refused; a name-only change needs no password.

### 2.7 Delete account — needs: 2.5, 2.6

**Build**

- `DELETE /me` `{ password }`, or `{ provider: 'google', idToken }` / `{ provider: 'apple', identityToken }` (a fresh sign-in with an identity already linked to the account) for accounts without a password.
- **Decided:** accounts without a password confirm with a fresh provider sign-in (token `iat` within 5 minutes, else `REAUTH_FAILED`), not by typing `DELETE`. The app's `deleteAccount` (`lamb-app/src/lib/api/auth.ts`) needs to change to match.
- The `apple-revoke` retry job gives up at once (`UnrecoverableError`) when the seal can't be opened or Apple says `400 invalid_grant` / `invalid_client`; 5xx and network errors retry.
- Codes: `WRONG_PASSWORD`, `CONFIRM_WITH_PASSWORD`, `CONFIRM_WITH_PROVIDER`, `PROVIDER_NOT_LINKED`, `REAUTH_FAILED`, `TOO_MANY_ATTEMPTS`, `SIGN_IN_METHOD_UNAVAILABLE`, `AUTH_UNAVAILABLE`.
- Steps from backend.md §16 in order: revoke Apple → (circle handover is added in 4.5) → delete push tokens and all sessions → delete the user (cascades) → account-deleted email.

**Done when**

- E2e: every table holding that user's rows is empty afterwards; `AuditLog` / `CampaignRecipient` rows remain with `userId = null`; sessions no longer work; Apple revoke called (fake).

---

## Phase 3 — Sync user data

backend.md §3 (sync), §4 (streaks), §5 (counting rules), §7 (encryption).

### 3.1 Day and streak rules — needs: nothing

**Build** (pure functions)

- `src/common/utils/dates.ts`: `localToday(timezone)`, `addDays`, `weekStart` (Monday), all on `YYYY-MM-DD` strings.
- `src/modules/sync/date-rules.ts`: accepted if not after today + 1 day and not more than 3 days back.
- `src/modules/sync/streak.ts`: covered days, streak ending today or yesterday, full day, grace days (max 2 a calendar month). Same rules as the app's `src/lib/progress.ts`.

**Done when**

- Unit tests run the shared streak cases (Q2) and pass. Time-zone edge cases: Lagos, London across DST, a user who flies.

### 3.2 Theme classifier — needs: nothing

**Build**

- `src/types/themes.ts`: the theme list and labels from backend.md §12.2.
- `src/modules/word-of-the-day/theme-classifier.ts`: text → themes by keyword list (with simple word stems). Runs in memory; never logs text.

**Done when**

- Unit: 30+ realistic prayer points map to the expected themes; no-match returns `[]`.

### 3.3 Synced tables — needs: 1.1

The `rev` sequence and triggers exist (migration `sync_rev`). This block adds what's left:

- `jobs/cleanup.job.ts` (daily): hard-delete tombstones older than 90 days; delete expired `EmailToken` rows.
- A test that compares every Prisma model with a `rev` column to the triggers in the database, so a new synced table without a trigger fails CI.

**Done when**

- E2e: insert and update bump `rev`; the cleanup job removes only old tombstones.

### 3.4a Push and pull: framework and plain types — needs: 2.3, 3.1, 3.3 — done

**Build** (`src/modules/sync/`)

- `POST /v1/sync/push` `{ changes[] }` (max 500) and `GET /v1/sync/pull?since=<rev>` (1,000 per page, `hasMore`).
- One Zod schema per change type (a discriminated union on `type`) and one applier per type in `appliers/`.
- Every push runs inside `withUserSyncLock`. Each change is applied or rejected on its own; rejections return `{ id, reason }`.
- `updatedAt` more than 5 minutes ahead is clamped to now. (Changed after review: such a change is refused with `CLOCK_AHEAD`, see "Phase 3 fixes" below.)
- Push response: `{ applied, rejected, rev, streak }`.
- Body limit raised to 2 MB for `/sync/push` only.
- Types in this block: `dayTrack`, `graceDay` (monthly limit), `milestone`, `chapterRead`, `biblePosition`, `highlight`, `bookmark`, `sermonProgress`, `planProgress`, `inboxItem` (read/dismiss), `preferences`.
- Merging rules from backend.md §3.

**Done when**

- E2e with two "phones": both push, both pull, end in the same state; a delete on one isn't undone by the other; dates outside the window rejected with `DATE_TOO_OLD` / `DATE_IN_FUTURE`; pushing the same batch twice changes nothing.

**As built**

- Shapes follow the app's stores (`"prayer"`, `"tint-green"`, highlight / bookmark `at`, plan `done`, preferences `wearing` and `notifications`); see backend.md §3 and the appliers.
- One transaction per push with a savepoint per change; pull reads one REPEATABLE READ snapshot without the lock (backend.md §3).
- Per-user limits: 60 pushes and 120 pulls a minute. Body limit 2 MB on `/sync/push` only.
- Grace days are counted as the app counts them (month of the day after the covered day); a done day needs every track in the plan (backend.md §4). Shared cases gained `graceDayChecks`.
- New rejection codes in `messages.config.ts`: `UNKNOWN_CHANGE_TYPE`, `ID_TAKEN`, `UNKNOWN_SERMON`, `UNKNOWN_PLAN`, `UNKNOWN_INBOX_ITEM` (plus the existing `VALIDATION_FAILED`, `DATE_TOO_OLD`, `DATE_IN_FUTURE`, `GRACE_DAY_LIMIT`).
- Sign-up's default `Preferences.updatedAt` is now 1970, so the phone's settings win the first merge.
- For 3.4b: add `prayerPoint`, `prayerSession`, `sermonNote` as appliers in `src/modules/sync/appliers/` (listed in `index.ts`, which tracks them in `TABLES_FOR_LATER` until then).

### 3.4b Push and pull: private types — needs: 2.1, 3.2, 3.4a — done

**Build**

- Types: `prayerPoint` (+ verses), `prayerSession` (+ points), `sermonNote`.
- Text fields encrypted on push, decrypted on pull, with the user's data key.
- Prayer point themes worked out at save time (3.2) and stored in `themes`.
- Counting rule 1: a **finished** `prayerSession` creates or confirms that day's `DayTrack` for `PRAYER`.
- Request logs skip bodies for these routes (check, don't assume).

**Done when**

- E2e: the database holds only ciphertext; pull returns the plain text to the owner; a finished session ticks Prayer, an unfinished one doesn't.

**As built**

- Appliers `prayer-point`, `prayer-session`, `sermon-note` in `src/modules/sync/appliers/`; encryption helpers in `private-text.ts`; verse references in `src/modules/sync/verse-refs.ts`. Shapes and merge rules: backend.md §3.
- Shapes follow the app's stores, plus what sync needs: `prayerPoint` gains `updatedAt` (the app stamps it on each edit); `prayerSession` gains `id`, `startedAt?` and a required `finishedAt` (null = not finished); `sermonNote` carries `sermonId`. Prayer point verses travel as the app's display text (`{ ref: "Philippians 4:6–7", suggested }`) and are stored as book / chapter / verses.
- Encryption contexts: `prayerPoint.text`, `prayerPoint.testimony`, `prayerSession.note`, `sermonNote.stoodOut`, `sermonNote.action`, `sermonNote.verses`. The key is loaded at most once per push or pull, on its transaction (`CryptoService.forUser(userId, tx)`).
- A row that fails to decrypt is left out of the pull and logged by type, id and error class (backend.md §3).
- Counting rule 1: a finished session ticks Prayer for its day (inside the date window). A pushed `dayTrack` for `prayer` is only accepted when that tick is already there; otherwise `PRAYER_NEEDS_SESSION`.
- Migration `block_3_4b_private_sync`: `PrayerPointVerse.position` (the app's verse order) and `SermonNote.versesEnc` replacing `verses String[]` (the app's note verses are free text).
- New rejection code in `messages.config.ts`: `PRAYER_NEEDS_SESSION`.
- Logs and Sentry checked: pino-http logs method, path and id only; Sentry's `dataCollection.httpBodies` is `[]` (unit test `src/instrument.spec.ts`); the e2e captures every log line while pushing distinctive text and finds none.
- For 3.5: the app's v0 history has prayer ticks without sessions; the import has to decide whether to accept those `dayTrack`s (they are refused outside an import).

### 3.5 First sign-in upload — needs: 3.4b — done

**Build**

- Adds `User.localImportAt`.
- A push with header `X-Sync-Import: initial` skips the 3-day date window, **once per user** (sets `localImportAt`); later imports are refused with `IMPORT_ALREADY_DONE`.
- Large imports arrive as several pushes of 500; the window stays open for 1 hour after the first import push.

**Done when**

- E2e: a year of done days imports; the streak comes out right; a second import later is refused.

**As built**

- `POST /v1/sync/push` with `X-Sync-Import: initial`. No header = a normal push; any other value = `400 VALIDATION_FAILED` (a typo can't silently switch modes). Nest runs no pipes on `@Headers`, so the controller runs the Zod schema (`syncImportHeaderSchema`) itself.
- Import date rules (`checkImportedLocalDate`, via `checkDayFor(ctx, date)`) for `dayTrack`, `graceDay` and a session's Prayer tick: any day from **2020-01-01** (`EARLIEST_IMPORTED_DATE`, `DATE_TOO_OLD` before it: a reset phone clock, not real history; the app dates from late 2026) to today + 1 (`DATE_IN_FUTURE` after). The floor also applies to saving a `prayerSession` on a normal push, which already used `checkImportedLocalDate`.
- Once per user: the first import push sets `User.localImportAt` to the sync clock's now, in the push's transaction under `withUserSyncLock` (two phones can't both be first). Import pushes are taken until `localImportAt + 1 hour` (`IMPORT_WINDOW_MS`, inclusive), so an upload of several pushes of 500, retries and a second phone all go through; the stamp never moves. After that the whole push is refused before anything is applied: **`409 IMPORT_ALREADY_DONE`** (409, not 400: the request is well-formed, it conflicts with the account's state; the app sends the same changes again without the header).
- During an import a pushed Prayer `dayTrack` is taken without a session (the app's older history has ticks with no sessions); on a normal push `PRAYER_NEEDS_SESSION` still applies. Finished sessions in the upload tick Prayer for their day, however old.
- Grace days during an import keep the monthly limit (`canAddGraceDay`) and are applied in date order: grace-day changes swap among their own slots in the batch, sorted by `localDate` (`applyOrder` in `sync.service.ts`); everything else keeps its order and rejections keep the original `index`. Across pushes the app should send its history oldest first.
- Idempotent: re-sending a batch inside the hour writes nothing (same `rev`, same rejections).
- Migration `20261213163611_block_3_5_first_sign_in_upload` (`User.localImportAt`). New code in `messages.config.ts`: `IMPORT_ALREADY_DONE`.
- E2e `test/sync-import.e2e-spec.ts`: a year (plan bible + prayer + sermons, monthly grace days, a break, prayer ticks without sessions, recent sessions, points, highlights) in 3 pushes, streak checked against `streak.ts` on both the phone's data and the stored rows.

### Phase 3 fixes (after review and the adversarial tests) — done

Found by the review and `test/phase3-adversarial.e2e-spec.ts` / `theme-classifier.adversarial.spec.ts`; every former `itBug` there is a plain test now. backend.md §3 ("Tombstones and resync", "For the app") has the rules and the app's side.

**As built**

- **Tombstones purge by server time (3.3).** `tombstonedAt` on `Highlight`, `Bookmark`, `PrayerPoint`, `SermonNote`: set by the appliers to the push's time when a delete is stored, cleared when the row comes back; a trigger (`set_tombstoned_at`) fills it for any other writer; existing tombstones were stamped with the migration's time. Cleanup deletes by `tombstonedAt < now − 90 days` (partial indexes on it). Only the synced tables: `Circle`, `Testimony` and `CircleRequest` have `deletedAt` too, but as soft deletes nothing syncs or purges.
- **Resync signal.** Cleanup records each user's highest purged `rev` in the new `SyncPurge` table (`purgedRev`, `purgedAt`), in the same statement as the delete. A pull with `0 < since < purgedRev` answers `{ changes: [], rev: "0", hasMore: true, resync: true }` (the flag only, no first page). Later pages of a pull from 0 send `full=1` (new optional query param, exactly `1`) and are never answered with `resync`. The last page's `rev` is at least `purgedRev`.
- **Import window (3.5).** An import push more than 30 days after `User.createdAt` with no import yet is `409 IMPORT_WINDOW_CLOSED` (new code); once per user and the 1-hour window are kept. An import push with no changes no longer stamps `localImportAt`.
- **Per-user ids (3.4b).** `PrayerPoint` and `PrayerSession` primary keys are `(userId, id)`; `PrayerPointVerse` and `PrayerSessionPoint` gained `userId` with composite foreign keys; `GapCover` points at `(byUserId, sessionId)` and that pair is unique. Prayer points and sessions never answer `ID_TAKEN` now (kept for `dayTrack` / `graceDay` ids). `TOMBSTONE_TABLES.PrayerPoint` is `['userId', 'id']`.
- **A bad verse is dropped, the point kept (3.4b).** Unreadable or out-of-range references are dropped, logged by count only. `parseVerseRef` reads any number of digits like the app's `parseRef` ("Genesis 1:0001" = Genesis 1:1); references over 60 characters aren't read.
- **Far-future times are refused (3.4a).** Any time in a change more than 5 minutes after the server's now: the change is refused with `CLOCK_AHEAD` (new code) instead of being clamped, so a retry never rewrites the row or moves `rev`, and can't beat a later edit from another phone.
- **Cleanup racing a push.** A change whose row was purged between the applier's read and write (Prisma `P2025`) is rolled back to its savepoint and applied once more (it now creates the row); the rest of the push is untouched.
- **Token before the 2 MB parser.** `/sync/push` verifies the access token (signature and expiry) before parsing; without a valid one the body is read and dropped (never parsed or buffered, cut past 2 MB) and the answer is 401 `UNAUTHORIZED` / `SESSION_EXPIRED`. 413 and 400 for signed-in users are unchanged; the session is still checked by `SessionGuard`.
- **Corrupt data key during a push.** Each change that needs the key is refused with `KEY_UNAVAILABLE` (new code); public changes in the batch apply.
- **Classifier (3.2).** "Not this theme" phrase lists per theme (`NOT_THIS_THEME`) plus `let's` → `let us`; backend.md §12.3 lists the rules. All 26 adversarial cases pass, as do the realistic ones.
- Migration `20261214120000_phase_3_fixes` (hand-edited: link-table `userId` filled from the parent before `NOT NULL`, tombstone backfill, trigger, partial indexes). New codes in `messages.config.ts`: `CLOCK_AHEAD`, `KEY_UNAVAILABLE`, `IMPORT_WINDOW_CLOSED`.

---

## Phase 4 — Circles and push

backend.md §5 (counting rules), §8 (circles), §9 (push).

### 4.0a Leaving a plan syncs — needs: 3.4a

User decision: leaving a reading plan must sync like any other delete.

- Add `deletedAt` + `tombstonedAt` to `PlanProgress` (migration), a `planProgress` `delete` op (`{ planId, updatedAt }`) with the same tombstone rules as highlights (latest wins, delete wins a tie, a newer `start` revives it), and include it in the cleanup job and the resync purge.
- E2e: leave on phone A → gone on phone B after a pull; an older `toggleDay` from B doesn't bring it back; starting it again later does.
- Update the handoff: `leave` in `src/stores/plans.ts` sends the delete.

**As built** (done)

- `{ type: "planProgress", op: "delete", data: { planId, updatedAt } }` in `appliers/plan-progress.applier.ts` (a discriminated union on `op`, like highlights). Latest `updatedAt` wins (`incomingWins`); a delete wins a tie; a newer upsert (start / restart) revives the row and clears `deletedAt` / `tombstonedAt`; an equal re-push writes nothing. A tombstone wipes the progress (`done: []`, `active: false`); a delete for a plan the user never synced creates a tombstone (`startedAt` = the delete's time). The plan must still exist (`UNKNOWN_PLAN`). Pull returns `{ op: "delete", data: { planId, updatedAt } }` (`updatedAt` = `deletedAt`).
- `PlanProgress.deletedAt` / `tombstonedAt`, the `set_tombstoned_at` trigger and the partial index on `tombstonedAt`; `TOMBSTONE_TABLES.PlanProgress = ['userId', 'planId']`, so the cleanup purges it and records `SyncPurge` (the resync logic needs nothing else).
- `test/synced-tables.e2e-spec.ts` now also checks that every tombstone table has the `set_tombstoned_at` trigger and the partial index, and purges a plan tombstone. E2e in `test/plans-challenges.e2e-spec.ts`; unit cases in `appliers.spec.ts`.
- Migration `20261214180000_block_4_0a_4_1_4_1a_plans_and_challenges` (shared with 4.1 / 4.1a). No new codes.

### 4.0 Idempotency keys — needs: 1.1

**Build**

- `IdempotencyInterceptor` + `@Idempotent()` decorator: `Idempotency-Key` header stored in Redis for 24 h with the first response (status + body), scoped to the user and route. A second request with the same key returns the stored response; one still in progress returns 409.

**Done when**

- E2e: the same key twice creates one thing and returns the same response.

**As built** (done)

- `src/common/idempotency/`: `@Idempotent()` (metadata + a method-scoped `IdempotencyInterceptor`, so it runs inside `ResponseInterceptor` and keeps the handler's own value; replays are wrapped in `{ data }` as usual). Applied to no product route yet; proved on a test-only controller in `test/idempotency.e2e-spec.ts`.
- **Header:** `Idempotency-Key`, 8–128 of `A–Z a–z 0–9 _ -` (a UUID fits). **Required by default** (missing or malformed → `400 IDEMPOTENCY_KEY_INVALID`); `@Idempotent({ required: false })` lets a request without it run unprotected. Required because the app is the only client: a forgotten header is a bug to catch in development, not a silent double-create. `POST /circles` (4.4) should use the default.
- **Scope:** Redis key `idempotency:{userId}:{hash(method + real path)}:{key}`: per user, and per path (so `/circles/A/nudges` and `/circles/B/nudges` differ). Signed-in routes only (the interceptor throws on a route without `req.auth`).
- **Claim:** one Lua script (`GET`, else `SET` a pending record with a 60 s lock), so parallel requests can't both run. Same key while running → `409 REQUEST_IN_PROGRESS`. Same key after → the stored status and body, with `Idempotent-Replayed: true`. The lock frees itself after 60 s if the server dies mid-request.
- **Fingerprint:** SHA-256 of the body and query with object keys sorted. Same key, different request (running or finished) → `422 IDEMPOTENCY_KEY_REUSED`, never the old response.
- **Kept:** 2xx only (any status, including 204), for 24 h. **Errors are not kept, 4xx or 5xx:** the claim is released and a retry with the same key runs again. An error means nothing was created (actions run in one transaction), and keeping a 4xx would pin a passing state (`CIRCLE_FULL` until someone leaves, a lockout) for a day. Store and release only touch our own pending record (compare-and-set), and a failed store never fails the response.
- **Redis down:** `503 AUTH_UNAVAILABLE` before the handler runs (fail closed, like `SessionGuard`; running unprotected could create twice). Reuses the code the app already treats as "retry, don't sign out".
- New codes: `IDEMPOTENCY_KEY_INVALID` (400), `REQUEST_IN_PROGRESS` (409), `IDEMPOTENCY_KEY_REUSED` (422).

### 4.1 Challenges — needs: 1.1

- Seed the 7 challenges (Q6). `GET /v1/challenges`.

**As built** (done)

- `prisma/data/challenges.json` is the `challenges` array of the app's `src/data/circles.json`, as is. `Challenge` gained the app's `icon` and `color`, plus `track` (what a done day is counted from), `sortOrder` (position in the file) and `updatedAt`. Field names match the app (`kind` is stored as the `ChallengeKind` enum and sent as `"prayer"` / `"reading"`).
- **Counting:** the app counts a `reading` challenge from the Bible track and every other one from Prayer (`trackForChallenge` in `lamb-app/src/lib/circles.ts`). So `fasting-7` ("Fast and pray 30 min daily") and `thanks-40` ("Write 1 thank-you daily") are counted by prayer alone: the app records no fasting and no thank-you notes. The seed sets `track` from `kind` (`trackForKind`); 4.6 reads `Challenge.track`.
- `GET /v1/challenges` (`src/modules/challenges/`): public, not rate limited, `{ data: ChallengeTemplate[] }` in the file's order, `minutes` left out when empty. `ETag` = hash of the body (`contentEtag` in `common/utils/etag.ts`), `Cache-Control: public, max-age=300`, 304 on `If-None-Match`. The app has no "This week" yet, so `featuredFrom` / `featuredTo` stay unused and aren't sent.
- The seed upserts (`challenges.seed.ts`): every field from the file, the file is validated with a strict Zod schema, a row that already matches isn't written (no `updatedAt` / ETag change), nothing is deleted (circles point at challenges).

### 4.1a Reading plans from the server — needs: 3.4a

User decision: the backend owns the reading plans. The app loads them from the API instead of its bundled `src/data/reading-plans.json`; staff edit them later in the admin panel (5.3). For now only the default plans exist, seeded from here.

- Extend `ReadingPlan` (migration) to hold the app's full plan shape: `title`, `icon`, `color`, `tone`, `summary`, `description`, `minutes`, `tag`, `challenge`, `days[]`, plus `sortOrder`, `hidden`, `updatedAt`. Match the field names in `lamb-app/src/data/reading-plans.json` exactly.
- Seed the defaults from `prisma/data/reading-plans.json` (refresh it from the app's file). The seed **upserts** (today it uses `update: {}`, so edits never apply).
- `GET /v1/plans`: public, the app's shape, hidden plans left out, sorted, ETag + `Cache-Control` like `/sermons`. A plan that has progress can be hidden but never deleted.
- `planProgress` keeps checking the plan exists (`UNKNOWN_PLAN`); a hidden plan still accepts progress from people already on it.
- Handoff: the app fetches `/plans` (cache it; the bundled file stays only as the offline fallback for first launch). Remove open question 12.

**Done when**

- E2e: `/plans` returns the seeded plans in the app's shape (compare field-for-field with the app's JSON); a 304 on a matching ETag; a hidden plan is left out but progress on it still syncs; the seed run twice changes nothing and applies an edited title.

**As built** (done)

- `ReadingPlan` holds the app's `ReadingPlan` (`lamb-app/src/lib/plans.ts`) field for field: `title`, `icon`, `color`, `darkText?`, `tone`, `summary`, `description`, `minutes`, `readers?`, `meta?`, `tag?`, `challenge?` (a challenge id as plain text, no foreign key), `days` (jsonb), plus `sortOrder`, `hidden`, `updatedAt`. `prisma/data/reading-plans.json` is the app's file again (it had only id / title / days).
- `GET /v1/plans` (`src/modules/plans/`): public, not rate limited, `{ data: ReadingPlan[] }` (the app's file is an array) ordered by `sortOrder`, hidden plans left out, optional fields left out when empty, each day's keys in the app's order. `ETag` = hash of the body, so editing or hiding a plan changes it; `Cache-Control: public, max-age=300`; 304 on `If-None-Match`.
- The seed upserts (`plans.seed.ts`, shared by `prisma/seed.ts` and the e2e tests): every field from the file (a field removed from the file is cleared), `sortOrder` = position in the file, strict Zod validation, no write when nothing changed. It never deletes a plan and never touches `hidden` (staff's). `app status` keeps `update: {}`.
- `planProgress` still checks the plan exists (`UNKNOWN_PLAN`); a hidden plan takes progress like any other (a phone may have started it, offline, before it was hidden).
- `etagMatches` moved to `src/common/utils/etag.ts` (re-exported from the sermons controller).
- Same migration as 4.0a (existing rows get placeholder text, then `npx prisma db seed` fills them). No new codes.

### 4.2 Push tokens — needs: 2.3

- `POST /me/push-token` `{ token, platform }` (replaces this device's old token), `DELETE /me/push-token`.
- Global switches stay in `Preferences` (synced). Per-circle switches: `PATCH /circles/:id/me/notifications`.

**As built** (done; the per-circle route was built in 4.4)

- `src/modules/notifications/` (`PushTokensModule`: `push-token.controller.ts`, `push-token.service.ts`, `dto/push-token.dto.ts`). Exported for sign-out and for the 4.3 worker.
- `POST /v1/me/push-token` `{ token, platform }` → 204. `token` is `ExponentPushToken[…]` or `ExpoPushToken[…]` (brackets: 1–200 of `A–Z a–z 0–9 _ -`); `platform` is the app's `Platform.OS`, `ios` / `android` (stored as `IOS` / `ANDROID`). Upsert by token, `lastSeenAt` = now; a token held by another user (shared or resold phone) moves to the caller.
- **A device is a session** (a phone, signed in). `PushToken` has no session column, so the link is in Redis: `push-token:session:{sid}` → the token, with the session's 30-day TTL, refreshed on each registration. A new token from the same session deletes the old one (if still the caller's). Other phones keep theirs.
- At most 10 tokens per user (`MAX_PUSH_TOKENS_PER_USER`); past that the least recently seen go.
- `DELETE /v1/me/push-token` `{ token }` → 204, or no body for this session's token. Only ever removes the caller's own token; repeating is fine.
- **Sign-out** (`POST /auth/sign-out`, in `AuthController`, after the session is revoked) removes this session's token. Best effort: a failure is logged and sign-out still answers 204. Not done on refresh-token replay or on "sign out other phones" (password change): those tokens stay until re-registered elsewhere or Expo reports `DeviceNotRegistered` (4.3). Delete account removes all tokens (cascade, 2.7).
- Per user: 30 an hour on each route.
- **Per-circle switches: not built** (no circles until 4.4). `CircleMember.notifyFinishes`, `notifyNudges`, `notifyEvening` already exist in the schema for them. Built in 4.4: `PATCH /circles/:id/me/notifications`.
- Later, if wanted: a nullable `PushToken.sessionId` column would replace the Redis link (and let "sign out other phones" remove their tokens). Not needed now.

### 4.3 Outbox, push worker and inbox — needs: 4.2

**Build** (`src/modules/notifications/`)

- `notifications.service.notify(tx, …)`: inserts `InboxItem`s and `PushOutbox` rows in the caller's transaction.
- `jobs/push.queue.ts`: worker sends `PENDING` rows where `sendAfter <= now`; checks the recipient's switches; `SENT` / `SKIPPED` / `FAILED` with 5 retries.
- `expo-push.provider.ts`: the only file that talks to Expo; chunks; reads receipts and removes `DeviceNotRegistered` tokens.
- Batching: first "prayed for your request" waits 15 minutes; later ones in the window update it.
- `GET /me/inbox` with cursor pagination.
- **Inbox read/dismiss must sync (user decision).** Every inbox item the app shows must exist on the server with a server id: the server creates milestone items when a `milestone` change is pushed (same text as the app's `claimMilestone`), and badge/circle items come from `notify`. The bundled demo items in the app go away. Pulled items use the app's `InboxItem` shape. Update the 3.4a `inboxItem` applier and the handoff.

**Done when**

- E2e: an action that fails leaves no outbox row; switches off → `SKIPPED`; three prayers in 15 minutes → one push "X and 2 others…"; dead tokens removed.
- E2e: pushing a `milestone` creates its inbox item once (re-push doesn't duplicate); reading it on phone A shows as read on phone B after a pull.

**As built** (done)

- **Kinds** (`notifications/notification-kinds.ts`, typed `NotificationParams`): `milestone` (inbox only, `BADGES` text from the app's `claimMilestone`), `nudge`, `gapCover`, `invite` (always sent), `requestNew`, `requestPrayed` (batched), `answered`, `newSermon` (`reminders` channel, `notifyDailyReminder`), `circleEvening` (push only). Each kind has its text, link, icon / avatar (letter + one of the app's `AVATAR_STYLES` colours, stable per person), channel, global switch (`Preferences.notifyCircles` / `notifyDailyReminder`, or none) and circle switch (`notifyNudges` for nudge and gap, `notifyEvening` for the evening; others none). No private text (request or testimony) is ever put in a notification: `answered` says "God answered!" / "Bisi shared an answered prayer in …", not the prayer's title. 4.7–4.9 may adjust texts.
- **`notify(tx, { kind, to, params })`** (`notifications.service.ts`; `NotificationsService` for DI): inserts `InboxItem`s (`srv-<uuid>`) and `PushOutbox` rows in the caller's transaction, after taking each recipient's sync lock (sorted; re-entrant, so appliers can call it). Switches are not checked here: the inbox shows everything; the worker checks at send time. The lock key moved to `src/prisma/user-sync-lock.ts` (`userSyncLockKey`).
- **Batching** (generic): a kind's `batch: { key(params), windowMs }`. The first row waits `windowMs`; later ones to the same person with the same key find the `PENDING` row `FOR UPDATE` and update the push and inbox item text (`actors` kept in `PushOutbox.params`; the same person twice changes nothing), keep the first `sendAfter`, `batchCount + 1`, and clear the item's `readAt` / `dismissedAt` (it has news). Once the worker has taken the row, the next one starts a new window and a new item. A partial unique index keeps one `PENDING` row per (user, batchKey). `requestPrayed` = `prayed:<requestId>`, 15 minutes.
- **Worker** (`jobs/push.queue.ts`, `jobs/push.job.ts`, `PushSenderService`): job schedulers `push-send` every 5 s and `push-receipts` every 5 min (fixed ids, `attempts: 1`, completed ticks trimmed). Polling, not enqueue-on-notify: `notify` runs inside an uncommitted transaction, so a woken job could run before the row exists or after a rollback. Each round claims up to 100 due rows in one `UPDATE … WHERE id IN (SELECT … FOR UPDATE SKIP LOCKED)` → `SENDING` (new enum value) with `claimedAt`, `attempts + 1`; a row still `SENDING` 2 minutes later is taken back. Outcome writes check the claim (`claimedAt`). Switch off / left the circle / no device → `SKIPPED` (`error` = `SWITCHED_OFF`, `CIRCLE_SWITCHED_OFF`, `NOT_A_MEMBER`, `NO_DEVICE`); any device took it → `SENT` (tickets kept); retryable failure → `PENDING` again after 30 s, 1, 2, 4 min, `FAILED` on the 5th try; a final error → `FAILED` at once. No `Preferences` row = on.
- **Expo** (`expo-push.provider.ts`, `PushProvider` abstract class, overridden in tests): `fetch`, chunks of 100, receipts in chunks of 300, 15 s timeout, optional `EXPO_ACCESS_TOKEN` (already in the env schema) as a bearer token. Network / 5xx / 429 / `MessageRateExceeded` are retryable. Logs counts, statuses and Expo codes only (`maskToken` for any token). `DeviceNotRegistered` in a ticket deletes the token at once; receipts are read 15 minutes after the send (given up after a day) and delete those tokens too.
- **Inbox**: `GET /v1/me/inbox?cursor&limit` (1–50, default 20) → `{ items, nextCursor }`, newest first (`createdAt`, then `id`), dismissed left out. Items are `InboxItemView` (`src/types/inbox.types.ts`): the app's `InboxItem` with `createdAt` (ISO) in place of `minutesAgo` (the app derives it, as `fromLocal` does). The cursor is opaque (base64url); a bad one is `400 VALIDATION_FAILED`. Sync pull of `inboxItem` sends the same shape plus `readAt` / `dismissedAt`.
- **Milestones**: the `milestone` applier, the first time a milestone is stored, calls `notify` in the push's transaction: item id `srv-milestone-<days>-<userId>` (fixed, so it exists once), `createdAt` = `seenAt`. A re-push finds the milestone and makes nothing. Milestones stored before 4.3 get no item (no backfill: no real users yet).
- **Cleanup**: `PushOutbox` rows settled (`settledAt`, set on SENT / SKIPPED / FAILED) over 30 days ago (`PUSH_OUTBOX_MAX_AGE_DAYS`): long enough for "I never got it" questions and a month of stats, short enough to keep a row-per-push table small. Inbox items stay.
- Migration `block_4_3_push_outbox`: `OutboxStatus.SENDING`; `PushOutbox.kind`, `circleId` (no FK), `params`, `batchCount`, `claimedAt`, `settledAt`, `tickets`, `receiptsCheckedAt`, `createdAt`; indexes on (status, sentAt), settledAt, and the partial unique batch index. Also `block_4_4_circle_challenge_minutes` (`Circle.challengeMinutes Int?`, for 4.4). No new error codes.
- E2e `test/notifications.e2e-spec.ts` (fake provider); unit tests `expo-push.provider.spec.ts` (chunking, receipts, errors, no secrets in logs), `notification-kinds.spec.ts`. `sync.e2e-spec.ts` and `phase3-adversarial.e2e-spec.ts` now count the milestone's inbox item.

### 4.4 Circles — needs: 2.3, 4.0, 4.1

- `POST /circles` (`@Idempotent()`, header required), `GET /circles`, `GET /circles/:id`, `PATCH /circles/:id`, `DELETE /circles/:id` (owner).
- Max 12 members; 2 for partner circles. `CircleMemberGuard`, `CircleOwnerGuard` (owner or admin where backend.md §8 says so).
- `PATCH /circles/:id/me/notifications` `{ finishes?, nudges?, evening? }` (moved from 4.2): the caller's own `CircleMember.notify*` switches, in the app's shape (`notify: { finishes, nudges, evening }` in `src/stores/circles.ts`). The app's default for `evening` is `false`; the schema's `notifyEvening` defaults to `true`: settle it here.

**As built** (done)

- `src/modules/circles/` (`CirclesModule`: controller, service, `circle.mapper.ts`, `dto/circle.dto.ts`, `guards/`); shapes in `src/types/circle.types.ts`. All signed in, under `/v1/circles`.
- `POST /circles` `{ name, type, challenge }` (the app's `NewCircle`) → `201 Circle`. `@Idempotent()` (header required). Name trimmed, 1–40 characters (the app's limit); `type` `family` / `group` / `partner`; `challenge` the object the app's `startChallenge` returns, or `null`. The creator is the owner (`badge OWNER`, `role DOER`, like the app). `maxMembers` 12, or 2 for `partner`.
- **Challenge:** only `id` (must exist, else `400 UNKNOWN_CHALLENGE`) and `minutes` are read; `label` (the challenge's title), `rule` (`{minutes}` filled in), `totalDays` and `startedOn` are the server's. A new challenge starts today on the caller's local day (`User.timezone`). PATCH with the **same** id keeps the start day (the app's "restart with new minutes"); another id starts today; `null` stops it (both columns cleared).
- ~~**Known gap: the circle's own minutes aren't stored.**~~ **Done (4.5 wiring):** `Circle.challengeMinutes` is written by `startChallenge` (prayer challenges only, 5–120 like the app's stepper; left out → the challenge's default) and read by `toCircleChallenge`, so a 45-minute circle comes back as `minutes: 45`, "Pray 45 min daily". `label` needs no column: the app always uses the challenge's title.
- `GET /circles` (mine, oldest first), `GET /circles/:id`, `PATCH /circles/:id` `{ name?, challenge? }` (owner or admin, §8) → `200 Circle`, `DELETE /circles/:id` (owner only) → 204.
- `PATCH /circles/:id/me/notifications` `{ finishes?, nudges?, evening? }` → `200 { finishes, nudges, evening }`, any member, only the caller's row. `notifyEvening` now defaults to `false` (migration `20261215094340_circle_evening_default_off`), as the app does.
- **Guards** (`src/modules/circles/guards/`): `CircleMemberGuard`: a member row with no `leftAt` in a circle with no `deletedAt`; a non-member, a malformed id and a missing circle all get the same `404 CIRCLE_NOT_FOUND`. Sets `req.circleMembership` (`@CurrentMembership()`). `CircleOwnerGuard` (extends it): owner only → `403 CIRCLE_OWNER_ONLY`; with `@CircleAdminsAllowed()`, owner or admin → `403 CIRCLE_ADMIN_ONLY`. Exported for 4.5–4.9.
- **Response** (`toCircle`): the app's `Circle`. Members (still in the circle, oldest first): `id` = their user id (the app maps its own to `"me"`), `name`, `color` (by join order through the app's seven `AvatarColor`s), `role`, `badge` (left out when none); never an email. Not filled yet: `inviteCode` / `inviteExpiresOn` `null` (4.5), members' `doneToday: false` / `detail: ""` (4.6), `testimonies` / `requests` `[]` (4.8), `partner` `null` for family / group and a placeholder `{ partnerId: <the other member or "">, streak: 0, focus: "", todayTracks: [] }` for partner circles (4.6 / 4.7). `notify` is the caller's own switches only.
- **Delete** is a hard delete in one transaction (members, invites, nudges, covers, testimonies and requests cascade): the owner asked, and testimonies and requests are members' private words. Ownership is re-checked inside the transaction. `deletedAt` stays for staff closing a circle (5.4); such a circle is 404 to everyone. **Done (4.5 wiring):** under the circle's lock, every other member gets a `circleDeleted` notification (`notify(tx, …)`) before the rows go.
- **Limits:** create 10 an hour per user (`CIRCLE_RATE_LIMITS`); at most 20 circles per person, owned or joined (`MAX_CIRCLES_PER_USER` → `409 CIRCLE_LIMIT_REACHED`). Neither backend.md nor the app sets a number; circles are small and personal, and the cap stops a script filling the table. Checked under a per-user advisory lock (`lockUserCircles`), so parallel creates can't pass it together. **4.5:** joining must take the same lock and check the same cap.
- **Delete account:** a member's row cascades. ~~An owner's circle stays with no owner until 4.5.~~ Done in 4.5: the circle is handed over.
- New codes: `CIRCLE_NOT_FOUND` (404), `CIRCLE_OWNER_ONLY` (403), `CIRCLE_ADMIN_ONLY` (403), `UNKNOWN_CHALLENGE` (400), `CIRCLE_LIMIT_REACHED` (409).
- E2e `test/circles.e2e-spec.ts`; unit `circle.mapper.spec.ts`.

### 4.5 Invites and members — needs: 4.4

- `POST /circles/:id/invite` (new code, old one revoked), `GET /invites/:code`, `POST /invites/:code/accept` `{ role }`.
- Codes per backend.md §8; case-insensitive; 7-day expiry. Joining checks the limit in a serializable transaction.
- Rate limits: 10/hour per user and 30/hour per IP on look-up and accept.
- Members: change role / badge, remove, leave; ownership passes to the oldest admin, then oldest member; empty circle deleted.
- Account deletion (2.7) now hands circles over.

**Done when**

- E2e: two people racing for the last seat → exactly one gets in; unknown / expired / revoked → `INVITE_INVALID`; full → `CIRCLE_FULL`.

**As built** (done)

- **Codes** (`circles/invite-code.ts`): `LAMBA-` + 4 of the app's `CODE_LETTERS` (`A–Z 2–9` without `0 O 1 I L`, 31^4 ≈ 923,000), from `crypto.randomInt`. Stored upper case; input normalised like the app's `normalizeCode` (any case, with or without `LAMBA` / the dash; anything that can't be a code is `INVITE_INVALID`). `CircleInvite.expiresOn` (a DATE) became `expiresAt` (a timestamp): a code works for exactly 7 days from when it was made. A partial unique index keeps one live (unrevoked) code per circle. Collisions: the insert is `ON CONFLICT (code) DO UPDATE … WHERE expiresAt < now − 30 days`, so a code dead for 30 days may be reused, a live or recent one makes it try another (10 tries).
- **Every circle gets its first code when it's created** (the app goes straight to the invite screen). `inviteCode` / `inviteExpiresOn` are filled for **every member**: the app's top bar lets any member share it, and §8 restricts only renewing. `inviteExpiresOn` is the code's last day on the viewer's calendar (`User.timezone`). An expired code shows as `null` until an owner or admin renews it.
- `POST /v1/circles/:id/invite` (owner or admin, `CircleOwnerGuard` + `@CircleAdminsAllowed()`) → `201 Circle`: revokes the live code and issues a new one, under the circle's lock.
- `GET /v1/invites/:code` → `200 InvitePreview` (`src/types/circle.types.ts`): `{ id, code, name, type, memberCount, maxMembers, full, isMember, challenge, owner: { name, color } | null, expiresOn }`, what the app's join, accept and full screens show. No member list, emails, testimonies or requests. A full circle answers 200 with `full: true` (the app shows its "circle is full" screen); accepting it is `409 CIRCLE_FULL`. Unknown, malformed, expired, revoked, or a circle closed by staff: the same `404 INVITE_INVALID`.
- `POST /v1/invites/:code/accept { role: "doer" | "supporter" }`, `@Idempotent()` (header required) → `201 Circle`. **Already a member:** `200` with the circle, nothing changes (role kept, nobody notified): the app's `joinCircle` just opens a circle you're already in, and a retry after a lost response must not fail. Someone who left or was removed comes back as a new member (their row revived: new `joinedAt`, no badge, default switches).
- **Race and cap:** one transaction takes the joiner's `lockUserCircles` lock, **then** the circle's row lock (`SELECT … FOR UPDATE`), re-reads the code, then checks the seats (`409 CIRCLE_FULL`) and the 20-circle cap (`409 CIRCLE_LIMIT_REACHED`). Racers for the last seat queue on the row lock; the second counts the first. Create takes the same user lock, so a join and a create at the cap can't both pass. Lock order is fixed everywhere (user lock before circle locks; several circles in id order) so they can't deadlock. Locks rather than `SERIALIZABLE`: no retry loop, and the outcome is deterministic.
- **Members** (`PATCH` / `DELETE /v1/circles/:id/members/:memberId`, `memberId` = a user id or `me`; behind `CircleMemberGuard`, the caller's row re-read under the circle lock):
  - role: your own always; anyone's as owner or admin (`403 CIRCLE_ADMIN_ONLY`);
  - badge (`"admin"` / `null`): owner only (`403 CIRCLE_OWNER_ONLY`), never on the owner (`403 CIRCLE_OWNER_PROTECTED`; ownership moves only when the owner leaves). `"owner"` is a validation error;
  - remove: owner or admin; only the owner removes an admin (`CIRCLE_OWNER_ONLY`); never the owner (`CIRCLE_OWNER_PROTECTED`); not in the circle → `404 MEMBER_NOT_FOUND`. 204;
  - leave: `DELETE …/members/me` (or your own id). 204.
  - Leaving / removal sets `leftAt` and clears the badge (the row stays, so rejoining revives it). A partial unique index allows one `OWNER` per circle among current members.
- **Handover** (`departCircle` in `circle-membership.ts`): when the owner leaves, the oldest admin (`joinedAt`, then id) becomes owner, else the oldest member; the last one out deletes the circle (codes and everything else cascade).
- **Account deletion** (`handOverCirclesOf`, called first inside the 2.7 deletion transaction, before the user row goes): the same `departCircle` for every circle the user is in. `auth.service.ts` untouched.
- **Notifications** (new kinds in `notification-kinds.ts`): `circleDeleted` (other members, "<circle> was closed" / "<owner> closed this circle. Your own streak and history are safe.", `/circles`, Circle activity; no `circleId` on the push since the circle is gone), `memberJoined` (the owner only, "Bisi joined <circle>", Circle activity), `memberRemoved` (the removed person, inbox only, no push), `circleOwner` (the new owner, "You now look after <circle>", Circle activity). Role / badge changes and ordinary leaves notify nobody. The `invite` kind stays unused: codes are shared outside the app, so the server never knows the invitee.
- **Partner circles:** nothing else to set up on join; `partner.partnerId` is the other member as soon as there are two (both sides). `thankPartner` and `stoodInGap` belong to 4.7.
- **Rate limits:** look-up and accept, each: 10 an hour per user (`@Throttle`, the global limiter counts signed-in requests per user) and 30 an hour per IP (`InviteIpThrottleGuard`, a Redis fixed window per route and IP, `Retry-After`, fails open like the global limiter).
- Migration `block_4_5_invites_and_members` (`expiresAt`, the two partial unique indexes). New codes: `INVITE_INVALID` (404), `CIRCLE_FULL` (409), `MEMBER_NOT_FOUND` (404), `CIRCLE_OWNER_PROTECTED` (403).
- E2e `test/circle-members.e2e-spec.ts` (codes, look-up, accept, race, cap, idempotency, roles / badges, remove, leave, handover order, delete notifications with push switches, rate limits, no emails); `circles.e2e-spec.ts` (first code on create, minutes round-trip, handover on account deletion); `delete-account.e2e-spec.ts` (every-table test: a sole member's circle is deleted; a new case for an owner with others). Unit: `circle.mapper.spec.ts`, `notification-kinds.spec.ts`.
- ~~Not done: dead invite rows are not purged.~~ Done in the Phase 4 review: the daily cleanup deletes codes 30 days after `expiresAt` (revoked ones included).

### 4.6 Boards — needs: 3.4b, 4.5

- `board.service.ts`: one query for all members; done today from `DayTrack` for the challenge's track on each member's own local day; covered if a `GapCover` exists; shared circle streak.
- `counting-rules.ts` per backend.md §5. Cached 60 s per circle; cleared when a member's `DayTrack` or a `GapCover` changes (hook in the sync appliers).
- Returns nothing else about members.

**Done when**

- E2e: members in different time zones; supporters not counted; cache cleared after a push.

**As built** (done)

- `src/modules/circles/board/` (`BoardModule`, imported by circles and sync, re-exported by `CirclesModule`): `board.service.ts`, `counting-rules.ts` (pure, unit tested), `board.clock.ts` (`BOARD_CLOCK`, pinned in tests).
- **Where it shows:** inside `GET /circles` and `GET /circles/:id` (and every route that returns a `Circle`); the app keeps whole circles in its store and has no board call, so no `/board` route. Filled: `members[].doneToday` (done **or covered**) and `detail`; for partner circles `partner.streak` (the shared streak) and `partner.todayTracks` (the partner's tracks today, `["Bible", "Prayer · 25 min"]`). `focus` stays `""` (only the app's sample data has one; the app hides it when empty). The app's `Circle` has no streak for family / group circles, so it isn't sent for them.
- **`detail`:** "Prayed N min" (today's finished sessions), "Prayed today" (a tick with no session), "Read today" (reading challenges), "Covered by <name>", "Cheering" (supporters), `""` when not yet. Never anything the member wrote.
- **Counting:** the circle's `Challenge.track` (no challenge → Prayer, the app's `trackForChallenge(null)`); each member's own `DayTrack` on their own local day (`User.timezone`); doers only; a `GapCover` for the member's local today counts for the circle.
- **Circle streak** (`circleStreak`): kept days in a row, ending on the circle's today or yesterday. A day is kept when every doer who had joined by then (their `joinedAt` on their own calendar) was done or covered on that day of their own calendar. **Circle today = the earliest doer's today**: the day isn't lost until the member furthest behind has finished it. From the challenge's `startedOn`, at most 366 days.
- **One query** (`computeBoards`): `CircleMember` ⨝ `Circle` ⨝ `User` ⨝ `Challenge` with `LATERAL` subqueries for the track's days (since the start), the last few days' ticks and prayer minutes, and the gap covers (with the coverer's name), for any number of circles. `GET /circles` with 20 circles is one query on a cold cache. E2e counts it with a spy on `$queryRaw`.
- **Cache:** `board:{circleId}`, JSON, 60 s; read with `MGET`, written with one `MULTI`. Cleared by `BoardService.userChanged(userId)` (one `CircleMember` lookup + one `DEL`), which `SyncService.push` calls **after the commit** when an applier signalled `ctx.boardChanged()` (a `DayTrack` made in `day-track.applier.ts` or `tickPrayer`, a session finished in `prayer-session.applier.ts`; optional on `ApplyContext`). Gap covers: 4.7 calls `boardService.circleChanged(circleId)` after its commit. A cached board is ignored if it no longer fits the circle row (members, roles, challenge, start) or any member's day has turned. Every Redis error is logged and the board is computed. Known window: a board read that started before a push committed can cache the old state for up to 60 s.
- **For 4.7 / 4.9:** `computeBoards(circleIds, now?)` / `computeBoard(circleId)` (never cached) → `Board { circleId, track, challengeId, startedOn, streak, countedCount, doneCount, members: BoardMember[] }`; each `BoardMember` has `userId, name, role, counted, timeZone, today, done, covered, doneToday, coveredBy, doneYesterday, coveredYesterday, prayedMinutes, detail, todayTracks`. `BoardService.notDoneToday(board)` (4.9: "3 of 5 done") and `BoardService.missedYesterday(board)` (4.7). `GapCover.forLocalDate` must be the **covered member's** local day.
- No schema change, no new codes.
- E2e `test/boards.e2e-spec.ts` (Lagos / London / LA around midnight, reading track, supporters, gap cover + cache, streak with a break and a cover, partner fields both sides, cache cleared by a real sync push, no private text, one query then cached, Redis down). Unit `counting-rules.spec.ts`.

### 4.7 Nudges and stand in the gap — needs: 4.3, 4.6

- `POST /circles/:id/nudges` `{ memberId }`: 1 per sender, person, circle, day.
- `POST /circles/:id/gaps` `{ memberId, sessionId }`: finished session by the caller from today; one session covers once; one cover per member per day; weekly limit in a serializable transaction. Codes `SESSION_NOT_FINISHED`, `GAP_LIMIT_REACHED`.
- Both notify through 4.3.

**As built** (done)

- `src/modules/circles/help/` (`CircleHelpController`, `CircleHelpService`, `help.dto.ts`), in `CirclesModule`. Both routes behind `CircleMemberGuard` (outsiders, members who left, malformed and unknown circles: `404 CIRCLE_NOT_FOUND`), `@Idempotent()` (header required), Zod bodies. Both return **`201` the updated `Circle`** (the same one-circle response as `GET /circles/:id`): the app's `nudge` / `standInGap` return nothing, and the circle carries everything they change.
- **Who can be helped** (both routes; the app's `needsHelp`, read from a fresh board, `computeBoard`, never the cache): not yourself (`memberId` = your id or `"me"` → `400 NOT_FOR_YOURSELF`), a current member (`404 MEMBER_NOT_FOUND`), a doer (`409 MEMBER_NOT_DOER`), not done on their own today (`409 MEMBER_ALREADY_DONE`), not covered today (`409 MEMBER_ALREADY_COVERED`). Inside the transaction the circle row is locked and both memberships are re-read (the 4.8 pattern).
- `POST /v1/circles/:id/nudges { memberId }`: one per sender, person, circle and **sender's** local day (the app's `useNudgedToday` uses the sender's day; the `Nudge` unique key; `createMany … skipDuplicates`, a second one → `409 NUDGE_ALREADY_SENT`). Circle row `FOR SHARE` (`memberInTx`). Notifies the member (`nudge`; the push respects `notifyNudges` at send time): "Ada nudged you" / "Help circle · Day 6. Your 30 minutes are waiting." Day = the challenge day on the **nudged member's** calendar; reading challenges "Today’s reading is waiting."; no challenge "Help circle. Your prayer time is waiting." (`nudge` params: `day` now optional, new `reading`). 30 an hour per user.
- `POST /v1/circles/:id/gaps { memberId, sessionId }`: the session is the caller's (another person's id is simply not found: `404 SESSION_NOT_FOUND`, also when it hasn't been pushed yet), finished (`409 SESSION_NOT_FINISHED`), with `localDate` = the caller's today (`409 SESSION_NOT_TODAY`), never used for a cover before, in any circle (`409 SESSION_ALREADY_USED`); one cover per member per day (`MEMBER_ALREADY_COVERED`); at most `standInGapPerWeek` covers by the caller in this circle per week, Monday to Sunday on the **caller's** calendar (`GapCover.weekStart`; `409 GAP_LIMIT_REACHED`). `forLocalDate` = the **covered member's** today. Notifies the member (`gapCover`), then `boardService.circleChanged(circleId)` after the commit. 10 an hour per user.
- **Locks, not SERIALIZABLE** (same reasoning as 4.5's join: no retry loop, deterministic): the circle row `FOR UPDATE` serializes all covers in a circle (weekly count, one per member per day); the session row `FOR UPDATE` serializes one session used in two circles at once. Order: circle → session (the caller's own row) → `notify`'s sync locks; sync never takes a circle lock, so this can't deadlock. E2e races: two covers by one person at limit 1 → one `201`, one `GAP_LIMIT_REACHED`; two coverers for one member → one `MEMBER_ALREADY_COVERED`; one session in two circles → one `SESSION_ALREADY_USED`.
- **The circle response** (list and one circle, every route that returns one) now carries what the app keeps locally, so a second phone or a reinstall knows it: `nudgedToday` (user ids the viewer nudged here today, viewer's calendar) and `gaps: { coveredToday, leftThisWeek }` (the shapes of the app's `useNudgedToday` / `useGaps`). Two queries for any number of circles (`CircleHelpService.forViewer`). Partner circles: `partner.stoodInGap = { note: "", date }` when the partner covered the viewer on the viewer's today or yesterday (`date` = the covered day, so the app can remember "thanked" per cover; no note is stored).
- **Text change:** `gapCover`'s body was the app's "You missed yesterday, so Tobi prayed for you…", but the cover is for the member's **today** and the push goes at once: now "Tobi prayed for you today. Your shared streak is safe." (the app's `gap.tsx` copy has the same problem; see the handoff).
- `thankPartner` stays local (the app's "Say thank you" sends nothing).
- No schema change (the `Nudge` / `GapCover` models and keys were already right), so no migration. `BOARD_CLOCK` is now exported by `BoardModule` (the routes use the board's "now", pinned in tests).
- New codes: `NOT_FOR_YOURSELF` (400), `MEMBER_NOT_DOER`, `MEMBER_ALREADY_DONE`, `MEMBER_ALREADY_COVERED`, `NUDGE_ALREADY_SENT`, `SESSION_NOT_FINISHED`, `SESSION_NOT_TODAY`, `SESSION_ALREADY_USED`, `GAP_LIMIT_REACHED` (409), `SESSION_NOT_FOUND` (404).
- E2e `test/nudges-gaps.e2e-spec.ts` (daily nudge limit and the sender's day, refusals, gap rules: not finished / another's / never pushed / yesterday's / reused here and in another circle / already covered / done / supporter / weekly limit across a week boundary, the three races, the board cache cleared, Lagos vs Los Angeles around midnight, `stoodInGap`, a session pushed by real sync, notifications with no private text, outsiders and leavers 404, the list fields). Unit: `notification-kinds.spec.ts`.
- Not done: removing a cover (no route; a cover can only disappear with its session or a user). A nudge is not refused when the circle has no challenge (the app allows it).
- **Decided by the user (2026-12-15):** the new gapCover text stays (the app rewords `gap.tsx`); covers are for today only; no note on a cover (the app hides the note card); nudges allowed with no challenge; no undo route.

### 4.8 Testimonies and requests — needs: 4.3, 4.5

- Testimony wall: create / update (same `pointId` updates), delete, Amen (idempotent). Text encrypted with the author's key.
- Circle requests: create (max 200 characters, encrypted), answer, delete, "I prayed for this" once a day per member (never ticks Prayer).
- Cursor pagination on both lists.

**As built** (done)

- `src/modules/circles/testimonies/`, `requests/` (controller, service, Zod DTO each), `shared-text.ts` (contexts, `openByAuthor`, cursor pages), `shared-access.ts` (membership re-read in the transaction, who may remove), `circle-wall.service.ts`. Shapes in `src/types/circle.types.ts`. Every route is behind `CircleMemberGuard` (outsiders, malformed and unknown circles: `404 CIRCLE_NOT_FOUND`).
- **Testimonies** (`/v1/circles/:id/testimonies`): `GET ?cursor&limit` → `{ items, nextCursor }`; `POST { answered, text, pointId? }` (`@Idempotent()`, 30 an hour per user) → `201`, or `200` when the caller already shared one with that `pointId` (updated in place: same id, date and amens; nobody notified). `DELETE /:testimonyId` → 204; `POST /:testimonyId/amen` (`@Idempotent()`) and `DELETE /:testimonyId/amen` → `200` the testimony (once per member; again changes nothing). The app's `Testimony` plus `saidAmen`. `answered` is a title the author writes (the app's 60), so it is encrypted too: `Testimony.answered Boolean` became `answeredEnc`. `text` up to 5000 (`TEXT_LIMITS.testimony`). The unique key is now `(circleId, userId, pointId)`: point ids are made on each phone, so two people's can match. Allowed in partner circles too (the app's answered-prayer screen shares there).
- **Requests** (`/v1/circles/:id/requests`): `GET ?cursor&limit`; `POST { text, pointId? }` (1–200, trimmed; `@Idempotent()`, 30 an hour) → 201; `POST /:requestId/answer` (the asker only, `403 REQUEST_AUTHOR_ONLY`; again keeps the first `answeredAt`) → 200; `POST /:requestId/prayers` (`@Idempotent()`) → 200; `DELETE /:requestId` → 204. The app's `CircleRequest`: `prayedCount` = every `RequestPrayer` row (one per member per day), `prayedByMe` = the last day the viewer prayed (the app compares it with today, as `prayedToday` does).
- **"I prayed"**: a `RequestPrayer` row for the member's local today (`User.timezone`), `INSERT … ON CONFLICT DO NOTHING`; a second tap the same day changes nothing and notifies nobody. Never touches `DayTrack` (§5). Praying for your own request is allowed (no notification); so is praying for an answered one (the app hides the button).
- **Delete:** the author, or the circle's owner or an admin (`403 REMOVE_NOT_ALLOWED`); §8 now says so (owners and admins already remove members). Hard delete (amens and prayers cascade): the words are the author's. `deletedAt` is gone from both tables.
- **Encryption:** each text with the **author's** key, contexts `circleTestimony.answered`, `circleTestimony.text`, `circleRequest.text`. Lists load each author's key once (`openByAuthor`). A row whose ciphertext or author key fails is left out and logged as `Left <kind> <id> out of a list: <ErrorClass>`; any other error fails the request.
- **Notifications** (existing kinds, no text): a new testimony → `answered` to every other current member (not on a `pointId` update); a new request → `requestNew` to every other member; a prayer → `requestPrayed` to the asker, batched `prayed:<requestId>` for 15 minutes, not for your own request and not when the asker has left.
- **Hidden** (`hiddenAt`, set by 5.5): left out of both lists, the circle response and the testimony count; Amen, pray and answer get 404. Its author, the owner or an admin can still delete it.
- **Locks:** each write takes the circle's row lock `FOR SHARE` and re-reads the caller's membership (`memberInTx`), so posts don't queue behind each other but wait for a join / leave / removal; a removed member can't slip a post in, and a delete uses the current badge. Same order as elsewhere: the circle, then `notify`'s sync locks. A `pointId` testimony also takes an advisory lock so two creates can't race the unique key.
- **Circle response:** `GET /circles/:id` and every route that returns one circle (create, update, renew code, member changes, accept) fill `testimonies` and `requests` with the newest 20 of each (newest first) and add `testimonyCount` (the wall's "N answered prayers"), `testimoniesNextCursor` and `requestsNextCursor` (pass to the list routes for older ones). `GET /circles` keeps `[]` and has none of the extra keys; `GET /invites/:code` has none of it.
- **Author left:** their testimonies and requests stay (the app's leave screen says past activity stays); `memberId` no longer matches a member and the app shows "Someone". **Deleted account:** their testimonies, requests, Amens and prayers cascade with the user row (and their key goes, so nothing could be read anyway); checked in the e2e and the every-table test.
- **Point ids** (`pointId`) are only returned to their author.
- Migration `20261215130000_block_4_8_testimonies_and_requests`: `answeredEnc`, `hiddenAt` on both, `deletedAt` dropped on both, the unique key above, `(circleId, createdAt DESC, id DESC)` indexes for the pages, `CircleRequest (userId, pointId)`. Existing testimony rows (development only) are deleted, since SQL can't encrypt.
- New codes: `TESTIMONY_NOT_FOUND` (404), `REQUEST_NOT_FOUND` (404), `REQUEST_AUTHOR_ONLY` (403), `REMOVE_NOT_ALLOWED` (403).
- E2e `test/testimonies-requests.e2e-spec.ts` (ciphertext only in the rows, members vs outsiders, `pointId` update, Amen idempotent, once-a-day prayer across time zones with no `DayTrack`, three prayers → one batched push, delete rights, pagination, hidden rows, a tampered row left out and logged, left / deleted authors, no text in any log, inbox item or push); unit `shared-text.spec.ts`. `delete-account.e2e-spec.ts` seeds the new columns.
- Not done: no endpoint to answer every request from one prayer point at once (the app's `markPointRequestsAnswered`): the app knows its own requests (`pointId` is returned to the author) and calls `answer` for each.

### 4.9 Circle evening job — needs: 4.3, 4.6

- Hourly; members whose local time is 23:00 (end of day; was 20:00, changed by the user) and who allow it get "3 of 5 done, your turn". Not sent to members already done, nor when nobody in the circle is done, nor after the challenge's last day.

**As built** (done)

- **Job** (`src/jobs/circle-evening.queue.ts`, `circle-evening.job.ts`, in `WorkerModule`): queue `circle-evening`, job scheduler `circle-evening-hourly` (fixed id), cron `1 * * * *` UTC: minute 1 so a worker clock a moment behind never reads 22:59; every zone, half- and quarter-hour ones included (23:31 in India, 23:46 in Nepal), is in its 23:00 hour for exactly one run a day, DST included. 3 attempts a minute apart.
- **Service** (`src/modules/circles/evening/`: `CircleEveningService.run(now?)`, `evening-zones.ts`, `CircleEveningModule`; clock `EVENING_CLOCK`, pinned in tests):
  1. one query lists the **distinct stored time zones** of members who could get it (switch on, doer, still in the circle); `zonesAtHour` keeps those at 23:xx now (`EVENING_LOCAL_HOUR = 23`: "end of day", the user's decision; clear of the app's 20:00 local streak alert). An unknown zone counts as Lagos, as on the boards. None → done, no member is read;
  2. members in those zones are **paged** (500, keyset on circle then user) with the rest of the filter in SQL: `notifyEvening`, `DOER`, not left, circle not closed, `Preferences.notifyCircles` not off (no row = on), at least one push token. Members the worker would only skip never become rows;
  3. each page's boards come from **one `computeBoards(circleIds, now)`**; a member is written to when the board says counted and not `doneToday` (done **or covered**) and their own (normalised) zone is at 23:xx. Text: `circleEvening`, "`doneCount` of `countedCount` done, your turn" / "<circle> · There's still time before midnight." (was "…tonight.", reworded for 11 pm), `/circles/:id`, push only, channel `circles`;
  - **0 done → nothing:** when the board's `doneCount` is 0, nobody in that circle gets it ("0 of 5" at 11 pm is no encouragement). Counted as `nobodyDone`; nothing is claimed, so if someone finishes before the hour is out a retry or overlapping run can still send it;
  - **finished challenge → nothing:** `challengeOver(startedOn, Challenge.days, member.today)` in `evening-zones.ts`: the last day is `startedOn + days − 1` (day 1 is the start day, as the app's `challengeDay`), and it is compared with **each member's own local today**, the same calendar the board uses, so a member still on the last day gets it even when others are past it. The last day itself still sends. `Challenge.days` comes from the member query (`LEFT JOIN "Challenge"`); no schema change. No challenge → no last day → keeps sending (every challenge in the catalogue has a fixed `days`; a missing or non-positive one is treated as no fixed length);
  4. **one push per circle**: someone in three circles can get three, each with its own count and link (backend.md doesn't say to combine them).
- **Exactly once per member, circle and local day:** the outbox's batch key alone isn't enough (its partial unique index only covers `PENDING` rows; once sent, a second one could be added, and `PushOutbox` has no index to look rows up by user). So each member is first claimed in Redis, `SET NX` on `circle-evening:{circleId}:{userId}:{day}` (their local day, 48 h TTL). Only claimed members are queued, through `notify(tx, …)` in one transaction per circle (grouped by day, since +14 and −10 are both at 23:xx on different dates). If the transaction (or the claim) fails, the claims are released and the run throws, so BullMQ retries; members already queued are skipped by their claim. A worker that dies between claim and commit loses that member's push for the night: at most once, never twice. `circleEvening` also got `batch: { key: evening:<circleId>:<day>, windowMs: 0 }` and a `day` param, so a duplicate while the first row is still `PENDING` would merge into it, and each row says which day it was for.
- **No challenge:** counted on Prayer, as the board does (4.6, the app's `trackForChallenge(null)`), so the push matches what the circle screen shows. Reading challenges count Bible.
- Switches are still checked again by the push worker at send time (4.3): turned off after queuing → `SKIPPED CIRCLE_SWITCHED_OFF`.
- Logs counts only (zones, members, queued, done, already sent, failed circles); never names or ids of members.
- No schema change, no new error codes.
- E2e `test/circle-evening.e2e-spec.ts` (Lagos vs Los Angeles at their own 23:00 with each member's own today in the count, nothing at 20:00, 0 done → nothing then sent once someone finishes, last day sends / the day after doesn't, each member's own calendar for the last day, no challenge keeps sending, payload sent through the push sender with no inbox item, evening / Circle activity switches off and no device, done / covered / supporter, run twice / overlapping / after sending / next day, a member in several circles with a reading challenge and a muted circle, no-challenge circle on Prayer, left member and closed circle, a failed transaction released and retried once, paging over several pages with counts and logs free of names); unit `evening-zones.spec.ts` (hours, DST, half- and quarter-hour zones at 23:31 / 23:46, +14 / −10, each zone hit once a day, unknown zones, `challengeOver` last day / month and year / one-day / no length).
- **Decided (user):** 23:00 local, not 20:00; the app's "Evening board summary · 9 PM" label changes to 11 PM (handoff). 0 done → no push. Finished challenge → no push.

### Phase 4 review fixes — done

Found by the Phase 4 review; each has a test.

- **Account deletion could deadlock with a circle post** (4.5). `handOverCirclesOf` locked each circle and handed it over in turn; handing one over notifies the new owner (their sync lock), so it then waited for the next circle while holding that lock. A testimony, request or prayer in that next circle holds its row lock and waits for the same person's sync lock: Postgres killed one of them. Now every circle is locked first, then handed over (`circle-membership.ts`). E2e in `circle-members.e2e-spec.ts` (fails without the fix).
- **Rename / change the challenge used the guard's stale badge** (4.4). `CirclesService.update` now locks the circle and reads the caller's badge again, like the member routes; an admin demoted a moment before gets `403 CIRCLE_ADMIN_ONLY`. E2e in `circle-members.e2e-spec.ts`.
- **Idempotency kept response bodies in plain text in Redis** (4.0). Circle responses carry testimonies and requests, so the kept body is now encrypted with the caller's data key (context `idempotency.response`, `IdempotencyRecord.sealed`); a record that can't be opened answers `503 AUTH_UNAVAILABLE`; a body that can't be sealed releases the claim. Unit tests in `idempotency.spec.ts`, an e2e check in `idempotency.e2e-spec.ts`. Records kept before this (24 h) aren't read as done; none exist outside development.
- **Hidden plans for people on them** (4.1a, handoff open question 13, the user's decision): `GET /v1/plans/mine`, signed in, every plan the caller is on (progress not left), hidden ones included, same shape and order as `/plans`, `Cache-Control: private, no-cache` with an ETag. E2e in `plans-challenges.e2e-spec.ts`.
- **Dead invite codes are purged** (4.5, the user's decision): the cleanup deletes `CircleInvite` rows whose `expiresAt` is over 30 days ago (`INVITE_MAX_AGE_DAYS`, equal to the reuse window, so a purge never frees a code sooner). E2e in `synced-tables.e2e-spec.ts` (with the 4.3 push outbox purge, which had no test).
- **The per-IP invite limit counted single IPv6 addresses** (4.5): one phone or home line usually holds a whole /64, so rotating addresses beat the 30 an hour. IPv6 is now counted by its /64 (`ipBucket`; IPv4 and IPv4-mapped addresses as before). Unit `invite-ip-throttle.guard.spec.ts`.
- **Flaky tests.** `circle-members.e2e-spec.ts` handover: rows the test inserted in the same millisecond tied on `joinedAt` and were ordered by their random ids; the product order (`joinedAt`, then id) was already deterministic, so the test now sets increasing join times. `phase3-adversarial.e2e-spec.ts` "500 heavy prayer points": not a race; it compared two `rev` strings as text (`"699" > "1199"`), so it failed whenever push B finished first; now compared as numbers.
- No migration, no new codes.

### Phase 4 test agent

`test/phase4-adversarial.e2e-spec.ts` (28 tests; product code untouched). Tests named `BUG: …` failed on purpose until fixed; all three are fixed now (see "Phase 4 fixes").

- **Journey:** HTTP sign-up → circle with a 20-minute challenge → code looked up in the loose spelling → three accepts (owner told three times) → real synced sessions → board minutes → a gap cover with a synced session (and the same session refused for a second member) → a nudge (day and minutes in the text) → full pull → testimony + Amen → request + three "I prayed" (one batched row, sent after 15 min) → push sender → no private text or email in pushes, inbox, outbox or Redis → the owner deletes her account: handover to the oldest member (told), her cover, testimony, prayer, nudges, tokens, outbox, inbox and sessions gone, the board not stale.
- **Sync vs circles:** a cover racing the member's own session push (no 5xx, the board ends done); finishing the coverer's session while it is used (201 or `SESSION_NOT_FINISHED`); sync can't delete or un-finish a session used for a cover; a full resync of a member gives only their own circle notifications.
- **Time zones (+14 / −12):** nudge on the sender's day and the text on the member's, a cover from the +14 member's today for the −12 member's day, `weekStart`, `gaps`, the circle streak (circle today = the member furthest behind) before and after the −12 member's midnight; the evening job at each one's 23:00 (0 done → nothing, the last day sends, past it doesn't, each on their own calendar), switched on through `PATCH …/me/notifications`.
- **Limits:** the 20-circle cap with two creates and two accepts at once at 18 (exactly two in); the weekly gap limit in parallel across two circles (per circle); eight nudges at once (one row, one item, one push); the nudge rate limit counts refused nudges.
- **Idempotency** on all eight idempotent Phase 4 routes (create, accept, nudge, gap, testimony, Amen, request, prayer): replay identical with `Idempotent-Replayed`, nothing new; another body 422; the same key from another user runs as their own; five concurrent first uses → one circle; a leaver's replay is 404.
- **Privacy:** an outsider and a leaver get `404 CIRCLE_NOT_FOUND` on all 20 circle routes; `pointId` never reaches another member (lists, circle, Amen / prayer answers, inbox, outbox); Redis (board cache, idempotency records) and the logs hold no private text or email.
- **Push pipeline:** "I prayed" batching (three at once → one row "X and 2 others", nothing at 14 min, one push at 16, the next prayer starts a new row); Circle activity off → `SWITCHED_OFF`, the circle's nudge switch off → `CIRCLE_SWITCHED_OFF` (inbox still filled); a dead ticket removes the token; a token moved to another user (pushes follow it; the old owner's sign-out keeps it, the new owner's removes it).
- **Board cache across blocks:** a role change and a removal show at once. **Plans:** `/plans/mine` ETag / 304 through leave, an older start and a newer one via sync; `UNKNOWN_PLAN` on a delete.

**Bugs found** (each had a failing `BUG:` test; fixed in "Phase 4 fixes"):

1. **A cover can be given to a member who has just finished** (4.7, low). `needsHelp` reads "done" from the board before the transaction; the transaction re-reads memberships but not the member's `DayTrack`. A session pushed between the two → `201`, the coverer's weekly cover is spent and the member is told "… prayed for you today". Fix: inside the transaction (after the circle lock) check `DayTrack` for the member's today on the circle's track and refuse with `MEMBER_ALREADY_DONE` (same for nudges if wanted).
2. **Idempotency scope uses the raw path** (4.0, low). `POST /v1/circles/` (trailing slash) and `/v1/Circles` reach the same handler, but `idempotencyRedisKey` hashes `req.path`, so a retry spelled differently runs again (a second circle). Fix: key on the route pattern plus params (`req.route.path` + `req.params`), or normalise the path (lower case, no trailing slash).
3. **A stale `DeviceNotRegistered` receipt deletes a live token** (4.3, low). `checkReceipts` deletes by token 15+ minutes after the send, even if the token was registered again (by the same user after a reinstall, or by someone else) after the send. Fix: delete only `WHERE token = … AND lastSeenAt <= row.sentAt` (and the user id the push went to).


### Phase 4 fixes — done

The three bugs the test agent found, and the user's decisions on the open points. Every former `BUG:` test passes and lost its prefix. No migration, no schema change, no new codes.

- **A1. A cover / nudge for a member who has just finished** (4.7). `help.service.ts` `assertStillNeedsHelp`: inside the transaction, after the circle lock (and, for a cover, the session lock), it takes the **member's sync lock** and reads again whether they are done on their local today on the circle's track (the board's rule: the challenge's track, Prayer with no challenge, only from the challenge's first day) or covered in this circle → `409 MEMBER_ALREADY_DONE` / `MEMBER_ALREADY_COVERED`. Nudges do the same (under the circle's `FOR SHARE` lock).
  - **Why the sync lock, not just a re-read:** sync writes `DayTrack` under the per-user sync lock. A plain re-read in READ COMMITTED still leaves a window: the member's push can commit after the read and before the cover commits. Holding the member's sync lock, a push that already committed is seen and one that hasn't waits until the cover commits (then the board shows her own prayer, as before). The lock order stays the documented one (circle, then session, then sync locks): `notify` already took this exact lock a few statements later (advisory locks are re-entrant), so no new lock or ordering is added; it is only held slightly longer. Covers are written under the circle's `FOR UPDATE`, which both paths hold (`FOR UPDATE` / `FOR SHARE`), so the covered re-read is stable.
  - Tests: the former `BUG:` test (a session synced between the board read and the transaction → `409 MEMBER_ALREADY_DONE`, no cover row); "a gap cover racing the member's own sync push" still passes (201 or `MEMBER_ALREADY_DONE`, never 5xx).
- **A2. Idempotency scope used the raw path** (4.0). `canonicalRoutePath` in `idempotency.rules.ts`: the key is scoped to the matched route pattern with its params filled in (`req.route.path` + `req.params`; params keep their case and are URI-encoded), falling back to the request path without a trailing slash when there is no plain pattern. Express 5 matches case-insensitively and ignores a trailing slash, so `/v1/circles`, `/v1/circles/` and `/v1/Circles` now share one record. For the spelling the app sends the result **equals the old `req.path`**, so records kept before still replay (nothing broken). Tests: unit cases in `idempotency.spec.ts`; e2e: the former `BUG:` test now also covers `/v1/Circles`, plus a member route (`/nudges/`) sharing the key while another circle's id doesn't.
- **A3. A stale `DeviceNotRegistered` receipt deleted a live token** (4.3). `PushSenderService.removeTokens` now deletes only `token = … AND userId = <the push's recipient> AND lastSeenAt <= sentAt` (receipts: the row's `sentAt`; tickets: the send time). Every `POST /me/push-token` sets `lastSeenAt`, so a token registered again after the send (a reinstall) or moved to another account is kept. No schema change (`lastSeenAt` was there). Tests: the former `BUG:` test, extended: a token not seen since the send is still deleted by its receipt.
- **C. A removed member could rejoin with the old code** (4.5, the user's decision). `CircleMembersService.removeMember` renews the code in the same transaction, under the same circle lock (`revokeInvite` + `issueInvite`, as `POST /circles/:id/invite`). Leaving on your own keeps the code. The `memberRemoved` text ("You can join again if someone sends you a new code") is now true. E2e in `phase4-adversarial.e2e-spec.ts` ("removal renews the invite code"): a leave keeps the code; after a removal the old code is `INVITE_INVALID` for look-up and accept, one live code remains, the new code works for a newcomer and for the removed member, and every remaining member sees it. Handoff updated (§1 checklist, §4.9 accept / remove). `circle-members.e2e-spec.ts` "owner and admins remove members" now expects the old code to be `INVITE_INVALID` and rejoins with the renewed one.
- **Test fix.** The adversarial file seeds the reading plans itself (its plans test read `GET /plans` and failed on a fresh test database).

### Phase 4 decisions

Kept as built, on the user's decision; recorded in backend.md too.

- **B. Every member sees the invite code** (`inviteCode` on every circle response). Any member may invite, as in the app; only owners and admins renew it (and a removal renews it, fix C).
- **C. A removal renews the code** (see "Phase 4 fixes"); leaving doesn't.
- **D. Push-token takeover is an accepted risk.** `POST /me/push-token` with a token another account holds moves it to the caller, for shared and resold phones. Someone who learns another phone's token could move it to their account; that phone stops getting its owner's pushes until it registers again (every app start). Pushes carry no private text, and Expo only delivers to the device that has the token.
- **E. Names stay in other people's past inbox items** after an account is deleted ("Ada nudged you"). The text is the recipient's row, written when it happened; only the display name, nothing else.

---

## Phase 5 — Admin panel API

backend.md §19.

### 5.1 Engagement — needs: 3.4a

- Daily job (03:00 WAT) filling `UserEngagement`: last active day, segment, streak, active days in 30, tracks used.

### 5.2 Staff access — needs: 2.3

- Adds `User.totpSecretEnc`, `totpEnabledAt`.
- `POST /v1/admin/auth/sign-in` → password, then TOTP (`/admin/auth/totp`); 12-hour sessions; TOTP setup flow for first sign-in.
- `@Staff('MODERATOR', …)` guard; `AuditInterceptor` writes `AuditLog` for every admin write and every user-detail view.
- A script to make the first `SUPER_ADMIN`.

### 5.3 Content — needs: 5.2

- Sermons: list, edit topic (`topicSource = ADMIN`) / series / preacher / hidden, sync runs, run now (adds the job), today's sermon. (needs 1.3)
- Challenges: create, edit, feature. (needs 4.1)
- Reading plans: create, edit (title, text, days), reorder, hide. Never delete a plan that has progress. (needs 4.1a)
- Verse library: list, create, edit, approve, stats.
- App status settings. (needs 1.2)

### 5.4 Users and circles — needs: 5.2

- Adds `User.suspendedAt` (suspended users can't sign in).
- Users: search, detail (no private content), sign out everywhere, delete (reuses 2.7).
- Circles: search, detail, close, transfer ownership, remove members.

### 5.5 Reports and moderation — needs: 4.8, 5.2

- Adds `hiddenAt` to `Testimony` and `CircleRequest`.
- App: `POST /v1/reports`; one open report per reporter per target; 3 open reports hide the item.
- Admin: list, act (hide, remove member, close circle, suspend user), dismiss.

### 5.6 Overview and campaigns — needs: 4.3, 5.1, 5.2

- `GET /admin/overview`, cached 10 minutes.
- Staff campaigns: create, schedule, send, cancel; `jobs/campaign-sender.job.ts` applies opt-outs.

---

## Phase 6 — Personal word of the day, Bible and launch

backend.md §11, §12.

### 6.1 YouVersion — needs: 1.1

- `youversion.provider.ts`, `GET /v1/bible/translations`, `GET /v1/bible/:translation/:book/:chapter`; chapters cached in Redis 30 days. Check the licence before caching longer.
- Docs: https://developers.youversion.com/overview. Read them (auth, endpoints, rate limits, licence and caching terms) before building.
- `YOUVERSION_APP_KEY` is already set in the local `.env`.

### 6.2 Verse library content — needs: 5.3

- Import script for verses from CSV (`ref, text, thought, themes, seasons`) as `DRAFT`. The writing and pastor review are people's work, done in the admin panel.

### 6.3 Personal word of the day — needs: 3.4b, 4.3, 6.2

- `theme-profile.ts`, `scorer.ts`, `reasons.ts` per backend.md §12; seeded random pick from the top 5.
- Hourly job for users at local 02:00; computes on request if missing; shared list for opt-outs and new users.
- `GET /v1/me/word-of-the-day?date=`, `POST /v1/me/word-of-the-day/feedback`. Morning push through 4.3.

**Done when**

- Unit: profile decay, scoring terms, repeat penalty, same verse twice on the same day, reasons never contain private text.

### 6.4 Hardening — needs: everything above

- Full e2e pass; load test of sync push / pull; security review; database backups and a restore test; alerts (error rate, queue backlog, failed sync runs); production deploy and a short runbook.

---

## Later — Church portal

backend.md §20. Planned after launch, as its own phase with the same block structure.

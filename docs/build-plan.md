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
| `User.suspendedAt DateTime?`                                | 5.4   | "Suspend user" moderation action (column added in 5.2's migration)               |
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

### 5.1 Engagement — needs: 3.4a — done

- Daily job (03:00 WAT) filling `UserEngagement`: last active day, segment, streak, active days in 30, tracks used.

**As built**

- **Job** (`src/jobs/engagement.queue.ts`, `engagement.job.ts`, in `WorkerModule`): queue `engagement`, job scheduler `engagement-daily` (fixed id), cron `0 3 * * *` in `Africa/Lagos` (02:00 UTC all year), half an hour before the cleanup. Any job on the queue (`daily`, or `run-now` that an admin route can add later) recomputes everyone. 3 attempts, 5 minutes apart; a retry redoes the whole run, which is harmless.
- **Run now:** `npm run engagement:run` (`src/jobs/engagement.cli.ts`, builds then runs once and exits 0 / 1), or `EngagementService.run(now?)` from code.
- **Service** (`src/modules/engagement/`: `EngagementService`, `EngagementModule`, clock `ENGAGEMENT_CLOCK` pinned in tests; rules in `engagement-rules.ts`): batches of 1,000 users (keyset on id; `pageSize` lowered in tests). Per batch, four reads (users with `Preferences.tracks`; latest active day per user by `LATERAL … LIMIT 1` on the `DayTrack` unique index; active days since the batch's earliest local today − 62 days, one row per user and day with its tracks; grace days in the same window) and one `INSERT … SELECT FROM jsonb_to_recordset … ON CONFLICT DO UPDATE`. A user whose streak reaches the window's first day gets their whole history read in one extra query for just those users (`fullHistory` in the result), so a 400-day streak is still exact. Memory per batch is bounded by 1,000 users × ~2 months.
- **Rules** (backend.md §19 "Engagement"): an active day is a local day with any `DayTrack` (not a grace day, not a chapter read or sermon progress or any other push without a tick). Segment: `NEW` < 14 days since sign-up (whatever they did), then by days since the last active day `ACTIVE` 0–6, `SLIPPING` 7–13, `INACTIVE` 14–29, `LAPSED` 30+ or never. Streak = `streakLength` from `sync/streak.ts` with the same default plan as sync (`DEFAULT_PLAN`, now exported from `sync.service.ts`). Active days and tracks used: the 30 local days ending today. All on the user's own calendar; an unknown zone counts as Lagos.
- **Idempotent:** every run rewrites every row (`updatedAt` = last computed); two runs give the same rows.
- **Deleted users:** rows cascade. The upsert joins `User … FOR KEY SHARE`, so a user deleted between read and write is skipped (counted as `skipped`) instead of failing the batch on the foreign key.
- **For 5.6:** `segmentCounts()` → `{ counts, total, computedAt }`; users with no row yet (signed up since the last run) count as `NEW`.
- Logs one line of counts per run (users, batches, full histories, skipped, ms, per segment); never ids or emails.
- No schema change, no migration, no new error codes.
- Tests: unit `engagement-rules.spec.ts` (segment edges 6/7, 13/14, 29/30, NEW precedence on the user's calendar, travel day, month / year / leap-year edges, the sync streak incl. a part day, an empty plan and a grace day across a month edge, the 30-day window across a year edge, Lagos vs Los Angeles vs +14 at 03:00 WAT, London across DST, unknown zones, when the whole history is needed). E2e `test/engagement.e2e-spec.ts`: 14 users with different patterns and zones → the expected rows (incl. a 100-day streak read in full, no `Preferences` row, a Prayer-only plan); run twice → same rows; batches of 3 → same rows; a later day moves segments; a deleted user's row cascades and one deleted mid-run is skipped; `segmentCounts` counts row-less users as NEW; logs free of ids and emails; `WorkerModule` imports the job, the scheduler is `0 3 * * *` Lagos under its fixed id, and the processor runs for `run-now`.

### 5.2 Staff access — needs: 2.3 — done

- Adds `User.totpSecretEnc`, `totpEnabledAt`.
- `POST /v1/admin/auth/sign-in` → password, then TOTP (`/admin/auth/totp`); 12-hour sessions; TOTP setup flow for first sign-in.
- `@Staff('MODERATOR', …)` guard; `AuditInterceptor` writes `AuditLog` for every admin write and every user-detail view.
- A script to make the first `SUPER_ADMIN`.

**As built**

- **Schema** (migration `block_5_2_staff_access`): `User.totpSecretEnc Bytes?`, `User.totpEnabledAt DateTime?`, and `User.suspendedAt DateTime?` for 5.4 (column only; no behaviour yet). `AuditLog` gains indexes `(action, createdAt)` and `(targetType, targetId, createdAt)` for the audit page's filters and "who looked at this user". Staff sessions need no column: they live in Redis.
- **TOTP secret encryption: the user's data key**, context `user.totpSecret` (not the master key). Same protection at rest (the data key is itself wrapped by the master key), but the ciphertext is bound to that user (a copied value doesn't decrypt on another row), it goes away with the user's key when the account is deleted, and it follows the one rule for everything else stored per user (backend.md §7).
- **TOTP:** RFC 6238 with `node:crypto`, no new dependency (`src/modules/admin/auth/totp.ts`: HOTP, TOTP, base32, `otpauth://` URI). SHA-1, 6 digits, 30 s, ±1 step. Unit-tested against the RFC 4226 and RFC 6238 test vectors (SHA-1/256/512) and RFC 4648 base32 vectors.
- **Sign-in** (`src/modules/admin/auth/`):
  - `POST /v1/admin/auth/sign-in` `{ email, password }` → `{ step: 'totp', ticket, expiresIn: 600 }`, or on first sign-in `{ step: 'totp-setup', ticket, expiresIn, secret, otpauthUri }`. Reuses app sign-in's lockout (`SignInLockoutService.beginAttempt`, 5 per email + IP → 15 min, same counter as the app) and `AuthService.checkPassword` (new; bcrypt against a dummy hash for unknown emails, now also used by app sign-in). Not staff → `401 WRONG_CREDENTIALS`, identical body, after the same bcrypt, and the try still counts toward the lockout.
  - The ticket is a random token; Redis keeps `admin-sign-in:{sha256}` → `{ userId }` for 10 minutes. Never a session.
  - Setup: each password step without two-factor on makes a new 20-byte secret, stores it encrypted as pending (`totpEnabledAt` null) and returns it once. The first right code turns it on (`totpEnabledAt`, in one transaction with the `staff.totp-enabled` audit row).
  - `POST /v1/admin/auth/totp` `{ ticket, code }` → `{ staff: { id, name, email, role }, accessToken, expiresIn: 43200, expiresAt }`. Wrong code `401 TOTP_INVALID` (the ticket keeps working); 5 tries per staff member → `429 TOO_MANY_ATTEMPTS` for 15 min (counted before checking, like passwords; a new ticket doesn't reset it); replay: the last used step is kept in Redis (`admin-totp-step:{userId}`, compare-and-set in Lua), and a code for that step or an earlier one is `401 TOTP_REUSED`, so two parallel requests with one code can't both sign in; unknown / used / expired ticket `401 ADMIN_SIGN_IN_EXPIRED`. Spending the ticket is a `GETDEL`.
  - `POST /v1/admin/auth/sign-out` (204) ends the staff session. Rate limits: 20 a minute per IP on sign-in and totp, plus the default per-user limit.
- **Staff sessions:** the same Redis session store as the app (`session:{sid}`, listed in `user-sessions:{userId}`) with `kind: 'admin'` and a fixed `expiresAt` 12 hours after sign-in; Redis TTL 12 h; never slid (`SessionService.touch` skips them); no refresh token. Because they share the set, a password reset or change, account deletion and 5.4's sign-out-everywhere end staff sessions too. The staff JWT has audience `lamba-admin` (`AccessTokenService.sign/verify(…, kind)`; app tokens keep `lamba-app`), so an app token is `401 UNAUTHORIZED` on `/v1/admin/*` and a staff token is `401 UNAUTHORIZED` on app routes; `SessionGuard` also refuses an `admin` session record.
- **Guards** (global, in order: maintenance → session → **admin** → rate limit):
  - `isAdminRoute(req)` (`src/common/guards/admin-route.ts`) uses the matched route pattern (`req.route.path` starts with `/v1/admin`), so URL case or slashes can't dodge it. `SessionGuard` skips those routes; `AdminGuard` (`src/modules/admin/guards/admin.guard.ts`) takes them. The maintenance guard lets admin routes through, so staff can turn maintenance off.
  - `AdminGuard`: staff token + live staff session before `expiresAt` (clock `ADMIN_CLOCK`, pinned in tests) → else `401 SESSION_EXPIRED`; then **`staffRole` read from the database on every admin request** (one primary-key read; staff traffic is small, so no cache and demotion takes effect on the next request). No longer staff → the session is revoked and `403 NOT_STAFF`; user gone → `401 SESSION_EXPIRED`; role not allowed → `403 STAFF_ROLE_REQUIRED`. Redis down → `503 AUTH_UNAVAILABLE`. Sets `req.auth` and `req.staff` (`@CurrentStaff()`).
  - `@Staff('MODERATOR', …)` lists roles; `SUPER_ADMIN` is always allowed. `@AnyStaff()` = every role. **Default deny:** an admin route with no `@Staff` is super-admin only, and `@Public()` is the only way out (sign-in, totp).
- **Audit** (`src/modules/admin/audit/`): global `AuditInterceptor` writes an `AuditLog` row after every successful admin `POST/PUT/PATCH/DELETE`, and every `GET` marked `@AuditView('user')` (action `user.view`, target from `:id`). Row: `actorType STAFF`, actor, action (`@Audit('circle.close', { type: 'circle' })`, default `<METHOD> <route>`), target type and id (`:id` by default), IP, time, and `meta` = method, route pattern, status, the body's top-level field **names** (never values), the role, plus anything the handler adds with `AuditService.summarize(req, {…})`. Failed or denied requests write nothing. `@NoAudit()` for routes that write their own row.
  - **Same transaction:** an interceptor can't join the handler's transaction, so handlers that change data in a transaction call `AuditService.recordForRequest(req, {…}, tx)` inside it (the interceptor then skips the request); otherwise the interceptor writes right after the handler. A view whose row can't be written fails (500: no details without a trace); a write that already committed is returned and the missing row is logged as an error.
  - Sign-in writes `staff.sign-in` (meta: role, whether setup happened) and `staff.totp-enabled`; sign-out writes `staff.sign-out`. No code, ticket, secret, password or token is ever in a row (e2e checks).
- **Script:** `npm run admin:create -- --email <email> [--name "<name>"] [--role …] [--reset-totp]` (`src/modules/admin/staff/create-staff.cli.ts`; logic in `create-staff.ts`). Makes an existing account staff (default `SUPER_ADMIN`), or creates one when `--name` is given, reading the password from stdin (hidden at a terminal, or piped), never argv; checked with the sign-up strength rules. `--reset-totp` clears two-factor and signs the person out everywhere (lost authenticator). Writes a `SYSTEM` audit row `staff.role-set`.
- `GET /v1/admin/me` (any staff) → `{ staff, totpEnabledAt, session: { expiresAt } }`.
- New codes: `ADMIN_SIGN_IN_EXPIRED`, `TOTP_INVALID`, `TOTP_REUSED`, `NOT_STAFF`, `STAFF_ROLE_REQUIRED`. Types in `src/types/admin.types.ts`.
- **For 5.3–5.6:** put controllers in `AdminModule` (or modules importing it for `AuditService`) under `@Controller('admin/…')`; add `@Staff(…)` per route (none = super admin only); `@Audit('area.verb', { type })` on writes; `@AuditView('user')` on `GET /admin/users/:id`; call `recordForRequest(req, …, tx)` in transactional writes. 5.4: `suspendedAt` exists; refuse suspended users at app and staff sign-in, refresh and in the guards (see open question below).
- Tests: unit `totp.spec.ts` (RFC vectors, window, base32, URI), `admin-route.spec.ts`, `create-staff.spec.ts` (arguments), token kinds in `access-token.service.spec.ts`, maintenance passes admin routes. E2e `test/admin-auth.e2e-spec.ts`: setup flow (pending secret stored encrypted, URI, confirm, enabled, ticket single use, next sign-in code-only), wrong code, an unconfirmed setup's secret, replayed and earlier codes, parallel same code (one wins), expired ticket, non-staff = wrong password (same body, no ticket, counts toward lockout), password and TOTP lockouts, rate limit, app token on admin routes (incl. `/v1/ADMIN/me`) and staff token on app routes, 12-hour expiry with a pinned clock and no sliding, an app session signed as staff refused, sign-out and revoke-all, the role matrix incl. default deny, demotion and removal, a deleted user, audit rows (write, default name, in-transaction, view, sign-in / setup / sign-out; none for a plain GET, a failure or a denial; no secrets), and the script (promote, create, refuse weak / missing, reset TOTP).
- **Open questions:** (1) ~~before two-factor is on, anyone with a new staff member's password can enrol their own authenticator~~ **Done in the Phase 5 review:** a one-time setup code is required. (2) ~~5.4 should pick the code for suspended users (e.g. `403 ACCOUNT_SUSPENDED`) and whether suspension also ends staff access.~~ Done in 5.4: `403 ACCOUNT_SUSPENDED`, and yes.

### 5.3 Content — needs: 5.2 — done

- Sermons: list, edit topic (`topicSource = ADMIN`) / series / preacher / hidden, sync runs, run now (adds the job), today's sermon. (needs 1.3)
- Challenges: create, edit, feature. (needs 4.1)
- Reading plans: create, edit (title, text, days), reorder, hide. Never delete a plan that has progress. (needs 4.1a)
- Verse library: list, create, edit, approve, stats.
- App status settings. (needs 1.2)

**As built** (done)

- **Module:** `src/modules/admin/content/` (`AdminContentModule`, imported by `AppModule`; imports `AdminModule` for `AuditService` / `ADMIN_CLOCK` and `AppStatusModule`, and registers the `sermon-sync` and `engagement` queues to add jobs). One folder per area: `sermons/`, `challenges/`, `plans/`, `verses/`, `settings/`, `engagement/`; `admin-page.ts` (cursor pages), `run-now.ts` (fixed-id jobs), `prisma-errors.ts`. Types in `src/types/admin-content.types.ts`.
- **Schema** (migration `block_5_3_content`): `Sermon.preacherSource` and `Sermon.seriesSource` (`TopicSource`, default `AUTO`), `ReadingPlan.editedAt`, `Challenge.editedAt`. Applied to the dev database.
- **Endpoints** (`/v1/admin/…`):
  - Sermons (`CONTENT_EDITOR`): `GET /sermons` (newest first; `q`, `topic` incl. `none`, `hidden`, `removed`, `embeddable`; cursor pages), `GET /sermons/:id`, `PATCH /sermons/:id` (`topic`, `preacher`, `series`, `part`, `hidden`, `auto: [...]`), `GET /sermon-sync-runs`, `POST /sermon-sync-runs` (202, run now), `GET/PUT/DELETE /settings/today_sermon`.
  - Challenges (`CONTENT_EDITOR`): `GET /challenges`, `GET /challenges/:id`, `POST /challenges`, `PATCH /challenges/:id`, `POST /challenges/:id/feature { from, to }`, `DELETE /challenges/:id/feature`.
  - Reading plans (`CONTENT_EDITOR`): `GET /plans`, `GET /plans/:id`, `POST /plans`, `PATCH /plans/:id`, `PUT /plans/order { ids }`, `POST /plans/:id/hide`, `POST /plans/:id/unhide`, `DELETE /plans/:id`.
  - Verses (`CONTENT_EDITOR`): `GET /verses`, `GET /verses/stats`, `GET /verses/:id`, `POST /verses`, `PATCH /verses/:id`, `POST /verses/:id/approve`.
  - App status: `GET /settings/app_status` (any staff), `PUT /settings/app_status` (super admin).
  - `POST /engagement/run` (super admin, 202).
- **Roles:** `CONTENT_EDITOR` for all content, reads included (moderators and support get `403 STAFF_ROLE_REQUIRED`); app status changes and engagement run-now are super admin only (`@Staff()` with no roles: backend.md §19 gives app status to super admins, and run-now recomputes every user). Reading app status is open to any staff (the app reads it publicly anyway).
- **Decisions:**
  - **Seed vs. admin edits:** `editedAt` on plans and challenges, stamped by create, edit and reorder (not by hide / feature: the seed never touches `hidden` or the featured dates). The seed skips a row with `editedAt` (new `kept` count in `SeedCounts`) and still creates missing rows and updates untouched ones. Chosen over "insert missing only" so fixes to the files still reach rows nobody edited. Consequence: one reorder stamps every plan it moves, so from then on the panel owns those plans. Clearing `editedAt` hands a row back.
  - **Sermon preacher / series:** the sync used to overwrite them every run, so an edit would last a week. Added `preacherSource` / `seriesSource` like `topicSource`; series and part are one unit. `auto: [...]` in the PATCH hands fields back.
  - **Today's sermon:** the setting becomes `{ id, date }`; `date` (optional) limits the pick to one local day, so a pick doesn't silently stay for weeks; without it the old "until cleared" behaviour. The public route reads both forms (`pickedSermonId`, unit-tested). Only a visible sermon can be picked.
  - **Plan delete:** refused while any `PlanProgress` row exists, tombstones included (the foreign key needs it, and a person who left may restart); a foreign-key error from a race maps to the same `409`.
  - **Challenge kind:** can't change while circles use the challenge (it changes the counted track mid-challenge). Challenges are never deleted.
  - **Featured challenges** are stored only; `GET /challenges` is unchanged because the app has no "This week" yet (no app shape to invent).
  - **Verses:** new ones are `DRAFT`; approve needs text, thought and a theme, and the `updatedAt` the reviewer saw (`expectedUpdatedAt`, else `409 VERSE_CHANGED`; Phase 6 review); new text or thought on an approved verse sends it back to `DRAFT` (pastor review); themes / seasons don't. `reviewedBy` is the pastor's name if sent, else the staff member's name. Seasons: `advent`, `easter`, `new-year`. Stats include the "spoke to me" rate (spoke-to-me feedback ÷ picks).
  - **Run now:** fixed job ids (`sermon-sync-run-now`, `engagement-run-now`), removed when finished; a second press while one waits or runs returns `queued: false`. Engagement keeps its 3 attempts / 5-minute backoff; the sermon sync gets 1 attempt (staff can press again; its weekly job keeps the default retries).
  - **Audit:** routes use `@Audit('area.verb', { type })`; creates (no `:id` in the route), reorder, plan delete, today's sermon and app status write their row with `recordForRequest(…, tx)` in the same transaction, so the target id is the new row's. Meta holds field names, ids, counts and old / new flags, never typed text.
- **New codes:** `ADMIN_SERMON_NOT_FOUND` (404), `SERMON_NOT_VISIBLE` (409), `CHALLENGE_NOT_FOUND` (404), `CHALLENGE_EXISTS` (409), `CHALLENGE_IN_USE` (409), `PLAN_NOT_FOUND` (404), `PLAN_EXISTS` (409), `PLAN_HAS_PROGRESS` (409), `PLAN_ORDER_INVALID` (400), `VERSE_NOT_FOUND` (404), `VERSE_EXISTS` (409), `VERSE_INCOMPLETE` (400).
- **Tests:** unit `today-pick.spec.ts`, `run-now.spec.ts`, `admin-verses.dto.spec.ts` (references, themes, seasons), `sermon-sync.rules.spec.ts` (admin preacher / series kept). E2e `test/admin-content.e2e-spec.ts`: role matrix per area (content editor / super admin allowed, moderator / support refused, nothing audited on a refusal; app status and engagement super admin only), sermon list / search / cursor, a topic / preacher / series edit surviving a sync run and `auto` handing one back, hiding, today's sermon (until cleared, one day only, hidden and unknown refused, cleared), sync runs and run-now queued once, plans (create at the end, edit and the public ETag changing, a stale `If-None-Match` getting 200, reorder, hide / unhide, no delete with progress or a tombstone, delete without), the seed keeping an edited plan and challenge while applying the file elsewhere (and again after `editedAt` is cleared), challenges (create, duplicate, edit, feature window, kind locked by a circle), verses (draft, incomplete approve refused, approve, back to draft, retire, per-verse and global counts, cursor), app status (update shows on `/app-status` at once, maintenance blocks the app but not the panel), engagement run-now queued once; audit rows checked throughout. `test/plans-challenges.e2e-spec.ts` now expects `kept: 0` in the seed counts.
- **Open questions (all answered, see "Phase 5 decisions" and "Phase 5 review fixes"):** (1) ~~Should the app show featured challenges?~~ Not yet. (2) ~~Shortening a plan people are on?~~ Refused (`409 PLAN_DAYS_IN_USE`). (3) ~~Approve open to every content editor?~~ Yes. (4) ~~Content editors and the maintenance message?~~ No: super admins only.

### 5.4 Users and circles — needs: 5.2 — done

- Uses `User.suspendedAt` (column added in 5.2's migration; suspended users can't sign in).
- Users: search, detail (no private content), sign out everywhere, delete (reuses 2.7).
- Circles: search, detail, close, transfer ownership, remove members.

**As built**

- No schema change, no migration. New codes: `ACCOUNT_SUSPENDED` (403, "Your account has been suspended. Contact support if you think this is a mistake."), `USER_NOT_FOUND` (404), `STAFF_SELF_ACTION` (403), `LAST_SUPER_ADMIN` (409), `CIRCLE_CLOSED` (409). Types in `src/types/admin-users.types.ts`.
- **Suspension** (`User.suspendedAt`):
  - **Sign-in:** `AuthService.startSession` (every app way in: email, Google, Apple) stores the session, **then** reads `suspendedAt` fresh; suspended → the new session is ended and `403 ACCOUNT_SUSPENDED`. Checking after storing closes the race with a suspension: suspending writes `suspendedAt` first and then ends every listed session, so a racing sign-in is either seen by the sweep or sees the flag. Email sign-in only says "suspended" after the right password (a wrong one is still `WRONG_CREDENTIALS`). Social sign-in may still link a new identity or store an Apple token before refusing (harmless, the account can't be used).
  - **Refresh:** reads `suspendedAt` with the user → the session is ended, `403 ACCOUNT_SUSPENDED`. Suspending ends every session with `SessionService.revokeAllForSuspension`, which also remembers each ended session (`session-suspended:{sid}` → user id, 30 days, as long as a refresh token lives), so the app's next refresh on any phone says `403 ACCOUNT_SUSPENDED` rather than `401 SESSION_EXPIRED` (also for a replayed token). After an unsuspend the marker is ignored (`401 SESSION_EXPIRED`, sign in again).
  - **Session guard: no check (decided).** Suspension deletes every session at once, and the guard already needs a live session on every request, so every app request fails at once (`401 SESSION_EXPIRED` → the app refreshes → `403 ACCOUNT_SUSPENDED`). A session started by a sign-in racing the suspension is ended by that sign-in itself (above). A per-request database read would cost every app request for nothing. The only gap is Redis failing between the suspension's commit and the sweep: the route then answers `503` and suspending again sweeps (it is idempotent).
  - **Staff:** suspension ends staff access too. The sweep ends staff sessions (same set); the password step (after the right password) and the TOTP step (a ticket from before the suspension) answer `403 ACCOUNT_SUSPENDED`; `AdminGuard` reads `suspendedAt` with the role on every request and ends the session (`403 ACCOUNT_SUSPENDED`).
  - Unsuspend clears `suspendedAt`; nothing else (old sessions stay ended).
- **Admin routes** (`src/modules/admin/users/`, `src/modules/admin/circles/`, one `AdminUsersModule` imported by `AppModule`). SUPER_ADMIN always passes:

  | Route (under `/v1/admin`) | Roles | Audit (in the transaction unless noted) |
  | --- | --- | --- |
  | `GET /users?q=&suspended=&staff=&cursor=&limit=` | SUPPORT, MODERATOR | none |
  | `GET /users/:id` | SUPPORT, MODERATOR | `user.view` (interceptor, `@AuditView('user')`) |
  | `POST /users/:id/sign-out-all` | SUPPORT, MODERATOR | `user.sign-out-all` (interceptor; meta `sessionsEnded`) |
  | `POST /users/:id/suspend { reason }` | MODERATOR | `user.suspend` (meta `reason`, `alreadySuspended`, `targetStaffRole`) |
  | `POST /users/:id/unsuspend { reason? }` | MODERATOR | `user.unsuspend` |
  | `DELETE /users/:id { reason }` | MODERATOR | `user.delete` (in the deletion's transaction) |
  | `PATCH /users/:id/staff-role { role \| null }` | super admins only | `user.staff-role` (meta `from`, `to`) |
  | `GET /circles?q=&closed=&cursor=&limit=` | SUPPORT, MODERATOR | none |
  | `GET /circles/:id` | SUPPORT, MODERATOR | `circle.view` (interceptor) |
  | `POST /circles/:id/close { reason }` | MODERATOR | `circle.close` (meta `reason`, `membersNotified`) |
  | `POST /circles/:id/transfer { userId }` | MODERATOR | `circle.transfer` (meta `from`, `to`, `changed`) |
  | `DELETE /circles/:id/members/:userId` | MODERATOR | `circle.remove-member` (meta `userId`, `wasOwner`, `newOwnerId`, `circleDeleted`) |

  CONTENT_EDITOR has none of these. Lists: newest first, cursor pages (`admin/content/admin-page.ts` from 5.3: `limit` 1–100, default 50). A malformed id is the same 404 as an unknown one.
- **Staff accounts** (`staff-rules.ts`): only a super admin signs out, suspends, unsuspends or deletes a **staff** account (`403 STAFF_ROLE_REQUIRED`, backend.md §19 "no deletes of staff"); nobody suspends, deletes or changes the role of themselves (`403 STAFF_SELF_ACTION`); a change that would leave no active (unsuspended) super admin is `409 LAST_SUPER_ADMIN`. Role changes, suspensions and deletions run under one advisory lock (`staff-roles`) and read the **actor** again under it, so two super admins demoting or suspending each other at once can't both pass (the second finds it is no longer a super admin: `403`). With self-actions refused and the actor re-read, `LAST_SUPER_ADMIN` is a belt-and-braces check (an e2e calls it directly). A role change takes effect on the next request (AdminGuard reads it); someone new to staff sets up two-factor at first sign-in.
- **User detail** (`AdminUserDetail`): account (name, email, verified, campus, time zone, created, updated, first upload, suspended, staff role, whether two-factor is on), sign-in methods and linked identities (provider, address, linked), suspension (when, by whom, the reason, from the latest `user.suspend` row), the engagement row (5.1), counts (circles, owned, live app / staff sessions, push tokens, day tracks, prayer sessions, testimonies, requests, reports made), and their circles (closed ones marked). Never private text (only counts), never the password hash, TOTP secret, data key, Apple token or session tokens; the e2e scans the response for seeded prayer-point, testimony and request text.
- **Delete** reuses 2.7 exactly: `AccountDeletionService.deleteByStaff(userId, { inTx, notFound })` runs the same steps without the user's confirmation (Apple revoke, `handOverCirclesOf`, cascade, sessions, the account-deleted email); `inTx` (the staff lock, the checks, the audit row) runs first inside the deletion's transaction. Like every audit row about a deleted user, the row then loses the target id (backend.md §16 step 5); its meta keeps the reason.
- **Circle writes** (`src/modules/circles/staff-actions.ts`, plain functions on the caller's transaction, so 5.5's report actions can call the same ones; each takes the circle's row lock first, then `notify`'s sync locks):
  - **Close** (`closeCircleByStaff`): a **soft** close (`deletedAt`, `closedByStaffId`, `closedReason`; rows kept, e.g. for reports). Every member still in it is told in the same transaction (new kind `circleClosed`: "<circle> was closed" / "The Lamba team closed this circle. Your own streak and history are safe.", push + inbox, Circle activity switch; never the reason). The live code is revoked. Everything already checks `deletedAt`, so the circle is `404` to members, gone from their lists and from the 20-circle cap. Closed again → `409 CIRCLE_CLOSED` (so are transfer and removal).
  - **Transfer** (`transferCircleByStaff`): to a current member (`404 MEMBER_NOT_FOUND` otherwise), under the circle lock; the old owner stays as a plain member (no badge); the new owner gets `circleOwner` with `byStaff` ("The Lamba team made you the owner. …"). Already the owner: `changed: false`, nobody told.
  - **Remove** (`removeMemberByStaff`): any member, through the shared removal path (`removeMemberInTx`, extracted by 5.5: `leftAt`, invite code renewed, `memberRemoved` inbox item). The owner too: they leave as `departCircle` leaves (oldest admin, then oldest member, takes over and is told; the last one out deletes the circle), then the code is renewed and they get the same inbox item.
  - The board cache is cleared after each commit.
- New notification param / kind: `circleOwner.byStaff`, `circleClosed` (unit test in `notification-kinds.spec.ts`).
- Tests: e2e `test/admin-users-circles.e2e-spec.ts` (15): suspension of a password user (both phones' sessions end, refresh and replay say suspended, right / wrong password, no session left, audit row with the reason, idempotent, reason required, unsuspend), Google and Apple refused, the sign-in race (flag without sweep → the new session ends itself; a session from before → refresh refuses and ends it), staff suspension (moderator can't, not yourself, staff and app sessions end, password and TOTP steps refused, the guard), search (name, email any case, id, filter, pages, roles), detail (fields, no private text or secrets, audited view, 404s, suspension who and why), sign out everywhere (staff target needs a super admin), staff roles (give / change / remove, moderators can't, not yourself, two super admins demoting each other at once → one stays), the last-super-admin check, delete (handover with the new owner told, rows and sessions gone, email, audit row without the id, staff target rules, a super admin deleting staff), circle search (name, code) and detail (no testimony text, audited), transfer, remove (invite renewed, old code dead, owner removal hands over), close (members told without the reason, 404, code revoked, detail shows who and why, 409 after).
- **Open questions:** (1) `ILIKE '%q%'` user and circle search scans the table; fine at launch size, a `pg_trgm` index (a 5.3-owned migration) if it grows. (2) ~~The old owner isn't told when staff transfer a circle~~ **Done in the Phase 5 review** (`circleOwnerChanged`). (3) Staff removing the last member deletes the circle (hard), as leaving does; close it instead to keep its rows. (4) ~~5.5's `moderation.ts` has its own close and suspend~~ **Checked in the Phase 5 review:** no such file exists in the final code; `AdminReportsService` calls `closeCircleByStaff`, `removeMemberByStaff`, 5.4's staff rules and `revokeAllForSuspension` (the 5.4 report was written against an earlier draft of 5.5).

### 5.5 Reports and moderation — needs: 4.8, 5.2 — done

- Adds `hiddenAt` to `Testimony` and `CircleRequest`.
- App: `POST /v1/reports`; one open report per reporter per target; 3 open reports hide the item.
- Admin: list, act (hide, remove member, close circle, suspend user), dismiss.

**As built**

- `src/modules/reports/` (`ReportsModule`, in `AppModule`): `reports.controller.ts` / `reports.service.ts` (app), `admin/admin-reports.controller.ts` / `admin-reports.service.ts` (staff), `report-rules.ts`, `dto/`. Shapes in `src/types/report.types.ts`. No schema change: `Report`, `ReportTarget`, `ReportStatus` and `hiddenAt` were already there.
- **`POST /v1/reports`** `{ targetType: 'testimony' | 'request' | 'circle' | 'user', targetId, reason?: 'spam' | 'abuse' | 'inappropriate' | 'other', note? }` (signed in, `@Idempotent()` header required, 20 an hour per user; repeats count) → `201 { id, targetType, targetId, reason, status: 'open', createdAt }`, or `200` with the same report when the caller already has an open one on the item (nothing changes; the note isn't replaced). The app has no report UI yet, so the shape is ours.
  - **Visibility:** a testimony or request: the reporter is a current member of its circle (re-read under the circle's `FOR SHARE` lock, as 4.8 posts do) and it isn't hidden (hidden reads as gone); a circle: a current member; a person: shares a circle with them now. Anything else, unknown and malformed ids included, is the item's own 404 (`TESTIMONY_NOT_FOUND`, `REQUEST_NOT_FOUND`, `CIRCLE_NOT_FOUND`, `MEMBER_NOT_FOUND`), so ids can't be probed.
  - **Not your own:** yourself, your own testimony or request, a circle you own → `400 CANNOT_REPORT_OWN` (an owner deletes their circle instead).
  - **Note:** trimmed, ≤ 500, empty = none; encrypted with the **reporter's** data key (context `report.note`) and stored base64 in `Report.note` (a `String` column; no schema change). Never logged, never returned to the reporter, decrypted only in the staff detail. It goes with the reporter's account (reports cascade).
  - **One open report per reporter and item, without a new index:** every report and every staff action on an item takes a transaction-scoped advisory lock on the item (`lockReportTarget`, `hashtextextended('report:<TYPE>:<id>')`), then checks for the reporter's open report inside it. A partial unique index (`… WHERE status = 'OPEN'`) would be the schema alternative; the lock also serializes the three-reporter count and an action resolving reports, and reports are rare enough that queueing per item is free. Lock order: the item lock, then the circle's row lock, then `notify`'s sync locks (staff-roles lock for a suspension); nothing takes the item lock while holding a circle lock.
- **Auto-hide:** after a new report, **3 distinct reporters with open reports** on a testimony or request set its `hiddenAt` (same transaction) and write a `SYSTEM` audit row `report.auto-hide` (`meta.openReporters`). Hidden behaves as 4.8 says (out of both lists, the circle response and `testimonyCount`; Amen, pray and answer 404) and can't be reported again. **Circles and people are only flagged** (`flagged: true` in the staff list at 3 reporters): closing a circle or suspending someone is a person's decision, and three members of one family circle could otherwise shut it or lock someone out.
- **Staff** (`/v1/admin/reports`, `@Staff('MODERATOR')`: moderators and super admins; support and content editors `403 STAFF_ROLE_REQUIRED`):
  - `GET /reports?status=open|actioned|dismissed&targetType=&cursor=&limit=` (default open, 50, max 100) → `{ items: ReportGroup[], nextCursor }`: reports with that status **grouped per item** (one `GROUP BY` query, keyset on the newest report time, type, id), newest activity first: `reportId` (the newest), `reports`, `reporters`, `reasons` counts, first / last time, `flagged`, and a text-free `target` summary (exists, hidden, circle id / name / closed, author or person id / name / suspended), a few batched reads per page. No note, no content; not audited.
  - `GET /reports/:id` (`@AuditView('report')` → `report.view` row with `meta.targetType`, `targetId`, `contentShown`) → `ReportDetail`: the item (a testimony's `answered` and `text` or a request's `text`, **decrypted with the author's key for this view only**; `contentUnreadable` when it can't be, logged by id and error class), its circle (name, closed, members, owner), the author or reported person (id, name, email, suspended), and every report on the item (newest 100, plus the asked one): status, reason, the **reporter** (id, name, email: staff only) and the **note** decrypted with the reporter's key, who handled it and how.
  - `POST /reports/:id/action { action, circleId?, userId?, reason? }` → `ModerationResult { action, targetType, targetId, resolved, hidden?, circleId?, userId? }`. Under the item lock, does the action and marks **every open report on the item** `ACTIONED` (`handledById`, `handledAt`, `action`); a refused action changes nothing. `reason` (1–500, staff's words) is required for `close_circle` and `suspend_user`, as on 5.4's routes.
    - `hide` / `unhide`: testimonies and requests only (`400 REPORT_ACTION_INVALID` otherwise); a deleted item `404 REPORT_TARGET_GONE`. Unhiding restores it everywhere.
    - `remove_member`: a testimony's or request's author from its circle; the reported person from `circleId`; `userId` from the reported circle. **5.4's `removeMemberByStaff`** (the 4.5 path `removeMemberInTx`: `leftAt`, the invite code renewed, `memberRemoved`; an owner is handed over first).
    - `close_circle`: the item's circle, the reported circle, or `circleId` for a person. **5.4's `closeCircleByStaff`** (`deletedAt`, `closedByStaffId`, `closedReason`, code revoked, `circleClosed` to members). Already closed: only the reports are resolved.
    - `suspend_user`: the author, the reported person, or `userId` in a reported circle. **5.4's rules** (`staff-rules.ts`: staff-roles lock, the actor re-read, not yourself `STAFF_SELF_ACTION`, a staff account only by a super admin `STAFF_ROLE_REQUIRED`, never the last super admin) and `suspendedAt`; after the commit `SessionService.revokeAllForSuspension` (Redis down → 503, suspension saved).
    - A `circleId` / `userId` from the body must belong to the report: the reported person must be (or have been) in that circle, the member in the reported circle (`404 MEMBER_NOT_FOUND`); values the report fixes (a testimony's circle and author) ignore the body.
    - Audit, in the transaction: `report.hide` / `report.unhide` / `report.remove-member` / `report.close-circle` / `report.suspend-user` (target the report; meta: item type and id, resolved, reason, circle / user, hidden), plus 5.4's own row for the circle or person (`circle.remove-member`, `circle.close`, `user.suspend`, with `meta.reportId`), so the circle's and person's history (and 5.4's "who suspended them and why") show it. Board cache cleared after a removal or close.
  - `POST /reports/:id/dismiss` → every open report on the item `DISMISSED`; **a hidden testimony or request comes back** (an item with open reports can only have been hidden automatically: an action resolves every open report and nobody can report a hidden item). Nothing open → `409 REPORT_ALREADY_RESOLVED`. Audit `report.dismiss` (`meta.restored`).
- New codes: `CANNOT_REPORT_OWN` (400), `REPORT_NOT_FOUND` (404), `REPORT_ACTION_INVALID` (400), `REPORT_TARGET_GONE` (404), `REPORT_ALREADY_RESOLVED` (409).
- Shared change: `removeMemberInTx(tx, …)` in `circles/circle-membership.ts` (the body of 4.5's removal, now called by `CircleMembersService.removeMember` and 5.4's `removeMemberByStaff`).
- Tests: unit `report-rules.spec.ts` (mappings, body and query schemas, cursor round trip, messages never repeat the note). E2e `test/reports-moderation.e2e-spec.ts` (23): visibility (outsider, leaver, unknown and malformed ids), own items, validation and the Idempotency-Key, the note encrypted with the reporter's key, one open report (again → 200, replay, new row after handling), six parallel reports by one person → one row, four reporters at once → hidden once with one audit row, the rate limit, auto-hide (two or one person twice don't; three do; wall, count, circle response, Amen / pray / answer 404, can't be reported again), circles and people only flagged, roles (support, content editor, app token), grouped list with counts / filter / pages of one / no text, detail with content, notes, reporters and the `report.view` row, dismiss restoring and resolving all (and 409 after), hide / unhide with one audit row each, refused actions changing nothing, remove member (code renewed, inbox, all resolved), owner removal handed over, close (members told, `circle.close` row, again resolves only), suspend (sessions gone, `user.suspend` row; staff only by a super admin), a deleted item, and no note or reported text in any log line or audit row.
- **Open questions:** (1) the app has no report UI; the handoff (section 4.12) proposes the shape. (2) ~~A reported person's reports stay when their account is deleted~~ **Done in the Phase 5 review:** deleted with the account (both paths). (3) The list groups with one `GROUP BY` over the status's reports; fine at expected volumes, an index on `(status, targetType, targetId, createdAt)` would help if open reports ever number in the tens of thousands (a schema change, not made). (4) ~~Reporters aren't told the outcome~~ Decided: they aren't.

### 5.6 Overview and campaigns — needs: 4.3, 5.1, 5.2 — done

- `GET /admin/overview`, cached 10 minutes.
- Staff campaigns: create, schedule, send, cancel; `jobs/campaign-sender.job.ts` applies opt-outs.

**As built**

- **Schema** (migration `block_5_6_overview_campaigns`, applied to the dev database): `MessageChannel` gains `INBOX` and `PUSH_AND_INBOX`; `Campaign` gains `deepLink`, `startedAt`, `expandedAt`, `expandCursor`, `recipientCount`, `cancelledAt`, `cancelledById`, `updatedById`, `updatedAt` and an index `(status, scheduledAt)` (`subject` is the title); `CampaignRecipient` gains `inboxItemId`, `pushOutboxId` (no foreign keys) and an index `(campaignId, status)`; **`Preferences.notifyAnnouncements`** (default true): the new "News from Lamba" switch, synced as `notifications.announcements` (optional; the app has no switch yet: handoff).
- **Overview** (`src/modules/admin/overview/`, `GET /v1/admin/overview`, `@AnyStaff()`, not audited): eight aggregate queries plus `segmentCounts({ excludeStaff: true })` (new option on 5.1's method); never a list of users. **Staff accounts are excluded from every count** (recommended answer to the open question, documented in backend.md §19). Lagos days: sign-ups by the Lagos day of `createdAt`; DAU / WAU / MAU = distinct people with a `DayTrack` on the last 1 / 7 / 30 local days (tomorrow counts as today for people ahead of Lagos); circles total and active (a current member ticked in 7 days); finished prayer sessions and minutes (7 / 30 days); `streaks.going` (engagement streak ≥ 1); open reports and distinct items; a 30-day series of sign-ups and active people. Shape `AdminOverview` in `src/types/admin-campaigns.types.ts`. **Cache:** Redis `admin-overview:v1`, 10 minutes (PX), served only while `ADMIN_CLOCK` now − `computedAt` < 10 min (so tests pin it); `cached: true|false` in the answer; Redis errors → computed fresh.
- **Campaign routes** (`src/modules/admin/campaigns/`, `AdminCampaignsModule` in `AppModule`; rules in `campaign-rules.ts`, DTOs in `admin-campaigns.dto.ts`):

  | Route (under `/v1/admin`) | Roles | Audit (in the transaction) |
  | --- | --- | --- |
  | `GET /campaigns?status=&cursor=&limit=` | CONTENT_EDITOR | none |
  | `GET /campaigns/:id` (with stats) | CONTENT_EDITOR | none |
  | `GET /campaigns/:id/audience`, `POST /campaigns/audience { audience, channel? }` | CONTENT_EDITOR | none (`@NoAudit`: a count) |
  | `POST /campaigns` | CONTENT_EDITOR | `campaign.create` (meta channel, audience) |
  | `PATCH /campaigns/:id` (DRAFT or SCHEDULED) | CONTENT_EDITOR | `campaign.update` (meta changed field names, audience) |
  | `POST /campaigns/:id/schedule { at }` | super admins; CONTENT_EDITOR for a staff-only audience (review) | `campaign.schedule` (meta at, from) |
  | `POST /campaigns/:id/send` | super admins; CONTENT_EDITOR for a staff-only audience (review) | `campaign.send` |
  | `POST /campaigns/:id/cancel` | CONTENT_EDITOR | `campaign.cancel` (meta from, recipientsStopped, pushesStopped) |

  **Roles (decision):** content editors draft, preview and cancel (writing messages is content work; stopping one is always safe); only super admins schedule or send (a message to every phone is the biggest thing the panel can do). Moderators and support: none. A malformed id is the same `404 CAMPAIGN_NOT_FOUND` as an unknown one.
- **Drafts:** `title` 1–65 (one line), `body` 1–240, no control characters; `channel` `PUSH` / `INBOX` / `PUSH_AND_INBOX`; `deepLink` from the allow-list (`CAMPAIGN_LINK_PATHS` + id patterns for sermons, series, plans, Bible chapters; exact paths, no query; null = `/`); `audience { segments: EngagementSegment[], platforms: Platform[], includeStaff }` (empty = everyone / any phone; **staff excluded unless `includeStaff`**, for test sends). Schedule: future, ≤ 90 days (`400 CAMPAIGN_TIME_INVALID`). Edit / schedule / send take the row `FOR UPDATE` and need DRAFT or SCHEDULED (`409 CAMPAIGN_NOT_EDITABLE`); "send now" sets `scheduledAt = now` and queues a fixed-id `run-now` job (`campaign-sender-run-now`).
- **Sender** (`src/modules/campaigns/campaign-sender.service.ts`, `CampaignSenderModule`; job `src/jobs/campaign-sender.queue.ts` / `.job.ts` in `WorkerModule`: scheduler `campaign-sender-tick` every 10 s, `attempts: 1`; clock `CAMPAIGN_CLOCK`). Per tick:
  1. **Start, exactly once:** `UPDATE "Campaign" SET status = 'SENDING', startedAt WHERE status = 'SCHEDULED' AND scheduledAt <= now RETURNING id` (Postgres re-checks under the row lock: two workers can't both start it), plus a `SYSTEM` audit row `campaign.start` in the same transaction.
  2. **Expand:** under `FOR NO KEY UPDATE` on the campaign, `INSERT … SELECT` 5,000 users a step (keyset on id, `createdAt <= startedAt`, the same `audienceWhere` SQL as the preview), `ON CONFLICT (campaignId, userId) DO NOTHING`; then `expandedAt` and `recipientCount`.
  3. **Deliver:** pages of 100 `PENDING` recipients `FOR UPDATE SKIP LOCKED`, with the campaign `FOR SHARE` (stops at once if no longer `SENDING`). One read of each person's facts, then `recipientPlan`: deleted → `DELETED`, suspended → `SUSPENDED`, staff without `includeStaff` → `STAFF`, `notifyAnnouncements` off → `OPTED_OUT`, push-only and no token → `NO_DEVICE` (all `SKIPPED`); else `notify(tx, { kind: 'campaign', only })` (push + inbox, inbox only for `PUSH_AND_INBOX` without a device, or the channel's one) and `SENT` with the item / push ids, in the same transaction: **a retry or a second worker never sends twice**. At most 1,000 recipients a tick (all campaigns), under half the push worker's rate, so circle pushes don't queue behind a campaign.
  4. **Finish:** `SENT` once expanded with nothing pending; `SYSTEM` row `campaign.finish` with the counts.
  - **Cancel** takes the campaign `FOR UPDATE` (waits for a page in flight), sets `CANCELLED`, marks pending recipients `SKIPPED` / `CANCELLED` and their still-`PENDING` outbox rows `SKIPPED` / `CANCELLED`. Already-made inbox items and sent pushes stay.
  - Logs: one line of counts per busy tick; never a recipient id or email, nor the text.
- **Notifications:** new kind `campaign` (inbox + push, `reminders` channel, global switch `notifyAnnouncements`, batch key `campaign:<id>` with window 0 as a second guard; text = the staff title / body, href = the deep link); `notify` gains `only: 'inbox' | 'push'`; the push worker reads `notifyAnnouncements`. `RecipientStatus.FAILED` is unused: a recipient is `SENT` when handed to the pipeline, and push outcomes are reported from the outbox.
- **Stats** (`GET /campaigns/:id`): recipients by status and skip reason, `expanded`; pushes (queued, waiting, delivered, skipped, failed, `expired` once cleaned up after 30 days) by joining `pushOutboxId`; inbox items made and read.
- **New codes:** `CAMPAIGN_NOT_FOUND` (404), `CAMPAIGN_NOT_EDITABLE` (409), `CAMPAIGN_FINISHED` (409, cancel after SENT / CANCELLED), `CAMPAIGN_TIME_INVALID` (400).
- **Tests:** unit `campaign-rules.spec.ts` (allow-list in and out, channels, every skip reason, stored audience read defensively, draft / schedule validation, the kind). E2e `test/admin-overview-campaigns.e2e-spec.ts` (11; wipes users, circles, reports and campaigns first so counts are exact): overview numbers on seeded data with staff excluded (users, sign-ups, DAU / WAU / MAU, segments incl. row-less NEW, streaks, circles, prayer, reports, series), the cache (second call cached within 10 min on a pinned clock, recomputed after), app token refused; roles (content editor vs super admin, moderator / support refused, nothing audited on a refusal); validation (outside link, unsafe screen, EMAIL, empty title, unknown segment) and 404s; lifecycle (draft, edit, preview incl. platform and staff, schedule refused in the past or > 90 days, not started a second early, two ticks at the due time → one `campaign.start`, segment audience, opted out / suspended skipped, inbox-only for no device, stats, the inbox item and push payload, a switch turned off before the push worker → `SKIPPED`, 409s after, audit rows, list filter); send now with push only (no device, deleted after expansion, promoted to staff, run-now job queued, payload without `inboxItem`, `url: "/"`); a page failing after `notify` rolled back and retried with one item each; two workers on 23 people with small pages → each once, one `campaign.finish`; cancel mid-run (rest skipped, waiting pushes stopped, nothing more sent) and before its time (never starts); WorkerModule imports the job; logs free of emails, user ids and campaign text.
- **Open questions:** (1) The app has no "News from Lamba" switch yet, so nobody can opt out until it ships (handoff). (2) ~~Pushes use the `reminders` Android channel~~ Decided: kept for now. (3) No weekly cap for staff campaigns (the cap in §14 is for churches, with the portal); add one if staff send often. (4) ~~`openedAt` isn't filled~~ Decided: no open tracking. (5) ~~A "staff only" audience~~ **Done in the Phase 5 review** (`audience.staffOnly`). (6) The overview scans `PrayerSession` and the `User` table (no index on `localDate` alone or on the Lagos day of `createdAt`); fine at launch size and cached, revisit if it gets slow.

### Phase 5 review fixes — done

Found by the Phase 5 review, plus the user's approved changes; each has a test. Migration `phase_5_review_staff_setup_code` (two nullable `User` columns; applied to the dev database). New codes `TOTP_SETUP_CODE_INVALID` (401), `PLAN_DAYS_IN_USE` (409); new notification kind `circleOwnerChanged`; new skip reason `NOT_STAFF`.

**Fixes**

- **A refused staff deletion revoked Sign in with Apple** (5.4). `AccountDeletionService.deleteByStaff` ran 2.7's step 1 (Apple revoke, irreversible) before the staff rules, which only ran inside the transaction: a moderator deleting a staff account, or a deletion of the last super admin, got `403` / `409` but had already revoked the person's Apple sign-in. The rules (`check`) now run in their own transaction first, and again inside the deletion's (`inTx` keeps only the audit row). E2e in `admin-users-circles.e2e-spec.ts` (Apple fake not called on the refusal, called once on the allowed deletion).
- **Campaign pages could deadlock with circle notifications** (5.6). A delivery page made up to three `notify` calls (push, inbox, both), each sorting only its own recipients, so the page's sync locks weren't taken in one order; a circle notification to two of the same people (always sorted) could deadlock with it (`40P01`). The page now takes every recipient's sync lock first in one sorted pass (re-entrant, so `notify` taking them again is free). The same pattern in the new staff transfer notice (two people, two kinds) does the same. E2e in `admin-overview-campaigns.e2e-spec.ts` (fails with `deadlock detected` without the fix).
- **Content editors could rewrite a scheduled campaign** (5.6). `PATCH /campaigns/:id` was open to content editors on `SCHEDULED` campaigns, so the text or audience of a campaign a super admin had approved could be changed before it went out, getting around "only super admins send". Editing a scheduled campaign now needs the right to release it with the audience it will have (`mayReleaseCampaign`), checked on the locked row. E2e (with item 5 below).
- **E2e suites that wipe tables** (`admin-overview-campaigns.e2e-spec.ts` deletes every user, circle, report and campaign; most suites flush Redis): `test/jest-e2e.json` now sets `maxWorkers: 1`, so even a plain `jest --config test/jest-e2e.json` without `--runInBand` runs one file at a time; in band, every suite makes its own users and reads no other suite's rows, so the wipe can't break a later file. Test in `test/setup/test-env.e2e-spec.ts`.

**Approved by the user**

1. **One-time staff setup code** (5.2). Until two-factor is on, the TOTP step also needs `setupCode` (12 base32 characters, `XXXX-XXXX-XXXX`, any case, 24 hours; `src/modules/admin/auth/setup-code.ts`). Stored as its SHA-256 in `User.totpSetupCodeHash` with `totpSetupCodeExpiresAt` (columns, not Redis: it must outlive a Redis flush for a day, and the person's row is the natural owner). `npm run admin:create` prints one whenever two-factor isn't on (new, promoted, `--reset-totp`); `PATCH /admin/users/:id/staff-role` returns one (`setupCode`, `setupCodeExpiresAt`) when it makes someone staff without two-factor, and clears any code when it removes the role. Wrong, missing or expired → `401 TOTP_SETUP_CODE_INVALID`, counted toward the TOTP lockout (the ticket keeps working). Turning two-factor on spends the code in the same `updateMany` (only if it is still the code that was checked). Audit rows say `setupCodeIssued`, never the code. Tests: e2e `admin-auth.e2e-spec.ts` (missing / wrong / expired refused, any case and dashes accepted, spent and cleared, lockout, a reset makes the old code useless, the script's code works, stored hashed only), `admin-users-circles.e2e-spec.ts` (staff-role returns a working code; audit meta). README "Staff accounts".
2. **Reports about a deleted user** (2.7 / 5.5). Both deletion paths delete `Report` rows with `targetType` `USER` and the person's id, in the deletion's transaction, after taking that item's report lock (first, so the order is item → staff-roles → circles → sync locks, as 5.5's suspension). Reports they made already cascaded (`Report.reporterId`). E2e: `delete-account.e2e-spec.ts` (the every-table test, with another user's report about them) and `admin-users-circles.e2e-spec.ts`.
3. **Staff transfer tells the old owner** (5.4). New kind `circleOwnerChanged` ("<circle> has a new owner" / "The Lamba team made <name> the owner. You're still in the circle.", `/circles/:id`, inbox + push, Circle activity; never the reason). Unit test in `notification-kinds.spec.ts`; e2e in `admin-users-circles.e2e-spec.ts` (told once, a push queued, not again when nothing changes). Handoff push table updated.
4. **No shortening a plan people are on** (5.3). `PATCH /admin/plans/:id` with fewer days while any `PlanProgress` row is not left → `409 PLAN_DAYS_IN_USE`; same length or longer is fine, as is shortening a plan only people who left were on. Runs under the plan row's `FOR UPDATE`. E2e in `admin-content.e2e-spec.ts`.
5. **Staff-only campaign audience** (5.6). `audience.staffOnly` (default false): only staff accounts (segments and platforms still narrow it); a recipient who stopped being staff by their turn is skipped `NOT_STAFF`. **Content editors may schedule and send staff-only campaigns** (recommended and built: a test send reaches only the team, and the people who write messages should be able to check them on a phone without a super admin); everything else still needs a super admin. Unit tests in `campaign-rules.spec.ts`; e2e in `admin-overview-campaigns.e2e-spec.ts` (editor test send reaches exactly the four staff, moderator refused, an editor can't widen a scheduled staff-only test or rewrite a super admin's scheduled campaign, narrowing to staff only is allowed, refusals not audited).

**Checked, no change needed:** every `/v1/admin` route has `@Staff` / `@AnyStaff` (or `@Public` for the two sign-in steps) with the roles in this plan; the route-pattern check can't be dodged; app and staff tokens are kept apart by audience and session kind; TOTP replay, lockout and ticket spending; suspension on every sign-in path, refresh, staff steps and `AdminGuard`; self-action and last-super-admin rules under the staff-roles lock; audit meta (field names, ids, counts, staff reasons; no secrets or members' text); user detail has no private text; body ids can't point outside the path's item (moderation `assertWasMember`, transfer, removal); 5.5 calls 5.4's `closeCircleByStaff`, `removeMemberByStaff` and `revokeAllForSuspension`; auto-hide, dismiss and unhide; exactly-once start and delivery and cancel mid-run; `notifyAnnouncements` in sync, the sender and the push worker; the deep-link allow-list; the overview's staff exclusion and cache; engagement rules against `streakLength` and the 03:00 WAT scheduler; the seed's `editedAt`; sermon sync keeping `ADMIN` fields; today's sermon; plan delete with progress; ETags. Migrations apply to an empty database and `prisma migrate diff` against the schema is empty.

### Phase 5 decisions

The user's decisions; recorded in backend.md too.

- **Engagement:** `NEW` wins for the first 14 days whatever the person did; only `DayTrack` ticks count as active; `tracksUsed` covers the last 30 days; staff accounts are left out of the counts (they still get rows).
- **Reporters aren't told the outcome** of their report.
- **Featured challenges aren't shown in the app yet** (stored only; `GET /challenges` unchanged).
- **Any content editor can approve verses** (no separate pastor role; `reviewedBy` records the pastor's name).
- **The maintenance message / app status is super admin only** to change.
- **The suspended message keeps "Contact support"** until a support address exists.
- **The overview excludes staff accounts.**
- **Campaign pushes stay on the `reminders` Android channel** for now; a dedicated `news` channel comes later, once the app creates it.
- **No push open tracking:** a campaign's "read" comes from the inbox item only (`openedAt` stays empty).
- **Content editors may send staff-only test campaigns** (item 5 above: the user left this to the reviewer; one line in `mayReleaseCampaign` to change).
- **Reports on deleted posts are deleted with the post** (testimonies and requests, however they go; a hard-deleted circle takes reports about it and its posts; a circle closed by staff keeps them).
- **The setup code is shown once**, in the staff-role response (and by `admin:create`); it is never stored or shown again.
- **No real campaigns until the app ships the "News from Lamba" switch**; staff-only test sends are fine.
- **Deleted users' ids are stripped from audit meta** (kept keys set to `null`; backend.md §16).
- **Reading the audit log is not itself audited** (super admins only; a row per page would be noise).

### Phase 5 test agent

`test/phase5-adversarial.e2e-spec.ts` (18 tests) and `test/phase5-admin-routes.e2e-spec.ts` (8 tests); product code untouched. The four `BUG: …` tests are fixed and renamed ("Phase 5 fixes" below).

- **Journey:** `createStaff` (setup code) → password → TOTP setup → `/admin/me` → a super admin promotes an app user to moderator (setup code from the response, typed in lower case) → three reports in a circle (auto-hidden) → grouped list, audited view with text and note, hide → a report about the author → `suspend_user` (app session ends, refresh and sign-in `ACCOUNT_SUSPENDED`, detail shows who and why) → unsuspend (old refresh dead, new sign-in works) → staff delete (testimony gone, circle handed over, every report about and by her gone, audit rows without her id as target).
- **Races:** suspend vs repeated sign-ins (no session survives) and vs a sync push (whole or refused); close vs testimonies and a nudge (each member told once); transfer vs the owner leaving (one owner); staff delete vs report actions, a new report and a close (no 5xx, no deadlock).
- **Campaigns:** a `SLIPPING` audience after a real engagement run, the inbox item and push with the deep link; between expansion and delivery an opt-out through real sync (`OPTED_OUT`), a suspension (`SUSPENDED`) and a staff deletion (`DELETED`); a page racing a circle close of the same people.
- **Content:** a plan people are on through sync (`PLAN_DAYS_IN_USE`, longer allowed, `/plans` and `/plans/mine` ETags after edit, hide and reorder; after leaving: shortening allowed, delete `PLAN_HAS_PROGRESS`); challenge kind locked by a circle, free after the owner deletes it; maintenance (app 503, staff sign in and use the panel).
- **Overview:** deltas on known data (staff out, suspended in, DAU, open reports and items, circles) and the 10-minute cache.
- **Security:** the router's `/v1/admin` routes equal the documented table; every route without a token, with an app token and in capitals → 401; the role × route matrix (61 routes, 59 staff-only, × 4 roles; a refusal writes no audit row); a suspended super admin → `403 ACCOUNT_SUSPENDED` everywhere and the session ends; a staff token on every signed-in app route → 401; ids in the body can't reach another circle or person (transfer, removal, report actions); no password, setup code, TOTP code / secret, ticket, token, email or private text in any audit row.

**Bugs found:**

1. **A hide racing the author's delete answers 500** (5.5, low). `act()` reads the testimony / request under the report-item lock, but the author's `DELETE …/testimonies/:id` (and the cascade of an account deletion) doesn't take that lock; `setHidden`'s `update` then finds no row (`P2025`) → `500 INTERNAL`. Fix: `updateMany` and map 0 rows to `404 REPORT_TARGET_GONE` (same in `dismiss`), or lock the row (`SELECT … FOR UPDATE`) in `contentRow`.
2. **Restarting a left plan isn't held off by `PLAN_DAYS_IN_USE`** (5.3, low). The check holds the plan row `FOR UPDATE`, which only blocks *inserts* of `PlanProgress` (the foreign key). A restart from a tombstone is an `UPDATE` (no FK check), so it commits around the edit: the plan is shortened while someone is on it. Fix: in the PATCH, also lock the plan's progress rows (`SELECT … FROM "PlanProgress" WHERE "planId" = … FOR SHARE`) before counting, or have the applier take `FOR KEY SHARE` on the plan when it revives a tombstone.
3. **A campaign page reads recipients' facts before taking their sync locks** (5.6, low). An opt-out pushed through sync that commits while the page waits for that user's lock is missed: the inbox item is made (`SENT`). Pushes are saved by the push worker's own check; inbox-only campaigns aren't. Fix: take the sorted sync locks first, then `factsOf`.
4. **A deleted user's id stays in other audit rows' meta** (2.7 / 5.4 / 5.5, low; may be a decision). Deletion nulls `actorId` / `targetId` only; `report.view` (`meta.targetId`), `report.remove-member` / `report.suspend-user` (`meta.userId`), `circle.remove-member` (`meta.userId`) and `circle.transfer` (`meta.from` / `to`) keep it. Fix: in the deletion transaction, strip the id from meta (`jsonb` update on rows whose meta contains it), or decide ids in meta are kept and drop the test.

**Not bugs, noted:** backend.md §19's areas table lists `GET /audit?actor=&action=`, but no such route exists (no block built it); reports about a deleted person's testimonies stay (resolved or open, `target.exists: false`; a moderator can dismiss them). Both done in "Phase 5 fixes".

### Phase 5 fixes — done

The four bugs above and the user's approved changes; each has a test. Migration `phase_5_fix_audit_meta_reports` (a GIN index on `AuditLog.meta`, `jsonb_path_ops`; deletes reports whose item is already gone; applied to the dev database). No new error codes; the app sees no change (handoff untouched).

1. **A hide or dismiss racing the author's delete answered 500** (5.5). `setHidden` uses `updateMany`; 0 rows → `404 REPORT_TARGET_GONE`, nothing resolved. `dismiss` now checks the item first (gone → the same `404`) and writes it before the report rows, the row order hide and a circle deletion use, so they can't deadlock. Not `FOR UPDATE` in `contentRow`: `remove_member` / `close_circle` would then hold the post's row while waiting for the circle's, the reverse of the author's delete (circle `FOR SHARE`, then the post). E2e: the adversarial race test, renamed, covers hide and dismiss; `reports-moderation.e2e-spec.ts` (an old orphan report: hide and dismiss → `REPORT_TARGET_GONE`).
2. **A sync restart of a left plan wasn't held off by a shorten** (5.3). The PATCH, when shortening, takes the plan's left progress rows `FOR SHARE` (after the plan row, before counting). Chosen over a `FOR KEY SHARE` in the applier: it covers any way a tombstone comes back (sync, a script, a raw `UPDATE`) and changes only the rare staff edit, not every push. Lock order stays plan row → progress rows on the edit; a push holds a progress row and only takes a plan lock (the FK on insert) for a different, missing row. An in-flight restart is waited for and counted (`409 PLAN_DAYS_IN_USE`); a restart after the edit waits for it. E2e: the adversarial test, renamed.
3. **A campaign page read facts before the sync locks** (5.6). `deliverPage` takes every recipient's sync lock in one sorted pass first (skipped ones too), then `factsOf`; an opt-out committing meanwhile is seen (`OPTED_OUT`). E2e: the adversarial test, renamed.
4. **A deleted user's id stayed in audit meta** (2.7 / 5.4 / 5.5). `stripUserFromAuditMeta` (`src/modules/admin/audit/audit-meta.ts`) runs in the deletion's transaction (self and staff): one `UPDATE` sets every top-level `meta` value equal to the id to `null`, on rows matching `meta @> {key: id}` for each key in `AUDIT_USER_ID_KEYS` (`userId`, `newOwnerId`, `from`, `to`, `targetId`, `itemId`; GIN-indexed). Every audit call site was checked: user ids appear only as `report.view` `targetId`, `report.*` `itemId` / `userId`, `circle.remove-member` `userId` / `newOwnerId` (also from `report.remove-member`), `circle.transfer` `from` / `to`. Tests: unit `audit-meta.spec.ts` (pins the keys and where each comes from); adversarial e2e (view, remove-member via report and route, two transfers, suspend-user, then delete: no row keeps the id, keys kept as `null`), and a scan of every audit row the suite writes (a user id only top-level, only under a listed key). backend.md §16.
5. **Reports go with deleted posts** (approved). `src/modules/reports/report-cleanup.ts`: 4.8's testimony / request delete takes the item's report lock first (before the circle's, the documented order), deletes, then deletes its reports. Account deletion locks the report items of the person's testimonies and requests (sorted, after the person's own lock, before the staff-roles lock) and deletes their reports. A hard-deleted circle (`departCircle` when the last member leaves, also during account deletion; the owner's `DELETE /circles/:id`) goes through `deleteCircleWithReports`: post ids read, circle deleted (posts cascade), then reports about the circle and those posts. A staff close keeps them. E2e in `reports-moderation.e2e-spec.ts` (author deletes a testimony and a request, open and handled reports; account deletion with another member's post keeping its report; owner deletes the circle; last member leaves; staff close keeps). The every-table deletion test is unchanged and passes.
6. **Audit log browser** (approved). `GET /v1/admin/audit?actor=&action=&targetType=&targetId=&from=&to=&cursor=&limit=`, super admins only (`AdminAuditController` / `AdminAuditService` in `AdminModule`), newest first, keyset on `(createdAt, id)`, the actor's name and email while the account exists. **Not audited** (decided). E2e `test/admin-audit.e2e-spec.ts` (filters, pages with a tie, live / deleted / system actors, no row written, moderator `403`, bad input `400`); the router table and role matrix in `phase5-admin-routes.e2e-spec.ts` now list it (62 routes). backend.md §19.

**Open:** audit rows written before this fix for users already deleted still hold their ids (pre-launch data only; nothing strips them retroactively).

---

## Phase 6 — Personal word of the day, Bible and launch

backend.md §11, §12.

### 6.1 YouVersion — needs: 1.1

- `youversion.provider.ts`, `GET /v1/bible/translations`, `GET /v1/bible/:translation/:book/:chapter`; chapters cached in Redis 30 days. Check the licence before caching longer.
- Docs: https://developers.youversion.com/overview. Read them (auth, endpoints, rate limits, licence and caching terms) before building.
- `YOUVERSION_APP_KEY` is already set in the local `.env`.

**As built**

- **Module** `src/modules/bible/` (`BibleModule` in `AppModule`): `youversion.provider.ts` (axios, base `https://api.youversion.com/v1`, key in `X-YVP-App-Key`, 8 s timeout, zod-checked JSON), `passage-html.ts` (chapter html → verses), `bible.cache.ts` (Redis, fail-open), `bible.service.ts`, `bible.controller.ts`, DTOs in `dto/`, shapes in `src/types/bible.types.ts`. No migration.
- **Routes** (signed in, default rate limit 120 a minute per user; decision: licensed text and a per-key upstream limit, so not public like `/plans` and `/sermons`):
  - `GET /v1/bible/translations` → `BibleTranslation[]` `{ id, abbreviation, name, language, copyright }`, English only (`language_ranges[]=en`), sorted by abbreviation; versions with no attribution are left out (ASV, CPDV today), and so are the deny-listed TPT, TOJB2011, WMB, WMBBE (`HIDDEN_TRANSLATIONS`, by either abbreviation, any case); 14 remain. KJV isn't licensed to our key (403), so it isn't listed; the app keeps its bundled KJV.
  - `GET /v1/bible/:translation/:book/:chapter` → `{ translation: { id, abbreviation, name }, book, chapter, reference, verses: [{ number, endNumber?, text }], copyright }`. `translation` is YouVersion's numeric id; `book` a USFM code (any case); chapter checked against `bible-books.ts`.
- **Codes:** `503 BIBLE_UNAVAILABLE` (no key, upstream 401 / 429 / 5xx / timeout / bad JSON / unexpected shape), `404 TRANSLATION_NOT_FOUND` (unknown, unlicensed (403), not English, no attribution, hidden; a hidden one never fetches the chapter), `404 CHAPTER_NOT_FOUND` (upstream 404, or a book the version lacks). 5xx and network errors retried once. `BIBLE_UNAVAILABLE` is never sent to Sentry: the error filter's `UNREPORTED_CODES` skip it and log one warning a minute per process with the upstream reason (status, timeout, bad shape; never the key).
- **Caching (licence):** YouVersion's caching guide says to follow each response's `Cache-Control` and not hard-code lifetimes; Bible text is licensed for display, not download, never stored permanently. TTL = min(cap, max-age − Age): caps chapters 30 days, list and versions 1 day; live headers today give 1 hour (list, NIV chapters) or 1 day (versions, BSB chapters). No max-age / `private` / `no-store` → not cached. Errors never cached; Redis down → upstream. Our answers carry `Cache-Control: private, max-age=<time left>`. backend.md §11.
- **Tests:** unit `youversion.provider.spec.ts` (TTL parsing, mapping, 404 / 403 / 5xx retry / 401 / 429 / timeout / network / bad JSON / bad shape / no verses / missing key / key never logged), `passage-html.spec.ts`, `bible.cache.spec.ts` (hit, miss, TTL cap, ttl 0, errors not stored, Redis down, slow Redis, corrupt entry), `bible.service.spec.ts` (hidden translations on both routes, any case), `http-exception.filter.spec.ts` (`BIBLE_UNAVAILABLE` not reported, other 5xx still are, warning throttled to one a minute); e2e `test/bible.e2e-spec.ts` with the provider's HTTP stubbed (auth, both routes, 400s, 404s incl. hidden translations, cache hit, no-max-age not cached, 503 not cached then recovery, no key, a fresh app booting without a key). Checked once by hand against the live API (list, BSB and NIV JHN 3, PSA 3, 404, 403).
- **Decided** (2026-12-16): TPT, TOJB2011, WMB and WMBBE are hidden (see "Phase 6 decisions" below). **Open:** ASV and CPDV are public domain but YouVersion sends no attribution for them.

### 6.2 Verse library content — needs: 5.3

- Import script for verses from CSV (`ref, text, thought, themes, seasons`) as `DRAFT`. The writing and pastor review are people's work, done in the admin panel.

**As built** (import script done; the content itself is people's work)

- **CLI:** `npm run verses:import -- --file <path.csv> [--dry-run] [--allow-partial]` (`src/modules/admin/content/verses/import/verse-import.cli.ts`; logic in `verse-import.ts`, CSV reader `csv.ts`, references `import-ref.ts`). A relative path is read from where the command was typed (`INIT_CWD`). Exit 0 when written (or a clean dry run), 1 on invalid rows or an unreadable file, 2 on bad flags. Example file: `prisma/data/verses.example.csv` (five KJV verses, thoughts left empty for the writers).
- **CSV format:** header row `ref,text,thought,themes,seasons`, any order and case; `ref` and `text` required, unknown or repeated columns refuse the file. RFC 4180 quoting (commas, `""`, line breaks inside quotes), CRLF or LF, BOM stripped, blank lines skipped. No CSV library: a small reader (`csv.ts`), so no new dependency. Files over 10 MB or 20,000 rows are refused.
  - `ref`: human (`John 3:16`, `Psalm 23:1-3`, `1 Cor 13:4–7`, `I John 4:8`, `Phil 4:13`) or USFM (`JHN.3.16`, `JHN 3:16`). Book by full name, a short-form list (`Ps`, `Jn`, `Phil`, `Jas`, `Phlm`…), USFM code or a unique start of the name; ambiguous ones (`Jo`) are refused, naming the candidates. Checked against the KJV chapter counts and the 176-verse maximum; ranges across chapters are refused. The id is built by the admin `parseVerseRef`, so `JHN.3.16-16` is `JHN.3.16`.
  - `themes`, `seasons`: separated by `|` or `;` (documented as `|`), trimmed and lowercased.
- **Validation:** every row goes through the admin API's `adminVerseCreateSchema` (text 1–2,000, thought up to 600, up to 6 themes from `THEMES`, seasons `advent` / `easter` / `new-year`, duplicates folded). Stricter than the API in one way: the book must be a real USFM book and the chapter must exist. Bad theme or season names are named in the reason. A reference in the file twice (however written) makes the later rows invalid.
- **Writes:** all in one transaction. New → `createMany` as `DRAFT`. Existing `DRAFT` → updated (text, thought, themes, seasons), or counted `unchanged` when identical. `APPROVED` / `RETIRED` → **skipped, never overwritten**, listed with line and status; the update also filters on `status = DRAFT`, so a verse approved during the import is not touched (the import fails and can be re-run).
- **Invalid rows block the write** (decided): nothing is written unless `--allow-partial`, which writes the valid rows and still lists the rest. `--dry-run` plans against the database and writes nothing.
- **Output:** created / updated / unchanged / skipped / invalid with file line numbers (the line a record starts on) and reasons, then one summary line `verses:import file=… rows=… created=… updated=… unchanged=… skipped=… invalid=… dryRun=… written=…`. Not staff-audited (a CLI, like the seed).
- **No schema change, no migration.**
- **Tests:** unit `csv.spec.ts` (quotes, commas, newlines, BOM, blank lines, line numbers, errors), `import-ref.spec.ts` (names, numbered books, short forms, USFM, ambiguous / unknown books, chapter and verse bounds, cross-chapter), `verse-import.spec.ts` (row validation, duplicates, header errors, the example file, flags, report text). E2e `test/verse-import.e2e-spec.ts`: dry run writes nothing, first import creates `DRAFT`s, re-run unchanged, re-import updates drafts and skips `APPROVED` / `RETIRED` byte-for-byte, invalid rows block everything, `--allow-partial`, unreadable files, and the CLI itself (relative path, exit codes, summary line).

### 6.3 Personal word of the day — needs: 3.4b, 4.3, 6.2 — done

- `theme-profile.ts`, `scorer.ts`, `reasons.ts` per backend.md §12; seeded random pick from the top 5.
- Hourly job for users at local 02:00; computes on request if missing; shared list for opt-outs and new users.
- `GET /v1/me/word-of-the-day?date=`, `POST /v1/me/word-of-the-day/feedback`. Morning push through 4.3.

**Done when**

- Unit: profile decay, scoring terms, repeat penalty, same verse twice on the same day, reasons never contain private text.

**As built** (done)

- **Module** `src/modules/word-of-the-day/`: `theme-sources.ts` (book / sermon topic / challenge / track → themes, the app's Bible sections, seasons), `theme-profile.ts` (signals → 7-day half-life → top theme = 1), `scorer.ts` (terms, moments, repeat penalty), `picker.ts` (seeded top-5 pick, shared list), `reasons.ts` (templates), `compute-word.ts` (one user and day, no database), `word-of-the-day.service.ts` (loads rows, saves, GET, feedback), `word-morning.service.ts` (the hourly job), `morning-time.ts` (local time → UTC), controller and DTOs. `WordOfTheDayModule` (API) and `WordMorningModule` (worker). Shapes in `src/types/word-of-the-day.types.ts`.
- **Migration** `block_6_3_word_of_the_day`: `WordOfTheDay.pushQueuedAt` (the morning push is claimed on the word row, so it is queued at most once a day) and a unique index on `VerseFeedback (userId, verseId, kind)` (repeats folded first). Applied to the dev database.
- **Endpoints** (signed in): `GET /v1/me/word-of-the-day?date=YYYY-MM-DD` → the app's verse shape plus `verseId`, `reason`, `source` (`personal` / `shared`). `date` defaults to the user's today (`User.timezone`) and may be **yesterday, today or tomorrow** on that calendar (`400 WORD_DATE_OUT_OF_RANGE` otherwise): enough for a phone a zone away or a widget loading tomorrow, without computing arbitrary days. Missing → computed and saved; two requests at once both insert with `ON CONFLICT DO NOTHING` and read the one row back. A saved word whose verse is no longer `APPROVED` is picked again (the row is replaced in place). `POST /v1/me/word-of-the-day/feedback { verseId, kind }` → 204; only for a verse that was one of the user's words (`404 VERSE_NOT_FOUND`); **a repeat keeps one row per user, verse and kind and only refreshes its time** (so tapping "Saved" twice doesn't double its weight, and the newer time counts in the decay).
- **Profile** (§12.3–12.4), recomputed whenever a word is computed and stored in `UserThemeScore` (top = 1.0; themes at or below zero removed; an opted-out user's rows deleted). Signals read for the last 120 days; nothing decrypted (prayer points only give `themes`, `createdAt`, `answeredAt`). Choices where §12.3 was open:
  - **Waiting 30 days:** dated 30 days after the point was saved, so it is fresh when it starts and fades like the rest; the ongoing state is the moment bonus's job.
  - **Chapters read:** `ChapterRead` keeps only the first and last read times, so "per day read" = one signal per book and distinct day among those two.
  - **Book, sermon topic, challenge and track tables** are in `theme-sources.ts` (every book has two themes; `PRAYER` sermons → faith, waiting; unlisted challenges add nothing). Challenges count while the member's circle challenge runs; onboarding tracks are a no-decay 0.5 baseline.
- **Scoring** exactly §12.5. Reading book = `BiblePosition` if touched in 14 days, else the latest `ChapterRead` in 14 days; same section = the app's ten sections. Seasons: Advent Sunday to 24 Dec, Palm Sunday to a week after Easter, 31 Dec to 7 Jan. Moments: missed yesterday = no tick and no grace day yesterday but a tick in the week before; milestone = a streak (sync's full-day rule) of 7 / 30 / 100 ending yesterday; both only once yesterday is over (not for tomorrow's word). Repeat: any earlier word in the last 90 / 180 days.
- **Pick:** top 5 by score (ties by id), weighted by score with seed `sha256(userId:date)`; **only positive scores are drawn** (a zero-score verse in the top 5 would have no reason; none positive → the best one). If the winner has no positive signal to name, the user gets the shared list (`signals.shared = 'noSignals'`).
- **Shared list** (opted out, fewer than 3 local days with any tick, or no signal): the approved verses in a fixed shuffled order (`sha256(id)`), indexed by the day number, so everyone gets the same verse that day and the whole library goes round before a repeat; in a season with at least 7 season verses, only those. `source = SHARED_LIST`, `reason = null`. Adding or approving verses reshuffles the order; saved rows keep their day's verse.
- **Reasons:** only §12.7's templates, filled from `ReasonFacts` (theme ids, book codes, sermon topics, numbers, seasons); no field can hold free text. Added where §12.7 has no line: a theme whose top source is reading → "From your reading in {book}, a word on {label}."; challenge / onboarding / feedback → "A word on {label} for today."; a same-section reading bonus → "… Here's a word from close by."; the waiting moment uses the praying template with "waiting on God". `signals` keeps the facts, weighted terms, the top 5 and the top profile themes (ids and numbers only).
- **Job** (`src/jobs/word-of-the-day.{queue,job}.ts`, in `WorkerModule`): queue `word-of-the-day`, scheduler `word-of-the-day-hourly`, cron `1 * * * *` UTC, 3 attempts a minute apart, the 4.9 pattern: distinct stored zones at 02:xx (`zonesDueAtHour`; at 03:xx on a spring-forward day that skips 02:00, see the review fixes), users paged by id (200), 4 at a time; not suspended, and with a push token or a tick in the last 30 days (others get theirs on request). Approved verses loaded once per run; none → logs a warning and returns `noVerses: true` (no failure). A user that fails is counted and the run throws at the end so BullMQ retries; saved words and claimed pushes make the retry safe. Logs counts only.
- **Morning push** (`wordOfTheDay` kind: push only, channel `reminders`, switch `notifyDailyReminder`, batch key `word:<day>`): queued by the job in one transaction with the `pushQueuedAt` claim, `sendAfter` = **07:00 local for everyone** (`WORD_PUSH_HOUR`; decided 2026-12-16, 06:00 clashed with the app's own 06:00 local reminder); not queued past 12:00 local; not queued without a device or with reminders off (the sender checks the switch again). A word asked for before 02:00 still gets its push from the job. Text: "Your word for today" / "Philippians 4:13 · “I can do all things…”" (text cut at 110 characters), link `/verse-of-the-day`. **Never the reason:** it names prayer themes and would show on a lock screen. `notify` gained an optional `sendAfter`.
- **No run-now route:** the job only handles zones at 02:00 and GET computes on demand, so a staff button would do nothing the next hour won't.
- **Account deletion:** words, feedback and theme scores cascade (already in the every-table test).
- New codes: `WORD_NOT_AVAILABLE` (404, no approved verse), `WORD_DATE_OUT_OF_RANGE` (400).
- **Tests:** unit `theme-profile.spec.ts` (decay, every signal and weight, normalising, skips below zero, top source), `scorer.spec.ts` (every term, best two themes, repeat 90 / 91 / 180 / 181, moments and their order, grace day, tomorrow), `picker.spec.ts` (same seed same verse, only the top 5, weighting, positives only, shared list same for everyone / full rotation / season pool), `reasons.spec.ts` (every template, biggest signal, adversarial prayers full of theme keywords and private details: every reason is a template and neither reason nor signals hold a private word), `compute-word.spec.ts`, `theme-sources.spec.ts` (books, sections, Easter / Advent dates, season edges), `morning-time.spec.ts` (half / quarter-hour zones, DST, 07:00 push hour), `notification-kinds.spec.ts`. E2e `test/word-of-the-day.e2e-spec.ts`: compute and same word again, draft never picked and retired replaced, ten concurrent GETs → one row, opted-out / new / empty users share one verse, date range per user's zone, auth, no private words in reason, signals or logs, feedback (repeat, race, other user's verse, bad kind, raises / lowers the profile), the job in Lagos / Kolkata / Kathmandu / Los Angeles / Tokyo at their own 02:00 with the push at 07:00 local per zone whatever the quiet time, run twice, sending through the push sender with the right text, reminders off / no device / inactive / suspended, a word asked for before the job, paging, logs, the worker schedule, nothing approved (404 and no job failure), account deletion.

### Phase 6 decisions (2026-12-16)

- **Hidden translations:** TPT ("(In Review)" upstream), TOJB2011, WMB and WMBBE are not offered: `HIDDEN_TRANSLATIONS` in `bible.service.ts`, matched on abbreviation in any case, on the list and the chapter route (`404 TRANSLATION_NOT_FOUND`, no chapter fetched).
- **Bible routes require sign-in** (confirmed).
- **No offline downloads of licensed translations:** only the bundled KJV works offline.
- **No Sentry for `BIBLE_UNAVAILABLE`:** `UNREPORTED_CODES` in the error filter; one warning a minute per process with the upstream reason instead.
- **Word-of-the-day push at 07:00 local for everyone** (was 06:00 for a morning quiet time; it clashed with the app's own 06:00 local reminder).
- **The push shows only the reference and text, never the reason** (confirmed).
- **`theme-sources.ts` tables** (books, sermon topics, challenges, tracks → themes) need pastor / editor review before launch.
- **Users inactive for 30 days with no device** get their word only on request (accepted).
- **Suspended users:** a word-of-the-day push queued before a suspension can still go out. Accepted as rare; the push sender doesn't check suspension.
- **Retired verse:** a verse retired between 02:00 and 07:00 can leave the morning push showing the old verse. Accepted.
- **Performance work deferred:** caching the shared-list order once per job run, and an in-process cache of approved verses for `GET /v1/me/word-of-the-day`.
- **Review items A–D done** (see "Phase 6 review fixes" 3–6): one failing translation no longer fails the list (A); the push claim locks the user first (B); verse approve needs the `updatedAt` the reviewer saw (C); a unique clash in `verses:import` prints a clear message (D).

### Phase 6 review fixes (2026-12-16)

1. **Spring-forward days lost the word and the morning push.** The job only matched zones whose local hour was 2, but US, European and most other daylight-saving zones jump from 01:59 to 03:00, so on that day no run ever saw 02:xx: no word computed by the job and no 07:00 push. Now `zonesDueAtHour` / `inLocalHourOrSkipped` (`morning-time.ts`) also take the 03:xx run when the hour before was 01:xx (02:00 skipped). A fall-back day that repeats 02:xx (Europe) still runs twice, harmlessly (saved word, claimed push). Tests: `morning-time.spec.ts` (New York and Berlin spring-forward, every zone due once a day over a year incl. Lord Howe and Chatham), e2e `word-of-the-day.e2e-spec.ts` (New York on 14 March 2027: nothing at 01:01, word at 03:01, push at 07:00 EDT, once).
2. **`verses:import` read devices and pipes without limit.** The 10 MB check used `stat().size`, which is 0 for `/dev/zero` or a FIFO, so the file was then read until memory ran out. Now anything that isn't a regular file is refused (exit 1). Test: e2e `verse-import.e2e-spec.ts` (a directory and `/dev/zero`).
3. **One failing translation failed the whole list (A).** Any non-404 failure on one `/bibles/{id}` (after its retry) made `GET /v1/bible/translations` answer 503. Now that version is left out of this answer only, logged as a warning by id with the upstream reason (never the key; not Sentry), and the answer is `Cache-Control: private, no-store` so the next request tries again. Every version failing, or the list call failing, is still `503 BIBLE_UNAVAILABLE`; an unexpected (non-`AppException`) error still fails the request. Tests: unit `bible.service.spec.ts` (one left out, ttl 0, logged, retried next call; all failing; list failing; unexpected error), e2e `bible.e2e-spec.ts` (one version 500s → 200 without it and `no-store`, not cached, back next call; all versions failing → 503; list failing → 503).
4. **Push claim could deadlock with account deletion (B).** `queuePush` locked the `WordOfTheDay` row, then the sync lock, then the `User` row (through the `PushOutbox` foreign key); deletion locks `User` first, then cascades. Now `queuePush` takes `SELECT id FROM "User" WHERE id = $1 FOR KEY SHARE` first (the `FOR KEY SHARE OF u` pattern of the engagement job); no row → skipped. A user whose word or push fails and who no longer exists is counted `gone` (new `WordMorningResult.gone`), not `failed`, so the run doesn't throw or reach Sentry. Lock order in backend.md §12. Test: e2e `word-of-the-day.e2e-spec.ts` (one user deleted before their word is saved, one between the word and the push claim: `failed 0`, `gone 2`, no push).
5. **Verse approve didn't check what it approved (C).** `POST /v1/admin/verses/:id/approve` now **requires** `expectedUpdatedAt` (the verse's `updatedAt` as the reviewer saw it; required because no admin panel uses the route yet). A different `updatedAt` → `409 VERSE_CHANGED` ("This verse changed since you opened it. Reload and review again."); the update itself filters on that `updatedAt`, so a change landing between the check and the write is refused too. No audit row on a refusal (the interceptor audits successes only). Swagger body and 409 documented; backend.md §19. Tests: unit `admin-verses.dto.spec.ts` (required, ISO only, offset normalised); e2e `admin-content.e2e-spec.ts` (missing → 400, stale after an edit → 409 and still `DRAFT`, unknown → 404, fresh → 200; two approve audit rows only). The route matrix e2e is unchanged (a 400 counts as allowed).
6. **`verses:import` printed a raw unique-constraint error (D).** A verse added (e.g. in the panel) between the plan and the `createMany` gave Prisma's P2002. Now it prints "Verse X was added while importing; nothing was written. Run the import again." (X: the first planned new id that now exists) and exits 1 (a `VerseImportError`). Test: e2e `verse-import.e2e-spec.ts` (a verse inserted on another connection just before `createMany`: the message, the panel's row kept, the draft in the same file unchanged).

### Phase 6 test agent (2026-12-16)

`test/phase6-adversarial.e2e-spec.ts` (112 tests) and unit specs `bible.adversarial.spec.ts`, `word-of-the-day.adversarial.spec.ts`, `verse-import.adversarial.spec.ts`; product code untouched. Bugs are left as failing `BUG: …` tests for the fix agent.

- **Word of the day:** prayers full of theme keywords, emoji, Hebrew / Arabic, `<script>`, template-looking text and ~2,000 characters, written directly and through real sync: the reason is always one of the §12.7 templates (checked against every line they can make), and no private word reaches the answer, word rows, theme scores, outbox, sent push or logs. Same verse across GETs, after the row is lost and from a fresh service; the shared list is the same in every zone. Dates at UTC+14 / UTC−12 / Chatham (:45) / DST days / a junk stored zone, the midnight edge to the millisecond, and malformed `date` values (always 400). Opt-out and opt-in flips. Library changes: a verse retired after its push was queued (accepted), every verse retired, one approved verse, a verse approved mid-day. Feedback: someone else's verse, never-shown verses, ten bad kinds, bad bodies, fifty repeats at once, the rate limit. Twenty GETs and two job runs at once; a retired word replaced by GETs and the job at once. A deleted account, an admin token, a staff member's app session, suspension through the panel (a push queued before still goes: accepted). Push: switch turned off after queueing, the Berlin fall-back day and five overlapping runs (one push), 07:00 local in Kiritimati, UTC−12, Chatham, Eucla, Kathmandu and St John's, a word first asked for at 13:00 (never pushed), every outbox row between 07:00 and 12:00 local and once per user and day. Unit: every IANA zone due on every local day of 2027, 07:00 on DST days, odd zone spellings, shared list independent of load order, push text cuts.
- **Bible:** 19 bad paths (negative, huge, non-numeric ids, encoded slashes, `..`, NUL, chapter 0 / past the end / decimal / leading zero; YouVersion never asked), every book code in three cases, canonical code upstream; Cache-Control: negative max-age, Age > max-age, `no-store` / `private` / `no-cache` with max-age, none, several directives, a 25-digit max-age (capped); nested tags and entities; deny-list spellings; endless list paging; no key (key never logged); no session; 120 a minute then 429. Unit: param fuzzing, TTL parsing, hostile html.
- **Import:** formula text (kept verbatim; there is no CSV export), giant fields, unbalanced quotes, CR / LF / CRLF mixed, NUL, a BOM in cells, duplicate / unknown / `__proto__` headers, 20,000 vs 20,001 rows, unicode digits and look-alike letters, refs past the KJV limits (a verse past a chapter's real end is accepted: as built), a dry run (also with `--allow-partial`) leaving the table byte for byte, re-import over APPROVED / RETIRED written another way, two imports at once.
- **Approve:** the same instant as +14:00, −12:00, +05:45, +00:00 and with microseconds (200); 1 ms stale, 1 ms and a year in the future (409, still DRAFT); bad stamps (400); the same stamp twice; an import update after opening (409); approve racing an edit (never APPROVED with unseen text).

**Bugs found** (failing `BUG:` tests):

1. **Opting out doesn't hide today's personal reason** (6.3, medium; privacy). After `personalWordOptIn` goes false, `GET` returns the saved word with its reason ("Because you've been praying about comfort this week.") for the rest of the day (and tomorrow's, if already computed). Fix: in `get`, when the user is opted out, return `reason: null` (and `source: 'shared'`), or re-pick from the shared list; keep the verse if the same verse all day matters more.
2. **NUL bytes reach Postgres: 500s** (6.2 / 6.3 / 5.3, medium). `POST /v1/me/word-of-the-day/feedback` with `verseId: "JHN.3.16\u0000"` → 500 (and Sentry); `POST /v1/admin/verses` with a NUL in the text → 500; `verses:import` with a NUL in a field passes validation, then the transaction fails with Prisma's raw "Invalid `tx.verse.createMany()` invocation" instead of an invalid row. Fix: refuse `\u0000` in `wordFeedbackSchema.verseId` (e.g. the ref pattern) and in the admin verse `text` / `thought` schemas (the import then lists it as invalid); better, a shared zod string helper that rejects NUL everywhere.
3. **Deny-list checks only the localized abbreviation** (6.1, low). A version with `abbreviation: "TPT"` and `localized_abbreviation: "TPT2020"` is listed and served. Fix: `isOffered` hides a version when either abbreviation is in `HIDDEN_TRANSLATIONS`.
4. **A repeating list page lists a version several times** (6.1, low). With a `next_page_token` that loops, `listBibles` collects five copies of each id, so `/bible/translations` shows BSB five times. Fix: de-duplicate ids in `listBibles` (and stop when a token repeats).
5. **Cache-Control edge cases keep answers too long** (6.1, low; licence). A negative `Age` adds to the lifetime (`max-age=60`, `Age: -100000` → 100,060 s); an `Age` too big for a number reads as 0 (full max-age); `max-age=3600, s-maxage=60` keeps 3,600 s although `s-maxage` governs shared caches like ours. Fix: accept `Age` only as a non-negative integer (else treat as expired), and prefer `s-maxage` wherever it appears.
6. **Passage html → text leaks markup** (6.1, low; upstream is trusted). `<script>` / `<style>` bodies, the tail of a tag with `>` in an attribute, a comment holding `>`, and an unclosed final tag end up in verse text; `&#xD800;` gives a lone surrogate; a NUL in the html fakes a verse split (NUL is the internal marker); 50,000 `<a` without `>` takes ~9 s (quadratic `<[^>]*>`). Fix: drop `script` / `style` / comments first, match tags with quoted attributes (`<(?:[^>"']|"[^"]*"|'[^']*')*>`), drop a trailing unclosed tag, strip NULs before marking, refuse surrogate code points in `decodeEntities`, and cap the html length.
7. **Push text can split an emoji** (6.3, low). `shortVerseText` cuts at 110 UTF-16 units; text without spaces and with astral characters ends in a lone surrogate. Fix: cut by code points (`Array.from`) or step back off a high surrogate.
8. **Antarctica/Troll gets no word on its spring-forward day** (6.3, very low). It jumps 01:00 → 03:00, so neither the 02:xx rule nor the "03:xx after 01:xx" rule matches (27 Mar 2027). Fix: in `inLocalHourOrSkipped`, treat "the previous run's local hour was below `hour` and this one is above" as due.

**Not bugs** (passing tests document them): `?date[]=` / `?date[a]=` are other keys and are ignored; a verse past a chapter's real end imports (only the 176 maximum is checked); formula-looking text is stored as is; a word computed before a retirement keeps the old verse in its push; a push queued before a suspension still goes.

### Phase 6 fixes — done (2026-12-16)

All eight test-agent bugs fixed in the code; their tests are renamed `Fixed: …`. No migration.

1. **Opt-out hides the personal reason** (`word-of-the-day.service.ts` `ensure`). Opted out with a saved `PERSONAL` word: for today or earlier the verse is kept but the row is rewritten `reason = null`, `source = SHARED_LIST`, signals `{ shared: 'optedOut', keptVerse: true }`, and theme scores are deleted (`unpersonalise`); for a future day (tomorrow, fetched ahead) the row is re-picked from the shared list in place, like the "no longer APPROVED" path. The job calls the same `ensure`, so it respects opt-out; the push never held the reason (ref and text only). Tests: e2e `phase6-adversarial` (today keeps verse, row and scores scrubbed; tomorrow replaced by the shared verse; the job on an opted-out user, push without reason). backend.md §12.1, handoff §4.14.
2. **NUL refused** (`src/common/utils/no-nul.ts`: `safeString()`, `containsNul`). `safeString()` in the word feedback `verseId` and every admin verse string (`ref`, `text`, `thought`, `reviewedBy`, list `book`), so `verses:import` lists such rows as invalid. `ZodValidationPipe` refuses a NUL anywhere in what it validates; a global `NoNulPipe` (`APP_PIPE`) covers every query and route param, including unvalidated `@Param` strings (e.g. `/admin/verses/:id`); admin cursors check the decoded value. **Exception:** `POST /sync/push` (`allowNul`): changes are checked one by one, and encrypted text with a NUL is a tested, valid case (phase 3); a global body check would let one bad change block a phone's outbox. All `400 VALIDATION_FAILED` with "Text can’t contain a NUL character (\u0000)." Bible params were already strict; the import ref fails its own parser. Tests: unit `no-nul.spec.ts`, `no-nul.pipe.spec.ts`, `zod-validation.pipe.spec.ts`, `admin-verses.dto.spec.ts`, `verse-import.adversarial.spec.ts`; e2e feedback, admin create, import, and a raw param / query / patch body. **Open:** sync push change schemas could use `safeString()` for plaintext fields (ids, dates) so such a change is refused rather than failing in Postgres.
3. **Deny-list checks both abbreviations** (`bible.service.ts`): `VersionInfo.abbreviations` keeps `abbreviation` and `localized_abbreviation`; hidden if either is listed (trimmed, any case). Older cache entries without the field still check the shown one (they expire within a day). Test: e2e TPT → TPT2020.
4. **List paging** (`youversion.provider.ts` `listBibles`): ids de-duplicated, stops when a `next_page_token` repeats (warning), still at most 5 pages. Tests: unit provider spec, e2e endless token.
5. **`cacheTtlSeconds`**: `s-maxage` wins wherever it appears (Redis is a shared cache); `Age` counts only as a non-negative safe integer, anything else (negative, junk, too large) is expired → 0. Caps and `no-store` / `no-cache` / `private` unchanged. Two existing tests pinned junk `Age` as ignored (`'junk'` → 100, `'garbage'` → 60); per the decision they now expect 0. Tests: `bible.adversarial.spec.ts`, `youversion.provider.spec.ts`.
6. **Passage html** (`passage-html.ts`, rewritten as a linear tokenizer): comments, `script` / `style` bodies dropped first; tags end at a `>` outside quotes; an unclosed trailing tag (or comment / quote) drops the rest; NULs stripped and no internal marker any more (verses are built while walking); surrogate code points in numeric entities are left as written; html over 1 MB (`MAX_PASSAGE_HTML_LENGTH`) is `503 BIBLE_UNAVAILABLE`. 50,000 `<a` parse in milliseconds. Tests: `bible.adversarial.spec.ts`, provider spec (1 MB cap); the existing `passage-html.spec.ts` unchanged and passing.
7. **Push text cut** (`notification-kinds.ts` `shortVerseText`): steps back off a high surrogate at the cut, so an emoji is never split. Test: `word-of-the-day.adversarial.spec.ts`.
8. **Skipped 02:00 by two hours** (`morning-time.ts` `inLocalHourOrSkipped`): also due when the previous run's local hour was below 2 and this one's is above (Antarctica/Troll 01:00 → 03:00). Every IANA zone due on every local day of 2027; the year scan (now with Troll) still finds each zone once a day, twice only on a fall-back day (harmless). Tests: `word-of-the-day.adversarial.spec.ts`, `morning-time.spec.ts`.

### 6.4 Hardening — needs: everything above

- Full e2e pass; load test of sync push / pull; security review; database backups and a restore test; alerts (error rate, queue backlog, failed sync runs); production deploy and a short runbook.

**As built** (fix pass, 2026-12-21; no migration). The status of each finding is in `docs/security-review.md`, and deployment steps are in `docs/runbook-notes.md`.

**Security fixes**
- **H1 listen host:**
  - `HOST` (default `127.0.0.1` in production, `0.0.0.0` elsewhere), with a warning if production isn't on loopback.
  - `trust proxy 1` kept.
- **H2 stores:**
  - `docker-compose.yml` ports bound to `127.0.0.1`. Run `docker compose up -d` to apply.
  - Production refuses a Redis URL without a password and Postgres password `lamba`.
- **H3 idempotency:**
  - Replies over 8 KB are stored as status plus hash only; a replay answers with `Idempotent-Body: omitted` and `data: null`.
  - 500 records per user per 24 h, then `429 RATE_LIMITED`.
  - Amen and pray limited to 60 an hour each.
- **M1 sign-in limits:**
  - IPv6 grouped by `/64` in the global limiter and the sign-in lockout (`src/common/utils/ip-bucket.ts`).
  - 20 failures an hour per email, then `429`.
- **M2 invite codes:** `LAMBA-XXXX-XXXX` (8 characters); 4-character codes still accepted.
- **M3 environment:**
  - `NODE_ENV` required.
  - Production refuses the CI and example secrets.
  - Swagger off in production.
- **M4 sync caps:** 3,000 prayer points and 10,000 sessions per user; over the cap, a new row is rejected `SYNC_LIMIT_REACHED`.
- **M5 public routes:**
  - Sermon list cached 60 s per process; sermon routes limited to 600 a minute per IP.
  - Health cached 5 s, 60 a minute per IP.
- **Low findings:**
  - L2: legacy AAD removed.
  - L4: Prisma errors redacted in logs and Sentry.
  - L5: invite codes masked in logs.
  - L8: `409 TESTIMONY_LOCKED`.
  - L10: listed translation ids only, and 404s cached 10 min.
  - L11: CI permissions and pinned actions.

**Speed and reliability fixes**
- Pool size: `DATABASE_POOL_MAX` (API 15) and `WORKER_DATABASE_POOL_MAX` (8), with `DATABASE_CONNECT_TIMEOUT_MS` (10 s).
- **Busy answers:** pool, connection and transaction-start failures answer `503 SERVER_BUSY` with `Retry-After: 3`.
- **Sync lock wait:** the user's sync lock waits at most 5 s (`lock_timeout`), then answers `503 SERVER_BUSY`.
- **Caches:**
  - per-zone `Intl.DateTimeFormat` cache in `dates.ts`;
  - approved-verse cache of 60 s, checked against a count plus latest `updatedAt` so database edits show at once.
- **Word picker:** top 5 without a full sort (`topVerses`).

**Not done:** push batching; L1, L3, L6, L9 (later); L7 (accepted for now).

**Tests changed:**
- Phase 1 health is now rate-limited.
- The crypto legacy-AAD tests now expect refusal.
- The invite code patterns expect 8 characters.
- The idempotency mock argument indexes moved.
- Env spec fixtures gained `NODE_ENV` and production store values.
- The sermon e2e suites reset the list cache.
- "Hidden outside the sync" now expects the change after the cache ends.

New suite: `test/hardening.e2e-spec.ts`.

---

## Later — Church portal

backend.md §20. Planned after launch, as its own phase with the same block structure.

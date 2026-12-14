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
| Q6  | **The 7 challenges** and ~~the reading plans to seed~~ (plans **answered** in 3.4a: copied from the app's `src/data/reading-plans.json` to `prisma/data/reading-plans.json`, seeded by `prisma/seed.ts`)           | 4.1, 3.4           |

### Schema additions this plan needs

Found while planning; each is added by the block that needs it:

| Field                                                       | Block | Why                                                                              |
| ----------------------------------------------------------- | ----- | -------------------------------------------------------------------------------- |
| `User.localImportAt DateTime?`                              | 3.5   | Lets the one-time upload of existing local data skip the 3-day date window, once |
| `User.suspendedAt DateTime?`                                | 5.4   | "Suspend user" moderation action                                                 |
| `User.totpSecretEnc Bytes?`, `User.totpEnabledAt DateTime?` | 5.2   | Staff two-factor sign-in                                                         |
| `Testimony.hiddenAt`, `CircleRequest.hiddenAt`              | 5.5   | Auto-hide at 3 open reports                                                      |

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

### 4.0 Idempotency keys — needs: 1.1

**Build**

- `IdempotencyInterceptor` + `@Idempotent()` decorator: `Idempotency-Key` header stored in Redis for 24 h with the first response (status + body), scoped to the user and route. A second request with the same key returns the stored response; one still in progress returns 409.

**Done when**

- E2e: the same key twice creates one thing and returns the same response.

### 4.1 Challenges — needs: 1.1

- Seed the 7 challenges (Q6). `GET /v1/challenges`.

### 4.1a Reading plans from the server — needs: 3.4a

User decision: the backend owns the reading plans. The app loads them from the API instead of its bundled `src/data/reading-plans.json`; staff edit them later in the admin panel (5.3). For now only the default plans exist, seeded from here.

- Extend `ReadingPlan` (migration) to hold the app's full plan shape: `title`, `icon`, `color`, `tone`, `summary`, `description`, `minutes`, `tag`, `challenge`, `days[]`, plus `sortOrder`, `hidden`, `updatedAt`. Match the field names in `lamb-app/src/data/reading-plans.json` exactly.
- Seed the defaults from `prisma/data/reading-plans.json` (refresh it from the app's file). The seed **upserts** (today it uses `update: {}`, so edits never apply).
- `GET /v1/plans`: public, the app's shape, hidden plans left out, sorted, ETag + `Cache-Control` like `/sermons`. A plan that has progress can be hidden but never deleted.
- `planProgress` keeps checking the plan exists (`UNKNOWN_PLAN`); a hidden plan still accepts progress from people already on it.
- Handoff: the app fetches `/plans` (cache it; the bundled file stays only as the offline fallback for first launch). Remove open question 12.

**Done when**

- E2e: `/plans` returns the seeded plans in the app's shape (compare field-for-field with the app's JSON); a 304 on a matching ETag; a hidden plan is left out but progress on it still syncs; the seed run twice changes nothing and applies an edited title.

### 4.2 Push tokens — needs: 2.3

- `POST /me/push-token` `{ token, platform }` (replaces this device's old token), `DELETE /me/push-token`.
- Global switches stay in `Preferences` (synced). Per-circle switches: `PATCH /circles/:id/me/notifications`.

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

### 4.4 Circles — needs: 2.3, 4.0, 4.1

- `POST /circles` (idempotent), `GET /circles`, `GET /circles/:id`, `PATCH /circles/:id`, `DELETE /circles/:id` (owner).
- Max 12 members; 2 for partner circles. `CircleMemberGuard`, `CircleOwnerGuard` (owner or admin where backend.md §8 says so).

### 4.5 Invites and members — needs: 4.4

- `POST /circles/:id/invite` (new code, old one revoked), `GET /invites/:code`, `POST /invites/:code/accept` `{ role }`.
- Codes per backend.md §8; case-insensitive; 7-day expiry. Joining checks the limit in a serializable transaction.
- Rate limits: 10/hour per user and 30/hour per IP on look-up and accept.
- Members: change role / badge, remove, leave; ownership passes to the oldest admin, then oldest member; empty circle deleted.
- Account deletion (2.7) now hands circles over.

**Done when**

- E2e: two people racing for the last seat → exactly one gets in; unknown / expired / revoked → `INVITE_INVALID`; full → `CIRCLE_FULL`.

### 4.6 Boards — needs: 3.4b, 4.5

- `board.service.ts`: one query for all members; done today from `DayTrack` for the challenge's track on each member's own local day; covered if a `GapCover` exists; shared circle streak.
- `counting-rules.ts` per backend.md §5. Cached 60 s per circle; cleared when a member's `DayTrack` or a `GapCover` changes (hook in the sync appliers).
- Returns nothing else about members.

**Done when**

- E2e: members in different time zones; supporters not counted; cache cleared after a push.

### 4.7 Nudges and stand in the gap — needs: 4.3, 4.6

- `POST /circles/:id/nudges` `{ memberId }`: 1 per sender, person, circle, day.
- `POST /circles/:id/gaps` `{ memberId, sessionId }`: finished session by the caller from today; one session covers once; one cover per member per day; weekly limit in a serializable transaction. Codes `SESSION_NOT_FINISHED`, `GAP_LIMIT_REACHED`.
- Both notify through 4.3.

### 4.8 Testimonies and requests — needs: 4.3, 4.5

- Testimony wall: create / update (same `pointId` updates), delete, Amen (idempotent). Text encrypted with the author's key.
- Circle requests: create (max 200 characters, encrypted), answer, delete, "I prayed for this" once a day per member (never ticks Prayer).
- Cursor pagination on both lists.

### 4.9 Circle evening job — needs: 4.3, 4.6

- Hourly; members whose local time is 20:00 and who allow it get "3 of 5 done, your turn". Not sent to members already done.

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

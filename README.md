# Lamba API

Backend for **Lamba**, a devotional app that helps people grow in the Word one day at a time. Users pick what they want to grow in (Bible, prayer, sermons), keep a daily streak with Lamb the mascot, and can do it together in small, invite-only **Circles**.

This repo is the API only. The mobile app lives in `lamb-app` (React Native + Expo). The admin panel (for Lamba staff now, churches later) will live in `lamba-admin` (Next.js) and uses this API under `/v1/admin` and `/v1/org`. What the app expects from this API (data shapes, endpoints, counting rules) is written down in the app repo's backend handoff doc. **If this API returns the same fields, the app's screens don't need to change.**

How we build it (data model, sync, streaks, auth, privacy, circles, push, the word-of-the-day algorithm, jobs) is in [`docs/backend.md`](docs/backend.md). Read it before changing any of those.

---

## Stack

| Area                      | Choice                                                                                                                       |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Framework                 | NestJS (TypeScript, strict)                                                                                                  |
| Database                  | PostgreSQL + Prisma 7 (`@prisma/adapter-pg`)                                                                                 |
| Cache / sessions / queues | Redis (`ioredis`) + BullMQ                                                                                                   |
| Auth                      | Email + password (`bcrypt`), Google, Apple. Redis-backed sessions, 15-min access JWT (`jose`), opaque rotating refresh token |
| Validation                | Zod (`zod-validation.pipe.ts`)                                                                                               |
| Email                     | Resend                                                                                                                       |
| Push notifications        | Expo push service (plain `fetch`, no SDK)                                                                                    |
| Sermons                   | YouTube Data API v3 (CCI playlist sync)                                                                                      |
| Bible                     | Bundled KJV in the app; other translations from the YouVersion Platform API through this server                              |
| HTTP client               | axios                                                                                                                        |
| API docs                  | `@nestjs/swagger`                                                                                                            |
| Monitoring                | Sentry                                                                                                                       |
| Package manager           | npm                                                                                                                          |

---

## Auth model (same as Tendero, adapted for mobile)

- **Sign-in methods** — email + password, Google, Apple. Google and Apple ID tokens are verified on the server; a user can have several linked sign-in methods on one account.
- **Access token** — 15-minute JWT. Carries only `sub` (user id), `sid` (session id) and `jti`. Sent as `Authorization: Bearer <token>` (no cookies: the app keeps tokens in secure storage).
- **Session** — `lamba:session:{sid}` in Redis is the source of truth (email verified, device). Checked on every request, so sign-out applies immediately. **30-day sliding TTL**, extended at most once an hour.
- **Refresh token** — opaque random string (not a JWT). Only its SHA-256 is stored, under `lamba:refresh:{hash}`. Spent once with `GETDEL` and rotated on every refresh. Replaying a used token kills the session.
- **Sign out everywhere** — `lamba:user-sessions:{userId}` set of session ids.
- **Suspended accounts** (block 5.4) — staff can suspend a user: every session ends at once, and sign-in (email, Google, Apple), refresh and staff sign-in answer `403 ACCOUNT_SUSPENDED` until staff lift it.
- **Staff (admin panel)** — same password, then a TOTP code (two-factor is required; set up on first sign-in). 12-hour staff sessions with their own token audience: app tokens don't work on `/v1/admin/*` and staff tokens don't work anywhere else. Staff role checked against the database on every admin request. See backend.md §19.
- **Email verification does not block** using the app.
- **Forgot password** always returns success, so it never reveals which emails exist.
- Error messages are shown to users as they are: return plain, friendly text in `message` (`Wrong email or password`, `Email already in use`).

---

## Folder structure

```
lamba-api
├── prisma/
│   ├── schema.prisma
│   ├── seed.ts                       challenges, reading plans (upserted from data/; rows staff edited are kept), app status
│   ├── data/                         reading-plans.json, challenges.json (copies of the app's files)
│   └── migrations/
├── docs/
│   └── backend.md                    how we build it: decisions, data model, sync, jobs
├── test/
└── src/
    ├── main.ts
    ├── app.module.ts
    ├── instrument.ts                 Sentry
    ├── types/                        domain types shared across the app (import from 'types')
    │   ├── index.ts
    │   ├── user.types.ts
    │   ├── auth.types.ts
    │   ├── sermon.types.ts           Sermon (same shape as the app's src/lib/sermons.ts)
    │   ├── bible.types.ts            USFM book codes, verse refs
    │   ├── sync.types.ts             change types for push/pull
    │   └── circle.types.ts           Circle, CircleRequest, Testimony, Challenge
    ├── common/                       cross-cutting plumbing
    │   ├── constants/                constants.config.ts, messages.config.ts
    │   ├── decorators/               current-user, public
    │   ├── filters/                  http-exception.filter.ts
    │   ├── guards/                   session (circle guards are in modules/circles/guards)
    │   ├── interceptors/             response.interceptor.ts
    │   ├── pipes/                    zod-validation
    │   ├── throttle/                 Redis-backed rate limiting
    │   ├── types/                    request.ts, session-payload.ts
    │   ├── crypto/                   AES-256-GCM, per-user data keys
    │   ├── idempotency/              @Idempotent() + IdempotencyInterceptor (Idempotency-Key)
    │   └── utils/                    password, token, dates (local "YYYY-MM-DD" days), usfm
    ├── config/                       env.validation.ts, logger.config.ts
    ├── prisma/                       prisma.module.ts, prisma.service.ts
    ├── redis/                        redis.module.ts, redis.service.ts
    ├── mail/
    │   ├── mail.module.ts
    │   ├── mail.service.ts           the only file that talks to Resend
    │   └── templates/                welcome, verify-email, reset-password, password-changed,
    │                                 email-changed, account-deleted
    ├── jobs/                         BullMQ queues and schedules
    │   ├── sermon-sync.job.ts        weekly (admin can run it now)
    │   ├── push.queue.ts / push.job.ts  sends PushOutbox rows every 5 s, reads Expo receipts every 5 min
    │   ├── word-of-the-day.queue.ts / .job.ts  hourly (minute 1 UTC), users at local 02:00; the work is in modules/word-of-the-day
    │   ├── circle-evening.queue.ts / .job.ts  hourly (minute 1 UTC); the work is in modules/circles/evening
    │   ├── engagement.queue.ts / .job.ts / .cli.ts  daily 03:00 WAT; the work is in modules/engagement
    │   ├── campaign-sender.queue.ts / .job.ts  every 10 s (+ "send now"); the work is in modules/campaigns (5.6)
    │   └── cleanup.job.ts            old tombstones, email tokens, push outbox rows and dead invite codes (30 days)
    └── modules/
        ├── auth/
        │   ├── auth.controller.ts    sign-up, sign-in, sign-out, refresh
        │   ├── auth.service.ts
        │   ├── google-auth.service.ts
        │   ├── apple-auth.service.ts
        │   ├── email-verification.service.ts
        │   ├── password-reset.service.ts
        │   ├── auth.mapper.ts
        │   ├── dto/
        │   └── session/              session, token (JWT), refresh-token
        ├── users/
        │   ├── me.controller.ts      GET/PATCH /me, password, delete account
        │   ├── account.service.ts
        │   ├── account-deletion.service.ts
        │   └── dto/
        ├── sync/                     the user's data across phones (rows, not blobs)
        │   ├── sync.controller.ts    POST /sync/push, GET /sync/pull?since=<rev>
        │   ├── sync.service.ts
        │   ├── appliers/             one per row type: day-track, highlight, prayer-point…
        │   ├── streak.ts             streak + grace rules (same cases as the app)
        │   ├── date-rules.ts         local-day checks (no future, max 3 days back)
        │   └── dto/                  one Zod schema per change type
        ├── sermons/
        │   ├── sermons.controller.ts GET /sermons (ETag), GET /sermons/today
        │   ├── sermons.service.ts
        │   ├── youtube.provider.ts   the only file that talks to YouTube
        │   ├── title-cleaner.ts      title case, preacher, series, "Part N"
        │   └── topic-guesser.ts      keyword topics; admin can override
        ├── bible/
        │   ├── bible.controller.ts   translations, chapters (later)
        │   ├── bible.service.ts      caches in Redis to stay under rate limits
        │   └── youversion.provider.ts    the only file that talks to YouVersion
        ├── circles/
        │   ├── circles.controller.ts     list, detail, create, update, delete; renew code; members' role / badge, remove, leave
        │   ├── invites.controller.ts     look up code, accept
        │   ├── circle-members.service.ts invites and members (4.5)
        │   ├── circle-membership.ts      locks, leaving and ownership handover (also used by account deletion)
        │   ├── invite-code.ts            LAMBA-XXXX codes: make, normalise, issue, revoke
        │   ├── help/                     nudges and stand in the gap (4.7)
        │   ├── testimonies/              testimony wall, Amen (4.8)
        │   ├── requests/                 circle prayer requests, answer, "I prayed for this" (4.8)
        │   ├── shared-text.ts            encryption contexts, author keys, cursor pages for both
        │   ├── circle-wall.service.ts    the newest testimonies and requests in GET /circles/:id
        │   ├── circles.service.ts
        │   ├── board/board.service.ts    who is done today, the shared streak (one query, 60 s Redis cache)
        │   ├── board/counting-rules.ts   who gets credit, each member's own day, the circle streak
        │   ├── evening/                  the 23:00 "3 of 5 done, your turn" push (zones at 23:xx, Redis claim per member and day)
        │   ├── guards/                   circle-member (404 to outsiders), circle-owner (owner / admin)
        │   └── dto/
        ├── challenges/               GET /challenges (seeded list, ETag)
        ├── plans/                    GET /plans (reading plans, seeded, ETag), GET /plans/mine
        ├── notifications/
        │   ├── push-token.controller.ts  POST/DELETE /me/push-token
        │   ├── inbox.controller.ts       GET /me/inbox (cursor pages)
        │   ├── notification-kinds.ts     every kind: texts, switches, batching
        │   ├── notifications.service.ts  notify(tx, …): inbox items + outbox rows in the caller's transaction
        │   ├── push-sender.service.ts    the worker's sender: claim, switches, retries, receipts
        │   └── expo-push.provider.ts     the only file that talks to Expo push
        ├── word-of-the-day/
        │   ├── word-of-the-day.controller.ts  GET /me/word-of-the-day, POST …/feedback
        │   ├── word-of-the-day.service.ts     loads signals, saves the day's word (UserThemeScore too)
        │   ├── word-morning.service.ts        the hourly job: words at 02:00 local, morning push
        │   ├── theme-profile.ts      signals → theme scores (7-day half-life)
        │   ├── scorer.ts             scores verses (themes, reading, season, moment, repeat)
        │   ├── picker.ts             seeded pick from the top 5; the shared daily list
        │   ├── reasons.ts            the "why this verse" line
        │   ├── theme-sources.ts      book / sermon topic / challenge → themes, sections, seasons
        │   └── theme-classifier.ts   prayer point → themes, at save time
        ├── app-status/               GET /app-status (no auth)
        ├── reports/                  POST /reports from the app; admin/: /v1/admin/reports list, detail, act, dismiss (5.5)
        │   ├── reports.service.ts        who may report what, one open report per person and item, auto-hide at 3
        │   ├── report-rules.ts           target types, the per-item advisory lock, limits
        │   └── admin/                    AdminReportsController / AdminReportsService (moderators)
        ├── engagement/               UserEngagement per user: last active, segment, streak (rules in engagement-rules.ts)
        ├── campaigns/                CampaignSenderService: starts due staff campaigns, writes recipients, sends with opt-outs (5.6)
        ├── admin/                    Lamba staff panel, /v1/admin/*
        │   ├── overview/                 GET /admin/overview (any staff; cached 10 min; staff not counted) (5.6)
        │   ├── users/                    search, detail, sign out everywhere, suspend / unsuspend, delete, staff roles (5.4)
        │   ├── circles/                  search, detail, close, transfer, remove members (5.4; writes in circles/staff-actions.ts)
        │   ├── content/                  block 5.3 (AdminContentModule; content editors, app status super admins)
        │   │   ├── sermons/                  list, edit topic / preacher / series / hidden (kept by the sync), sync runs, run now, today's sermon
        │   │   ├── challenges/               create, edit, feature
        │   │   ├── plans/                    create, edit, reorder, hide / unhide, delete (never one with progress)
        │   │   ├── verses/                   verse library: list, create, edit, approve, stats
        │   │   │   └── import/                   npm run verses:import: CSV → DRAFT verses (6.2)
        │   │   ├── settings/                 app status (GET any staff, PUT super admin)
        │   │   ├── engagement/               POST /admin/engagement/run (super admin)
        │   │   └── admin-page.ts, run-now.ts cursor pages; fixed-id "run now" jobs
        │   ├── campaigns/                staff campaigns: drafts, audience preview, schedule, send, cancel, stats (5.6; campaign-rules.ts)
        │   ├── auth/                     staff sign-in + TOTP (totp.ts: RFC 6238), sign-out, GET /admin/me (5.2)
        │   ├── audit/                    AuditInterceptor, AuditService, @Audit / @AuditView / @NoAudit (5.2); GET /admin/audit, audit-meta.ts (Phase 5 fixes)
        │   ├── guards/                   AdminGuard (global), @Staff(...) / @AnyStaff(), @CurrentStaff() (5.2)
        │   └── staff/                    npm run admin:create (5.2)
        └── orgs/                     church portal, /v1/org/:orgId/* (planned)
            ├── org.controller.ts         sign-up, settings, campuses, admins
            ├── members.controller.ts     list, filters, CSV export
            ├── outreach.controller.ts    campaigns to segments
            ├── org-challenges.controller.ts
            ├── join.controller.ts        app side: join with code, accept invite, leave
            └── guards/                   org-admin guard (every query scoped by orgId)
```

### Conventions

- One feature = one folder in `src/modules/` with `<name>.module.ts`, `.controller.ts`, `.service.ts`, plus `dto/` and a mapper where needed.
- Infrastructure (`prisma`, `redis`, `mail`, `config`, `jobs`) lives at the `src/` root.
- Domain types go in `src/types/`; request/session plumbing goes in `src/common/types/`.
- Enums are `const` objects + a union type (`TRACK.BIBLE` / `Track`), so they work in Zod and match Prisma enums.
- **Response shapes match the app's TypeScript types.** Change a shape only together with the app.
- **Books are USFM codes only** (`GEN`, `JHN`, `1CO`). A verse is `{ book, chapter, verse }`.
- **Days are the user's local calendar day** as `"YYYY-MM-DD"`. Times are ISO strings in UTC.
- **Sermon IDs are YouTube video IDs and never change.** Videos that leave the playlist are soft-deleted.
- Third-party services sit behind one file each (`youtube.provider.ts`, `youversion.provider.ts`, `expo-push.provider.ts`, `mail.service.ts`) so they can be swapped.
- Controllers stay thin: validate (Zod) → call service → return. Responses are wrapped by `ResponseInterceptor`, errors by `HttpExceptionFilter`.
- Circles only ever see a member's done / not yet. Never return someone's prayer points, journal or notes to anyone else.
- **User data is rows, not blobs.** Rows the phone creates use an id made on the phone (prayer point and session ids are unique per user); deletes set `deletedAt` (and the server's `tombstonedAt`); every synced row has a `rev`.
- Paths are versioned (`/v1/...`). Errors are `{ error: { code, message } }`; `message` is shown to users as it is.
- Actions that create something take an `Idempotency-Key` header: mark the route `@Idempotent()` (signed-in routes only; the header is required unless `@Idempotent({ required: false })`).

---

## Build phases

Each phase ends with a working, testable API on staging that the app can switch to.

Every phase is split into **blocks**, and each block is one feature. Each block lists what it **needs**, and blocks are stacked in build order: the ones that need nothing in their phase come first, and each later block only builds on the blocks above it. Blocks with the same needs don't depend on each other and can be built in parallel.

### Phase 1 — Foundation and sermons

Goal: the app loads the full CCI sermon list from the server instead of the bundled file.

**1.1 Project setup** — needs: nothing

- [x] Env validation, logger, Sentry
- [x] Prisma + Postgres, Redis
- [x] Zod pipe, exception filter, response interceptor, helmet, rate limiting, Swagger
- [x] BullMQ worker process (`npm run start:worker`)

**1.2 App status** — needs: 1.1

- [x] `GET /app-status` (served even during maintenance; static fallback)

**1.3 Sermons** — needs: 1.1

- [x] Sermon sync job (weekly): YouTube playlist → upsert by video ID, clean titles, series and parts, topic guessing, skip private/deleted/Shorts, flag non-embeddable, soft delete removed videos
- [x] `GET /sermons` with ETag, newest first; optional `GET /sermons/today`

### Phase 2 — Accounts

Goal: a user can sign up, sign in on any phone and manage their account.

**2.1 Crypto and security helpers** — needs: 1.1

- [x] Password hashing (`bcrypt`), token helpers
- [x] AES-256-GCM with per-user data keys (used by Apple tokens here and all user text in Phase 3)

**2.2 Email** — needs: 1.1

- [x] Mail service (Resend) and templates: welcome, verify, reset, password changed, email changed, account deleted

**2.3 Sessions and email sign-in** — needs: 2.1

- [x] Sign up with email + password, sign in, sign out, refresh (5 failed attempts → 15 min pause)
- [x] Session guard, Redis sessions, refresh-token rotation

**2.4 Email verification and password reset** — needs: 2.2, 2.3

- [x] Email verification (non-blocking, resend)
- [x] Forgot / reset password (1h link opened as a deep link, no account enumeration)

**2.5 Google and Apple sign-in** — needs: 2.3

- [x] Google and Apple sign-in, linking to an existing account with the same verified email

**2.6 Account** — needs: 2.4

- [x] `GET /me`, `PATCH /me` (name, email, campus; changing email needs the current password or a fresh Google / Apple sign-in, then re-verifies), change password

**2.7 Delete account** — needs: 2.5, 2.6

- [x] Password confirmation (or fresh Google/Apple sign-in), revoke Apple, remove all the user's data

### Phase 3 — Sync user data

Goal: a user keeps their streak, notes and highlights after a reinstall or on a new phone, and two phones never overwrite each other.

**3.1 Day and streak rules** — needs: nothing (pure functions)

- [x] Date checks: no future days (1 day leeway for travel), at most 3 days back
- [x] Streak and grace rules, tested with the same cases as the app

**3.2 Theme classifier** — needs: nothing (pure functions)

- [x] Prayer point → themes by keyword list, worked out at save time

**3.3 Synced tables** — needs: 1.1

- [x] `rev` sequence + triggers on every synced table, `deletedAt` tombstones
- [x] Daily cleanup job: tombstones stored more than 90 days ago (server time), with a per-user resync signal for phones that missed them; expired email tokens

**3.4 Push and pull** — needs: 2.1, 2.3, 3.1, 3.2, 3.3

- [x] `POST /sync/push` and `GET /sync/pull?since=<rev>`: framework and plain types (done days, grace days, chapters, position, highlights, bookmarks, sermon progress, plans, milestones, inbox read / dismiss, preferences) — 3.4a
- [x] Private types: prayer points (with verses and themes) and sessions (a finished one ticks Prayer), sermon notes — 3.4b
- [x] Merging rules per type (add-only, or latest `updatedAt` per row)
- [x] Encryption of all user-written text (per-user data keys) — 3.4b

**3.5 First sign-in upload** — needs: 3.4

- [x] One-time upload of existing local data on first sign-in (`X-Sync-Import: initial`: no 3-day limit for an hour, once per user, within 30 days of sign-up)
- [x] Phase 3 fixes after review: far-future times refused (`CLOCK_AHEAD`), per-user prayer ids, unreadable verses dropped, token checked before the 2 MB parser, `KEY_UNAVAILABLE`, classifier exclusions (docs/build-plan.md)

### Phase 4 — Circles and push

Goal: Circles work between real people, with notifications.

**4.0a Leaving a plan syncs** — needs: 3.4a

- [x] `planProgress` delete (tombstone like highlights), purged by the cleanup job with the resync signal

**4.1 Challenges** — needs: 1.1

- [x] Challenges list (`GET /challenges`, the app's 7 challenges, seeded from `prisma/data/challenges.json`, ETag)

**4.1a Reading plans from the server** — needs: 3.4a

- [x] `GET /plans` (the app's full plan shape, hidden plans left out, ETag); the seed upserts plans and challenges
- [x] `GET /plans/mine` (signed in): the plans the caller is on, hidden ones included (Phase 4 review)

**4.0 Idempotency keys** — needs: 1.1

- [x] `@Idempotent()` + `IdempotencyInterceptor`: first response kept 24 h per user and route, replayed for the same key; 409 `REQUEST_IN_PROGRESS`, 422 `IDEMPOTENCY_KEY_REUSED`, 400 `IDEMPOTENCY_KEY_INVALID`; errors not kept; 503 if Redis is down

**4.2 Push tokens and settings** — needs: 2.3

- [x] `POST` / `DELETE /me/push-token` (one token per signed-in session, moves between users, removed at sign-out)
- [x] Per-circle switches `PATCH /circles/:id/me/notifications` (built in 4.4)

**4.3 Outbox, push worker and inbox** — needs: 4.2

- [x] Outbox + worker sending every push event in the handoff doc through Expo, batching "prayed for your request"
- [x] `GET /me/inbox`; milestone badges made on the server so inbox read / dismiss syncs

**4.4 Circles** — needs: 2.3, 4.1

- [x] Create (`@Idempotent()`), list, detail, rename / change challenge (owner or admin), delete (owner only); max 12 members, 2 for partner circles; `CircleMemberGuard` / `CircleOwnerGuard`; at most 20 circles a person

**4.5 Invites and members** — needs: 4.4

- [x] Invites: `LAMBA-XXXX` codes, 7-day expiry, new code on request (owner or admin), look up before joining, accept with role (`@Idempotent()`); seat limit and the 20-circle cap under locks; 10 an hour per user and 30 per IP
- [x] Members and roles (own role, or anyone's as owner / admin; admin badge by the owner), remove, leave; ownership passes to the oldest admin, then the oldest member; the last one out deletes the circle
- [x] Account deletion hands circles over (extends 2.7)
- [x] 4.4 wiring: the circle's own challenge minutes are kept; deleting a circle notifies the other members

**4.6 Boards** — needs: 3.4, 4.5

- [x] Boards built from each member's daily done state, using the counting rules: `doneToday` / `detail` per member, the partner's streak and today's tracks; one query; 60 s Redis cache cleared after a sync push or a gap cover

**4.7 Nudges and stand in the gap** — needs: 4.3, 4.6

- [x] Nudges (1 a day per person, the sender's day), stand in the gap (needs your finished prayer session from today, used once; weekly limit; one cover per member per day, on their day) under the circle and session row locks; both notify and return the circle, which now carries `nudgedToday`, `gaps` and the partner's `stoodInGap`

**4.8 Testimonies and requests** — needs: 4.3, 4.5

- [x] Testimony wall (share / update by `pointId`, remove, Amen and un-Amen); circle prayer requests (ask, answer, remove, "I prayed for this" once a day per member on their own calendar, never ticking Prayer); both encrypted with the author's key, cursor pages, the newest 20 in `GET /circles/:id`; `hiddenAt` for moderation

**4.9 Circle evening job** — needs: 4.3, 4.6

- [x] "3 of 5 done, your turn" at members' local 23:00, end of day (hourly worker job; only zones at 23:xx; doers with the circle's `evening` switch on who aren't done or covered; nothing when nobody in the circle is done yet or the challenge is past its last day; one push per member, circle and local day, claimed in Redis)
- [x] Phase 4 fixes after the adversarial tests: cover / nudge re-checked under the member's sync lock, idempotency scoped to the matched route, stale `DeviceNotRegistered` receipts keep re-registered tokens, a removal renews the invite code (docs/build-plan.md "Phase 4 fixes" and "Phase 4 decisions")

### Phase 5 — Admin panel API

Goal: Lamba staff can run the app day to day.

**5.1 Engagement** — needs: 3.4

- [x] Daily `engagement` job at 03:00 WAT (last active, segment, streak, active days in 30, tracks used; batches of 1,000; `npm run engagement:run`)

**5.2 Staff access** — needs: 2.3

- [x] Staff sign-in with 2FA (password, then TOTP; setup on first sign-in; replay-safe), 12-hour staff sessions apart from the app's, `@Staff(...)` role guard (default deny, role read every request), audit log (`AuditInterceptor`, `@AuditView`), `npm run admin:create`; adds `User.totpSecretEnc`, `totpEnabledAt` and `suspendedAt` (for 5.4)

**5.3 Content** — needs: 5.2

- [x] Sermons: list (search, filters, cursor pages), set topic / preacher / series (`…Source = ADMIN`, the sync keeps them; `auto` hands back), hide, sync runs, run now, today's sermon (one day or until cleared) (needs 1.3)
- [x] Challenges: create, edit (kind locked while circles use it), feature (needs 4.1)
- [x] Reading plans: create, edit, reorder, hide / unhide, delete only without progress (`409 PLAN_HAS_PROGRESS`); the seed never overwrites a plan or challenge staff edited (`editedAt`)
- [x] Verse library: list, create (draft), edit (new text sends an approved verse back to draft), approve, stats (by status, picks, feedback)
- [x] App status settings (super admins; shows on `/app-status` at once) (needs 1.2); engagement run now (super admins)

**5.4 Users and circles** — needs: 5.2

- [x] Users: search, detail (no private content, audited view), sign out everywhere, suspend / unsuspend (`403 ACCOUNT_SUSPENDED` at every sign-in, refresh and staff sign-in; sessions ended at once), delete (the 2.7 path), staff roles (super admins; never yourself or the last super admin)
- [x] Circles: search, detail, close (soft, members told), transfer ownership, remove members (invite code renewed)

**5.5 Reports and moderation** — needs: 4.8, 5.2

- [x] Reports from the app (`POST /v1/reports`: only what you can see, never your own, one open report per person and item, encrypted note), auto-hide at 3 distinct reporters (testimonies, requests; circles and people flagged), staff list / detail (content decrypted, audited) / act (hide, unhide, remove member, close circle, suspend user) / dismiss, every open report on the item resolved

**5.6 Overview and campaigns** — needs: 4.3, 5.1, 5.2

- [x] Overview numbers (`GET /v1/admin/overview`: users, sign-ups, DAU / WAU / MAU, segments, circles, prayer, open reports, a 30-day series; staff accounts not counted; cached 10 minutes)
- [x] Staff campaigns (push, inbox or both, to everyone or engagement segments, optional platform filter and allow-listed deep link): drafts, audience preview, schedule, send now, cancel mid-run, stats; `campaign-sender` job applies opt-outs ("News from Lamba", `Preferences.notifyAnnouncements`) and skips suspended, deleted and staff accounts; exactly once per person

**Phase 5 review** — done

- [x] One-time staff setup code (`admin:create` / staff-role change → 24 h code, needed to turn two-factor on; `TOTP_SETUP_CODE_INVALID`); reports about a person deleted with their account; old owner told on a staff transfer (`circleOwnerChanged`); no shortening a plan people are on (`409 PLAN_DAYS_IN_USE`); staff-only campaign audience (content editors may test-send it); fixes: a refused staff deletion no longer revokes Sign in with Apple, campaign pages lock recipients in one order, content editors can't edit a campaign a super admin scheduled (docs/build-plan.md "Phase 5 review fixes")

**Phase 5 fixes** — done

- [x] Audit log browser (`GET /v1/admin/audit`, super admins, not itself audited); deleted users' ids stripped from audit meta; reports deleted with their testimony, request or hard-deleted circle; fixes: a hide / dismiss racing the author's delete answers `404 REPORT_TARGET_GONE`, a sync restart can't slip past a plan shorten, campaign pages read opt-outs after taking sync locks (docs/build-plan.md "Phase 5 fixes")

### Phase 6 — Personal word of the day, Bible and launch

Goal: everyone gets a verse picked for them, and the API is ready for launch.

**6.1 YouVersion** — needs: 1.1

- [ ] YouVersion translations through the server, cached in Redis

**6.2 Verse library content** — needs: 5.3

- [x] CSV import as `DRAFT` (`npm run verses:import`; never overwrites a reviewed verse)
- [ ] 2,000–5,000 verses with themes and thoughts, reviewed by a pastor

**6.3 Personal word of the day** — needs: 3.4, 4.3, 6.2

- [x] Theme profile, scoring, reasons, hourly job at 02:00 local with a morning push, feedback; shared list as fallback (`GET /v1/me/word-of-the-day`)

**6.4 Hardening** — needs: everything above

- [ ] E2e tests for auth, sync and circles, backups, monitoring alerts, production deploy

### Later — Church portal

Goal: churches sign up, see consenting members, find people who've gone quiet and reach out. Design in `docs/backend.md` section 20; the tables already exist. Needs: Phases 2–5.

- [ ] Church sign-up and staff review
- [ ] Join with a church code or invite, with consent; leave any time
- [ ] Members list with segments, campus and track filters, CSV export
- [ ] Outreach campaigns with opt-outs and the 2-per-week cap
- [ ] Church challenges with totals
- [ ] Per-church sermon playlists

---

## Getting started

```bash
git clone <repo-url> lamba-api
cd lamba-api
npm install
cp .env.example .env
docker compose up -d          # Postgres + Redis
npx prisma migrate dev
npx prisma db seed
npm run start:dev
```

Tests: `npm test` (unit) and `npm run test:e2e`. The e2e tests delete data, so they never use your dev database: they run on `<your database>_test` (e.g. `lamba_test`, created and migrated automatically) and Redis db 15, and refuse any database whose name doesn't end in `_test`. Set `TEST_DATABASE_URL` / `TEST_REDIS_URL` to choose others.

### Environment variables

| Name                    | What it is                                                        |
| ----------------------- | ----------------------------------------------------------------- |
| `NODE_ENV`              | `development`, `test` or `production`                             |
| `PORT`                  | HTTP port (default `3000`)                                        |
| `DATABASE_URL`          | PostgreSQL connection string                                      |
| `REDIS_URL`             | Redis connection string                                           |
| `JWT_SECRET`            | Signs access tokens                                               |
| `ENCRYPTION_MASTER_KEY` | 32-byte key (base64) that protects each user's data key           |
| `RESEND_API_KEY`        | Sends email (required in production; unset: emails are logged)    |
| `MAIL_FROM`             | Sender, default `Lamba <hello@lamba.app>`                         |
| `GOOGLE_CLIENT_IDS`     | iOS, Android, web client IDs, comma-separated (required in prod)  |
| `APPLE_BUNDLE_ID`       | `com.treasure.lamba`: `aud` of Apple tokens (required in prod)    |
| `APPLE_TEAM_ID`         | Apple Developer team ID (required in prod)                        |
| `APPLE_KEY_ID`          | ID of the "Sign in with Apple" key (required in prod)             |
| `APPLE_PRIVATE_KEY`     | The `.p8` key (`\n` escapes OK): code exchange, revoke (prod)     |
| `YOUTUBE_API_KEY`       | YouTube Data API v3                                               |
| `YOUTUBE_PLAYLIST_ID`   | `PLgoPFqS4_psq0du-ff2pxvCn7Of8rjSJu`                              |
| `YOUVERSION_APP_KEY`    | YouVersion Platform (Phase 6)                                     |
| `EXPO_ACCESS_TOKEN`     | Expo push service (optional, recommended)                         |
| `APP_DEEP_LINK`         | `lambapp://`, used in reset and verify links                      |
| `APP_WEB_URL`           | Optional https fallback for email links, e.g. `https://lamba.app` |
| `SENTRY_DSN`            | Error monitoring                                                  |

Keys stay on the server. The app never sees the YouTube, YouVersion or Resend keys.

The Google and Apple settings are optional in development and tests: without them `POST /v1/auth/google` and `/apple` answer 503 `SIGN_IN_METHOD_UNAVAILABLE`. Production refuses to start without all five.

---

## Scripts

| Command                    | Does                                                                 |
| -------------------------- | -------------------------------------------------------------------- |
| `npm run start:dev`        | Start in watch mode                                                  |
| `npm run build`            | Production build                                                     |
| `npm run start:prod`       | Run the built API                                                    |
| `npm run start:worker`     | Run the BullMQ worker (sermon sync, push, cleanup, circle evening, engagement) |
| `npm run start:worker:dev` | Run the worker in watch mode                                         |
| `npm run sermons:sync`     | Build, then sync sermons from YouTube once (needs `YOUTUBE_API_KEY`) |
| `npm run engagement:run`   | Build, then recompute `UserEngagement` for every user once           |
| `npm run admin:create`     | Build, then make an account staff (first `SUPER_ADMIN`): see below   |
| `npm run verses:import`    | Build, then import verses from a CSV as `DRAFT`: see below           |
| `npm run typecheck`        | Type check without building                                          |
| `npm run lint:check`       | ESLint without fixing (what CI runs)                                 |
| `npm run lint`             | ESLint                                                               |
| `npm test`                 | Unit tests                                                           |
| `npm run test:e2e`         | End-to-end tests                                                     |
| `npx prisma studio`        | Browse the database                                                  |

### Verse library import (`npm run verses:import`)

Loads verses from a CSV into the library as `DRAFT`; pastors review and approve them in the admin panel.

```bash
npm run verses:import -- --file prisma/data/verses.example.csv --dry-run   # check, write nothing
npm run verses:import -- --file prisma/data/verses.example.csv
npm run verses:import -- --file verses.csv --allow-partial                 # write the valid rows anyway
```

- Header row `ref,text,thought,themes,seasons` (any order and case; `ref` and `text` required). Standard CSV: put a field in double quotes when it has commas, quotes (`""`) or line breaks. UTF-8, a BOM is fine.
- `ref`: `John 3:16`, `Psalm 23:1-3`, `1 Cor 13:4-7`, `Phil 4:6–7` or USFM `JHN.3.16`. One chapter per verse; ambiguous short forms (`Jo`) are refused.
- `themes`, `seasons`: separated by `|` (or `;`). Themes from `src/types/themes.ts`; seasons `advent`, `easter`, `new-year`. Same limits as the admin API (text 2,000, thought 600, up to 6 themes).
- Re-running is safe: a new reference is created, a `DRAFT` with the same reference is updated, an `APPROVED` or `RETIRED` verse is **skipped and never overwritten**. A reference in the file twice is an invalid row.
- If any row is invalid nothing is written (exit code 1) unless `--allow-partial`. The report lists created, updated, unchanged, skipped and invalid rows with their line numbers, then one summary line.

### Staff accounts (`npm run admin:create`)

The admin panel has no staff until someone is made staff from the command line:

```bash
# An existing account (signed up in the app) becomes a super admin:
npm run admin:create -- --email ada@lamba.app

# No account yet: give a name; the password is asked for (hidden) or read from a pipe:
npm run admin:create -- --email ada@lamba.app --name "Ada Lovelace"

# Another role, or a lost authenticator (clears two-factor and signs them out everywhere):
npm run admin:create -- --email sam@lamba.app --role MODERATOR
npm run admin:create -- --email ada@lamba.app --reset-totp
```

Roles: `SUPER_ADMIN` (default), `MODERATOR`, `CONTENT_EDITOR`, `SUPPORT`. Each run writes a `SYSTEM` row to the audit log.

**One-time setup code.** Whenever the person doesn't have two-factor on yet (a new staff member, someone promoted, or after `--reset-totp`), the script prints a setup code such as `K7QD-M2XA-PZ4N`, valid for **24 hours** and stored only hashed:

```text
Updated ada@lamba.app (…): not staff → SUPER_ADMIN.
One-time setup code: K7QD-M2XA-PZ4N (works until 2026-12-16T14:03:11.000Z).
```

Give it to them privately (not in the same message as their password). They sign in at the panel (`POST /v1/admin/auth/sign-in`), add the authenticator from the setup step, and send their first 6-digit code **with the setup code** (`POST /v1/admin/auth/totp { ticket, code, setupCode }`); that turns two-factor on and spends the code. Without it (or once it has expired) setup is refused (`401 TOTP_SETUP_CODE_INVALID`): run the script again for a new code. Someone who only knows their password can't enrol an authenticator. A super admin making someone staff in the panel (`PATCH /v1/admin/users/:id/staff-role`) gets the same kind of code in the answer, once. Staff with two-factor already on need no code.

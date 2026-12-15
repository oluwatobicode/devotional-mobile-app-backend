# Lamba API — how we build it

This document records **how** the backend works and **why**. The README covers setup and the build phases; the app repo's backend handoff doc covers what the app expects (shapes, endpoints, counting rules). When a decision here changes, update this file in the same pull request.

Contents

1. Principles
2. Data model
3. Sync
4. Streaks and the day boundary
5. Counting rules on the server
6. Auth
7. Privacy and encryption
8. Circles
9. Push notifications and the inbox
10. Sermons sync
11. Bible
12. Personal word of the day (the algorithm)
13. Smart quick actions on Today
14. Jobs
15. API conventions
16. Account deletion
17. Testing
18. Not for launch
19. Admin panel (Lamba staff)
20. Church portal (planned)

---

## 1. Principles

- **The phone works offline; the server has the final say.** The app shows changes immediately and syncs later. Streaks, circle boards and counts are decided on the server.
- **Store rows, not blobs.** Every done day, highlight, note and prayer point is its own row, so phones merge instead of overwriting, and the server can query the data.
- **Sending twice is harmless.** Rows the phone creates use an ID made on the phone; actions use idempotency keys.
- **Private by default.** Circles see only done / not yet. Prayer text is encrypted. Sharing is always a separate, explicit copy.
- **Same shapes as the app.** Responses match the app's TypeScript types, so screens don't change when they switch from local data to the API.

---

## 2. Data model

The schema is in `prisma/schema.prisma`. The main groups:

| Group           | Tables                                                                                                                                     | Notes                                               |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------- |
| Users and auth  | `User`, `AuthIdentity`, `EmailToken`, `PushToken`                                                                                          | One user, several sign-in methods                   |
| Settings        | `Preferences`                                                                                                                              | One row per user, latest edit wins                  |
| Daily progress  | `DayTrack`, `GraceDay`, `MilestoneSeen`                                                                                                    | Append-only; drives streaks and boards              |
| Bible           | `ChapterRead`, `BiblePosition`, `Highlight`, `Bookmark`                                                                                    | USFM book codes                                     |
| Prayer          | `PrayerPoint`, `PrayerPointVerse`, `PrayerSession`, `PrayerSessionPoint`                                                                   | Text encrypted (section 7)                          |
| Sermons         | `Sermon`, `SermonSyncRun`, `SermonProgress`, `SermonNote`                                                                                  | Sermon id = YouTube id; note text encrypted         |
| Plans           | `ReadingPlan`, `PlanProgress`                                                                                                              | Plans are seeded; served by `GET /plans`            |
| Inbox and push  | `InboxItem`, `PushOutbox`                                                                                                                  | Outbox pattern                                      |
| Circles         | `Circle`, `CircleInvite`, `CircleMember`, `Nudge`, `GapCover`, `Testimony`, `TestimonyAmen`, `CircleRequest`, `RequestPrayer`, `Challenge` | Rules enforced by unique constraints where possible |
| Word of the day | `Verse`, `UserThemeScore`, `WordOfTheDay`, `VerseFeedback`                                                                                 | See section 12                                      |
| Admin           | `UserEngagement`, `Report`, `AuditLog`, `AppSetting`, `Campaign`, `CampaignRecipient`; `User.staffRole`                                    | See section 19                                      |
| Churches        | `Organization`, `OrgCampus`, `OrgAdmin`, `OrgMember`, `OrgInvite`, `OrgChallenge`, `OrgChallengeMember`                                    | See section 20                                      |

Rules that apply to every table:

- **Days are `DATE` columns holding the user's local calendar day.** Timestamps are UTC.
- **Books are USFM codes** (`GEN`, `JHN`, `1CO`).
- **Synced rows have `deletedAt`** instead of being removed, so a phone that was offline can't bring a deleted item back. The server also stamps `tombstonedAt` (its own time when the delete was stored); a cleanup job hard-deletes tombstones stored more than 90 days ago (section 3, "Tombstones and resync").
- **Synced rows have `rev`** (see section 3).

---

## 3. Sync

### Why not `PUT /me/state/:section`

Saving each section as one JSON blob is quick to build but:

- two phones overwrite each other (pray on the phone, read on the tablet, one tick is lost);
- circle boards can't query "who prayed today" across members;
- word of the day can't query what someone has been praying about.

So every piece of user data is its own row, and sync moves rows.

### How it works

Two endpoints (block 3.4a; the private types in 3.4b):

```
POST /v1/sync/push
{
  "changes": [
    { "type": "dayTrack",  "op": "upsert", "data": { "localDate": "2026-12-12", "track": "prayer" } },
    { "type": "highlight", "op": "upsert", "data": { "book": "JHN", "chapter": 3, "verse": 16, "color": "tint-green", "at": "…" } },
    { "type": "highlight", "op": "delete", "data": { "book": "JHN", "chapter": 3, "verse": 16, "at": "…" } }
  ]
}
→ { "data": { "applied": 2,
              "rejected": [ { "index": 0, "type": "dayTrack", "id": "2026-12-12:prayer", "reason": "DATE_TOO_OLD", "message": "…" } ],
              "rev": "18342",
              "streak": { "today": "2026-12-13", "current": 12, "todayFull": true, "graceDaysLeft": 1 } } }

GET /v1/sync/pull?since=18200
→ { "data": { "changes": [ { "type": "highlight", "op": "delete", "rev": "18201", "data": { … } }, … ], "rev": "18342", "hasMore": false } }
```

- **Push** sends everything that changed on the phone since the last successful push (the app keeps an outbox in SQLite). Up to 500 changes per call (501 is `400 VALIDATION_FAILED`); the body may be up to 2 MB (every other route keeps 100 KB).
- Each change is `{ type, op, data }`, with `data` in the app's own shape (field names and values as the app's stores keep them: `"prayer"`, `"tint-green"`, `at`). The shapes are the Zod schemas in `src/modules/sync/appliers/`, one file per type.
- Each change is applied or refused on its own. A refusal (`rejected[]`, with a code from `messages.config.ts`: `VALIDATION_FAILED`, `UNKNOWN_CHANGE_TYPE`, `DATE_TOO_OLD`, `DATE_IN_FUTURE`, `GRACE_DAY_LIMIT`, `ID_TAKEN`, `UNKNOWN_SERMON`, `UNKNOWN_PLAN`, `UNKNOWN_INBOX_ITEM`, `PRAYER_NEEDS_SESSION`, `CLOCK_AHEAD`, `KEY_UNAVAILABLE`) never fails the rest. (A whole push can only fail as a request: `400 VALIDATION_FAILED`, `401` (checked before the body is parsed), `413`, `429`, or `409 IMPORT_ALREADY_DONE` / `IMPORT_WINDOW_CLOSED` for a first sign-in upload that is too late, below.) `applied` counts the accepted ones, including those that were already there.
- `rev` in the push answer is the highest `rev` among the user's rows after the push. It is not a pull cursor (other phones' rows between the phone's cursor and it would be skipped); the phone keeps pulling from its own cursor.
- **Pull** returns every row for this user with `rev > since`, in `rev` order, 1,000 at a time (`limit` can ask for fewer), including tombstones (`op: "delete"`). When `hasMore` is true, pull again with `since` = the returned `rev`. When the answer has `resync: true`, the phone missed deletes that are gone now: it pulls everything again from `since=0` (section "Tombstones and resync" below).
- The app pulls on start-up, on foreground, after a push, and when a push notification says something changed.
- A fresh install pulls with `since=0` to get everything.
- Limits per user: 60 pushes and 120 pulls a minute.

**One transaction per push.** The whole push runs in one transaction that holds the user's sync lock (`withUserSyncLock`), and each change runs in its own savepoint: a refused change (or one that hits a database error such as a clashing id) is rolled back alone. A change whose row was purged by the cleanup job between the applier's read and its write (Prisma `P2025`; cleanup takes no user lock) is rolled back and applied once more, which now creates the row. The lock is taken once, a crash half-way leaves nothing behind (the phone's retry is harmless: every type merges idempotently), and the `rev` and `streak` in the answer are read in the same transaction, so they describe exactly what was committed. A push may wait for another phone's push to finish; the transaction allows 60 seconds.

**Adding a type** is one applier file (schema, merge, how its rows read back) listed in `appliers/index.ts`. Push and pull don't change.

**Private types** (`prayerPoint`, `prayerSession`, `sermonNote`, block 3.4b): the phone sends plain text over HTTPS; the applier encrypts it with the user's data key before saving and decrypts it only for that user's pull (section 7). The key is loaded at most once per push or pull, on that transaction. A row that can't be decrypted (wrong key, tampered) is **left out of the pull** and logged by type, id and error class only; the pull goes on and its cursor moves past it. Left out rather than sent with empty text, because the phone that wrote it still has the text and an empty copy would overwrite it; its next edit re-encrypts the row. If the user's data key itself doesn't unwrap during a push, each change that needs it is refused with `KEY_UNAVAILABLE` (the phone keeps it and retries later) and the rest of the push applies; this is logged once per push by user id and error class.

Their shapes (the app's stores, plus what sync needs):

```
{ "type": "prayerPoint", "op": "upsert", "data": { "id": "1734076800000", "text": "Wisdom for my new job",
  "verses": [ { "ref": "James 1:5", "suggested": true } ], "createdAt": "…", "answeredAt": "…", "testimony": "…", "updatedAt": "…" } }
{ "type": "prayerPoint", "op": "delete", "data": { "id": "1734076800000", "updatedAt": "…" } }
{ "type": "prayerSession", "op": "upsert", "data": { "id": "…", "date": "2026-12-13", "minutes": 15, "points": 2,
  "note": "Be still", "pointIds": ["1734076800000"], "startedAt": "…", "finishedAt": "…" } }
{ "type": "sermonNote", "op": "upsert", "data": { "sermonId": "dQw4w9WgXcQ", "stoodOut": "…", "verses": ["Hebrews 11:1"], "action": "…", "updatedAt": "…" } }
{ "type": "sermonNote", "op": "delete", "data": { "sermonId": "dQw4w9WgXcQ", "updatedAt": "…" } }
```

Leaving a reading plan (block 4.0a, a plain type) is `{ "type": "planProgress", "op": "delete", "data": { "planId": "gospels-30", "updatedAt": "…" } }`.

- `prayerPoint.updatedAt` isn't in the app's store yet: the phone stamps it on every edit. `createdAt` defaults to the first `updatedAt`; `answeredAt` and `testimony` are left out of a pull when empty, as in the app.
- Verses travel as the app's display text (the app's `parseRef` makes them); they are stored as book / chapter / verses and come back in the app's tidy form ("phil 4:6-7" → "Philippians 4:6–7"). Numbers are read as `parseRef` reads them (any number of digits: "Genesis 1:0001" is Genesis 1:1). A reference the server can't read, or that is out of range (unknown book, chapter past the book, verse 0 or past 176, end verse past 176, over 60 characters), is **dropped and the point kept** with its other verses; the drop is logged by count only, never the text. A verse item that isn't `{ ref: string, suggested: boolean }`, or more than 20 verses, still refuses the change (`VALIDATION_FAILED`).
- `prayerSession.finishedAt` is required: the moment "Amen" was tapped, or `null` while a session is still going. `startedAt` defaults to `minutes` before it finished. The app has no session ids yet: it makes them (UUIDs).
- `pointIds` only link this user's points the server already has (push points before the sessions that list them); others are dropped. Their order isn't kept.
- Client ids (`prayerPoint.id`, `prayerSession.id`) are **unique per user**: the primary keys are `(userId, id)`, and `PrayerPointVerse` / `PrayerSessionPoint` carry `userId` so their foreign keys stay inside one user. Two users can both have `p1` (the app's demo ids) or the same `String(Date.now())`; neither ever sees or touches the other's. (`ID_TAKEN` is still used for the optional client ids of `dayTrack` and `graceDay`, which are global.)

### The `rev` cursor

Every synced table has a `rev BIGINT` column. One Postgres sequence (`sync_rev`) feeds all of them through a trigger on insert and update, so `rev` always increases across the whole database. The phone stores the highest `rev` it has seen.

Times are not used as the cursor, because two transactions can commit out of order with the same timestamp.

A plain sequence has the same problem: a slow transaction can take `rev` 100 and commit after other users' writes have taken 101–5,000. A phone that already pulled up to 4,900 would never see row 100. So **every transaction that writes a user's synced rows first takes a per-user lock**:

```sql
SELECT pg_advisory_xact_lock(hashtext('sync:' || $userId));
```

The lock is taken before any insert or update, so the `rev` trigger runs while it is held, and it is released at commit. For one user, a later write always gets a higher `rev` **and** commits later. Pull only reads one user's rows, so `rev > since` never skips anything. Gaps from other users' writes don't matter.

- This covers every writer: sync push, server-side writes (a finished `PrayerSession` creating a `DayTrack`, gap covers, inbox items) and jobs. All of them go through one helper, `withUserSyncLock(userId, tx => …)`.
- One person's saves wait for each other, which is fine: a user has a few phones, not thousands of writers.
- Applying a row twice is still harmless, so a retried pull is safe.
- **Pull takes no lock.** It reads one page in a single REPEATABLE READ snapshot. Any write of this user still in flight holds the lock, so its `rev`s are higher than every committed row of this user: once a pull has passed rev N, no row of this user can later commit below N. Rows from other users interleave in the sequence but are never read. `rev` is unique across the database, so paging by it never repeats or skips a row.
- A writer that skips `withUserSyncLock` would break this, so every writer of synced rows must use it.

### Merging rules

| Type (`type`)                  | Rule                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dayTrack`, `graceDay`         | Add-only, one per user + day (+ track). Already there = applied, nothing to do (even if the day is now outside the window, so a retried push isn't refused). New ones pass the date window; grace days also the monthly limit (section 4).                                                                                                                                                                                  |
| `milestone`                    | Add-only, one per user + days (7, 30, 100).                                                                                                                                                                                                                                                                                                                                                                                 |
| `chapterRead`                  | Add-only, one per user + chapter. Reading again only moves `firstReadAt` earlier or `lastReadAt` later; a chapter already there sent without times changes nothing.                                                                                                                                                                                                                                                         |
| `highlight`, `bookmark`        | One per user + verse. Latest `at` wins; a delete is a newer edit that leaves a tombstone (`deletedAt`), so an older edit from another phone can't bring it back. On a tie the delete wins. A delete for a verse the server never saw still leaves a tombstone.                                                                                                                                                              |
| `sermonProgress`               | Per sermon, latest `updatedAt` wins `positionSec`; `watchedAt` is add-only (earliest kept, never cleared). The sermon must exist.                                                                                                                                                                                                                                                                                           |
| `planProgress`                 | Per plan, latest `updatedAt` wins the whole row (`startedAt`, `done`, `active`). Leaving a plan is a delete (`{ planId, updatedAt }`) that leaves a tombstone with the progress wiped, as for highlights: an older tick can't bring it back, a newer start or restart can, on a tie the delete wins, and a delete for a plan the server never saw still leaves one. The plan must exist (seeded, section 8), hidden or not. |
| `biblePosition`, `preferences` | One row per user, latest `updatedAt` wins. `preferences` fields are optional: only those sent change. Sign-up's default preferences carry `updatedAt` = 1970, so the phone's own settings always win.                                                                                                                                                                                                                       |
| `inboxItem`                    | Read / dismissed only (`readAt`, `dismissedAt`), add-only (earliest kept). Items are made by the server (`notify`, and a milestone's badge when a `milestone` is first stored, same transaction, fixed id `srv-milestone-<days>-<userId>`); an id the user doesn't have is refused. Pull sends the app's `InboxItem` shape with `createdAt` instead of `minutesAgo`.                                                        |
| `prayerPoint`, `sermonNote`    | Per row, latest `updatedAt` wins the whole row (a point's verse list is replaced, in the order sent). A delete leaves a tombstone with its text wiped (and a point's themes, testimony and verses), so an older edit can't bring it back; a newer one can. On a tie the delete wins. Point ids are per user; a note's sermon must exist. Themes are recomputed from the text on every winning edit.                         |
| `prayerSession`                | Written once; the only later change taken is finishing it (stored unfinished, incoming finished), which replaces minutes, points, note and `pointIds`. `finishedAt` is never cleared and the day never changes. No delete (the app never deletes one). A finished session ticks Prayer (section 5). Days after today + 1 are refused; older days are kept for the journal but tick nothing.                                 |
| `dayTrack` for `prayer`        | Prayer is ticked by a finished `prayerSession` (section 5). A pushed prayer tick is applied when the tick is already there (the app pushes the session first) and refused with `PRAYER_NEEDS_SESSION` otherwise (except in the first sign-in upload).                                                                                                                                                                       |

A change that doesn't change anything doesn't write (every write bumps `rev`), so pushing the same batch twice leaves `rev` where it was.

`updatedAt` (and every other time in a change) comes from the phone. A change carrying **any time more than 5 minutes after the server's now** (a phone clock that is ahead) is refused with **`CLOCK_AHEAD`**; up to 5 minutes ahead is taken as sent. Refused rather than clamped to now: a clamped time depends on when the push arrives, so a retry of the same change (its answer lost) got a later time each time, rewrote the row and moved `rev`, and could beat a genuinely later edit from another phone. Refusing is the same answer every time, so retries stay harmless and honest phones' edits are never overwritten; the cost is that a phone with a fast clock can't sync timestamped edits until it corrects its times (the app keeps the change, re-stamps it with server-corrected time and sends it again; see "For the app" below).

### Tombstones and resync

- A delete leaves a tombstone (`deletedAt` = the phone's time of the delete, used for latest-edit-wins). The server also stamps **`tombstonedAt`** with its own time when the delete is stored (cleared when the row comes back). A database trigger fills it in for any writer that forgets; rows deleted before this existed were stamped with the migration's time.
- The cleanup job hard-deletes tombstones whose `tombstonedAt` is more than 90 days old, never by the phone's time: a delete made today with an old time (a wrong clock, or a phone that deleted offline months ago) stays 90 days from today, so the user's other phones can still pull it.
- In the same statement it records, per user, the highest purged `rev` in **`SyncPurge.purgedRev`**. Per user rather than one global number: a phone's cursor is the `rev` of the user's own last row, which stays put while the user changes nothing, so a global number would send every quiet user into a resync after each nightly run.
- **Pull:** when `since > 0`, `since < purgedRev` and the request isn't `full=1`, the phone may have missed deletes that no longer exist. The answer is `{ changes: [], rev: "0", hasMore: true, resync: true }`. It carries no rows (just the flag): the phone has to switch modes (throw the cursor away and reconcile at the end), and mixing a first page into that answer would only save one request. An app that ignores `resync` reads `rev: "0", hasMore: true` and simply downloads everything again, which is safe.
- The phone then pulls from `since=0` and sends **`full=1`** on every later page of that pull: those cursors are below `purgedRev` too, and without the flag each page would be answered with `resync` again. `since=0` itself is never a resync.
- On the last page (`hasMore: false`) the returned `rev` is at least `purgedRev`, so a phone that has everything is never sent back for a purge it already accounts for (even when the user's newest row was the purged tombstone).

### For the app

What the app has to do for the Phase 3 sync rules:

- **`resync: true` on a pull:** keep unsent local changes, discard the cursor, pull from `since=0` with `full=1` on the later pages, then delete local synced rows the full pull didn't return (except those with unsent changes). Don't treat `resync` as an error.
- **`CLOCK_AHEAD` on a change:** keep the change. Work out the server's time from the response `Date` header, re-stamp the change's times (`updatedAt`, `at`, …) with the corrected time and push it again; suggest turning on automatic time. Don't drop it.
- **`KEY_UNAVAILABLE` on a change:** keep it and retry later (a server-side problem); the other changes in the push were applied.
- **Prayer point verses:** a reference the server can't read is dropped from the point (the point is kept); the next pull returns the point without it.
- **Ids:** prayer point and session ids only need to be unique on the user's own phones (the demo `p1` / `p2` are fine).
- **First sign-in upload:** skip it when there is no local history (an empty upload doesn't use up the window, but it is a wasted request); it is only taken in the account's first 30 days (`409 IMPORT_WINDOW_CLOSED` after that, `409 IMPORT_ALREADY_DONE` more than an hour after the first upload push). On either 409, set `migratedLocalData` and send the same changes as normal pushes.
- **401 on `/sync/push`** now comes before the body is read; `SESSION_EXPIRED` still means refresh and retry.

### What the server checks on push

- The row belongs to the signed-in user.
- Dates pass the rules in section 4.
- Shapes pass the Zod schema for that type.
- Encryption: the phone sends plain text over HTTPS; the server encrypts before saving (section 7).

Push returns the server's streak, so the app can correct its own number right away.

### Moving existing users

The app currently stores everything in Zustand/AsyncStorage. On first sign-in after the update, the app turns its stores into `changes` (creating IDs where needed) and pushes them once. A `migratedLocalData` flag on the phone stops it running twice.

That upload (block 3.5) is an ordinary `POST /v1/sync/push`, in pushes of at most 500, each with the header **`X-Sync-Import: initial`**:

- **Dates:** `dayTrack`, `graceDay` and a session's Prayer tick skip the 3-day window. Any day from 2020-01-01 to today + 1 is taken; earlier is `DATE_TOO_OLD` (a reset phone clock), later is `DATE_IN_FUTURE`. Grace days keep the monthly limit (section 4).
- **Prayer:** a pushed `dayTrack` for prayer is taken without a session (the app's older history has ticks with no sessions). Finished sessions tick Prayer for their day, however old. Outside an import, section 5 applies as usual.
- **Grace-day order:** within a push, grace days are applied in date order, whatever order the batch lists them in, so the monthly count comes out as it did on the phone. Send the history oldest first across pushes.
- **Only in the account's first 30 days:** an import push more than 30 days after `User.createdAt` (with no import yet) is refused whole with **`409 IMPORT_WINDOW_CLOSED`**, so nobody can backfill a lost streak months later by sending the header. (A new code rather than `IMPORT_ALREADY_DONE`: nothing was uploaded, and the message says why; the app handles both the same way.)
- **Once per user:** the first import push **with at least one change** stamps `User.localImportAt` (same transaction, under the user's sync lock); an empty import push stamps nothing, so it can't use up the window. Import pushes are taken for **1 hour** after the stamp, so a large upload, retries and a second phone uploading at the same time all go through, and re-sending changes nothing. After the hour an import push is refused whole with **`409 IMPORT_ALREADY_DONE`** and nothing in it is applied. On either 409 the phone sets `migratedLocalData` and sends the same changes as normal pushes. The app should skip the upload when it has no local history.
- Any other header value is `400 VALIDATION_FAILED`. The push answer's `streak` is worked out after the push, over the whole history.

---

## 4. Streaks and the day boundary

- **"Today" is the user's local day,** worked out from `User.timezone` (IANA name, updated by the app when it changes).
- The phone sends `localDate` with each `DayTrack` and `GraceDay`. The server accepts a new one if it is:
  - not after today in the user's time zone (+1 day of leeway for travel);
  - not more than **3 days** before today (offline phones get time to sync; nobody can rebuild a lost streak by changing the phone date).
  - The one exception is the first sign-in upload of the phone's history (section 3, "Moving existing users"): days back to 2020-01-01, once per user, for 1 hour.
- **Done day** (the app's `isDayComplete`) = every track in the user's plan (`Preferences.tracks`) has a `DayTrack` that day. An empty plan never makes a done day. One track out of three is not enough.
- **Streak** = the number of consecutive days, ending today or yesterday, where the day is _covered_: a done day, or a `GraceDay`. If today isn't covered yet, counting starts from yesterday.
- **Grace days:** at most 2 a calendar month, **counted the way the app counts them**. The app spends a grace day only on yesterday (it is spent the day after the day it covers) and allows it when fewer than 2 of the covered days fall in the month of the day it is spent (`graceDaysLeft(graceUsed, today)`). The server does the same for a pushed `GraceDay` covering day D: allowed when fewer than 2 grace days cover days in the month of D + 1 (`canAddGraceDay`). So on 1 January the app can cover 31 December even if December already has two, and the server agrees. A grace day is never refused for the day it already covers.
- **Circle gap covers do not change a personal streak** (see section 5). They only keep the circle's board and shared streak.
- All streak code lives in one place, `src/modules/sync/streak.ts`, with the same rules as the app's `src/lib/progress.ts`. Both are tested against the same list of example cases, including the grace-day checks (`test/fixtures/streak-cases.json`, section 17).

---

## 5. Counting rules on the server

From the handoff doc, enforced here:

1. **A prayer only counts for the person who prayed.** A finished `PrayerSession` creates (or confirms) that user's `DayTrack` for `PRAYER` that day. Nothing else does. The day is the session's `date`, and it must be inside the date window (section 4); the tick's `doneAt` is the session's `finishedAt`. An unfinished session ticks nothing, and un-finishing never removes a tick (`finishedAt` is never cleared). A pushed `dayTrack` for prayer only confirms a tick that is already there (`PRAYER_NEEDS_SESSION` otherwise), which matches the app: only "Amen" on the prayer timer ticks Prayer.
2. **One session counts for every prayer circle** the user is in. Boards read `DayTrack`; there is no per-circle tick.
3. **Reading challenges** read the `BIBLE` track instead.
4. **Stand in the gap:**
   - `POST /circles/:id/gaps { memberId, sessionId }` needs a **finished** session by the caller from today. The server checks `finishedAt` is set.
   - `(GapCover.byUserId, sessionId)` is unique (session ids are per user): one session covers one person once.
   - One cover per member per day (`@@unique([circleId, forUserId, forLocalDate])`).
   - The weekly limit (`standInGapPerWeek`) is checked by counting covers for `(circleId, byUserId, weekStart)` (Monday of the coverer's local week) under the circle's row lock (`FOR UPDATE`), which serializes every cover in a circle as a serializable transaction would, without a retry loop. The session's row is locked too, so one session can't cover in two circles at once.
   - "From today" = the session's `localDate` is the coverer's local today. The covered member must be a doer, not done and not covered on their own today. Checked twice: from a fresh board before the transaction, and again inside it after the circle and session locks, holding the member's **sync lock** (the lock a sync push writes `DayTrack` under), so a session the member syncs in between is seen and the cover refused (`409 MEMBER_ALREADY_DONE` / `MEMBER_ALREADY_COVERED`). Lock order: circle, session, sync locks (the same lock `notify` takes a moment later).
   - This fixes the app's known gap: the cover is only recorded when the session is finished.
   - The board (§8 "Boards") compares a cover's `forLocalDate` with the **covered member's** local day.
5. **"I prayed for this"** adds a `RequestPrayer` row (unique per request, member and day). It never ticks Prayer.
6. **Nudges:** one per sender, per person, per circle, per day: the **sender's** local day (unique constraint). Only to a doer who isn't done or covered today, never yourself. Done / covered is checked again inside the transaction under the member's sync lock, as for a cover.

---

## 6. Auth

Same model as Tendero, adapted for mobile:

- **Access token:** 15-minute JWT (`sub`, `sid`, `jti`), sent as `Authorization: Bearer`.
- **Session:** Redis `lamba:session:{sid}`, 30-day sliding TTL. Checked on every request.
- **Refresh token:** opaque, SHA-256 stored, `GETDEL` and rotate on every use; replay kills the session.
- **Passwords:** `bcrypt`, at least 8 characters, check against a short list of very common passwords.
- **Rate limits:** sign-in 5 failures → 15-minute pause per email + IP; forgot-password 3 per hour per email.

### Google

The app sends the Google ID token. The server checks it with `google-auth-library` against the allowed client IDs (iOS, Android, web), then finds or creates the user. A **new** account is only created when Google's `email_verified` is true; otherwise `400 SOCIAL_EMAIL_UNVERIFIED` (someone could otherwise hold another person's address, and its real owner could never sign up, reset or link). An identity that is already linked signs in whatever the flag says.

### Apple

- The app sends the identity token and, on first sign-in, the authorization code and the user's name.
- **Apple sends the name only the first time.** Save it then.
- The email may be a private relay address (`…@privaterelay.appleid.com`). Treat it as a normal email; Resend can send to it once the domain is registered with Apple.
- `email_verified` comes as `true` or `"true"`. Missing (or anything else) counts as unverified, so, as for Google, it can't create a new account (`SOCIAL_EMAIL_UNVERIFIED`) or link.
- Exchange the authorization code for an Apple refresh token and store it encrypted (`AuthIdentity.appleRefreshTokenEnc`). **On account deletion, revoke it** with Apple's revoke endpoint. Apple requires this.

### Linking accounts

- Google or Apple with an email that already has an account: link only if **both** sides are verified (the provider's `email_verified`, our `emailVerifiedAt` is set). Otherwise refuse with `ACCOUNT_EXISTS`, asking the user to sign in with their email and password (or reset it). There is no "link Google in Settings" endpoint yet.
- This prevents someone creating an unverified email account to take over a later Google sign-in.

### Email links

- Verify: 24-hour token. Reset: 1-hour token. Only SHA-256 hashes stored (`EmailToken`).
- Links open the app: `lambapp://reset-password?token=…`, with an `https://` fallback page that redirects to the app or the store.
- After a reset, all other sessions are signed out.

---

## 7. Privacy and encryption

**Encrypted at rest: everything a user writes.** Prayer point text, testimony text inside a point, prayer session notes ("What God said"), sermon notes, circle testimonies, circle prayer requests, and the Apple refresh token. Each is encrypted with the writer's data key; for shared items (testimonies, requests) the server decrypts in memory only to show them to that circle's members.

**How:**

- AES-256-GCM, done in `src/common/crypto/`.
- Each user has a **data key** (random 32 bytes), stored encrypted with the **master key** in `User.dekWrapped`. The wrapping's AAD names the user (`lamba:dek:v2:<userId>`), so a wrapped key copied onto another user's row doesn't unwrap; the user id is therefore chosen in code before the row is created. Keys wrapped before this (`lamba:dek:v1`, dev databases only) are still read and rewrapped as v2 on first use.
- Detached seals (a value that must outlive its user's key for a while, e.g. the Apple token in a revoke retry job) use a one-off key wrapped with AAD `lamba:detached-key:v1`, so a user's wrapped key can't stand in for one, or the other way round.
- The master key comes from the environment (`ENCRYPTION_MASTER_KEY`) at first, and can move to a cloud key service later without changing the data.
- Stored values carry a version byte, so keys can be rotated.
- Deleting a user deletes their rows and their data key from the live database. Database backups are encrypted by the host and expire on the host's retention schedule.

**Not encrypted:** data that isn't free text: done days, grace days, chapters read, Bible position, highlights, bookmarks, sermon progress, preferences. The server needs these in plain form for streaks, boards and the word of the day.

**Contexts.** Each encrypted field has its own context (in the AAD), so a ciphertext moved to another column doesn't decrypt: `prayerPoint.text`, `prayerPoint.testimony`, `prayerSession.note`, `sermonNote.stoodOut`, `sermonNote.action`, `sermonNote.verses`, and for what members share with a circle (block 4.8, always the author's key) `circleTestimony.answered`, `circleTestimony.text`, `circleRequest.text`. Sermon note verses are typed freely in the app, so they are user-written text: stored as one encrypted JSON list (`SermonNote.versesEnc`). Prayer point verses are real references picked or checked by the app, stored plain (`PrayerPointVerse`), like highlights. Empty optional texts are stored as `null`.

**What the algorithm may use:** when a prayer point is saved, the server reads it in memory once to work out its **themes** (section 12) and stores only those tags in `PrayerPoint.themes`, unencrypted (the word of the day reads them; they say "healing", never the words). They are worked out again on every winning edit and cleared on delete. The text itself is never logged, sent to analytics, or shown to anyone else.

**Sharing is a copy:** sharing a point with a circle creates a separate `CircleRequest` with its own text. Editing or deleting the private point doesn't change what was shared, and the circle never reads the private row.

**Shared text in lists (block 4.8):** testimonies and requests are decrypted per request, in memory, for a member of that circle, loading each author's key once per list. A row that doesn't decrypt (tampered, wrong key) is left out of the list and logged by id and error class only, like a private row in a pull. Nothing shared is ever put in a notification. Staff can't read them (no admin route decrypts them) unless someone reports one (5.5).

**Logging:** request logs never include bodies for `/sync`, `/me/points` or circle text endpoints. Checked in 3.4b: pino-http logs only the request id, method and path (`src/config/logger.config.ts`; bodies are never serialized), and Sentry's `dataCollection` has `httpBodies: []`, no headers, cookies, query strings or user info (`src/instrument.ts`, unit-tested). An e2e captures every log line while pushing distinctive text and finds none.

---

## 8. Circles

- Small and invite-only: 12 members, 2 for partner circles. No public list or search.
- Invite codes: `LAMBA-` + 4 characters from `A–Z` and `2–9` without `0 O 1 I L`. 7-day expiry. Asking for a new code revokes the old one. Codes are case-insensitive.
- `GET /invites/:code` before joining returns the circle name, member count and whether it's full. Unknown, expired or revoked → 404 with code `INVITE_INVALID`; full → 409 `CIRCLE_FULL` (on accept; the look-up answers with `full: true` so the app can show its "circle is full" screen).
- Joining checks the member limit inside a transaction, so two people can't take the last seat at once (under the circle's row lock; see below).
- **At most 20 circles per person**, owned or joined (`409 CIRCLE_LIMIT_REACHED`), checked under a per-user lock so parallel requests can't pass it together. Creating is limited to 10 an hour per user.

### Circle endpoints (block 4.4)

- `POST /v1/circles` `{ name, type, challenge }` (the app's `NewCircle`; `Idempotency-Key` required) → `201` the app's `Circle`. The creator is the owner and a doer.
- `GET /v1/circles` (mine, oldest first), `GET /v1/circles/:id`, `PATCH /v1/circles/:id` `{ name?, challenge? }`, `DELETE /v1/circles/:id` (204), `PATCH /v1/circles/:id/me/notifications` `{ finishes?, nudges?, evening? }` (the caller's own switches; `evening` is off by default, as in the app).
- **Who may:** any member reads the circle and sets their own switches; owner and admins rename and change the challenge (`403 CIRCLE_ADMIN_ONLY` otherwise); only the owner deletes (`403 CIRCLE_OWNER_ONLY`). Anyone outside the circle gets `404 CIRCLE_NOT_FOUND`, the same answer as for a circle that doesn't exist, so ids can't be probed.
- **The challenge:** the client names it (`id`, unknown → `400 UNKNOWN_CHALLENGE`); the server sets the label (its title), rule, length and start day (the caller's local today). The same id again keeps the start day; `null` stops it.
- **What members see of each other:** user id, name, an avatar colour (by join order), role and badge. Never an email or anything private. Until later blocks fill them: `doneToday: false` / `detail: ""` (4.6), testimonies and requests only in one circle's response (see below), a placeholder `partner` (4.6 / 4.7; `partnerId` is the other member once there are two).
- **The challenge's minutes** (prayer challenges, 5–120 like the app's stepper) are the circle's own (`Circle.challengeMinutes`); without them, the challenge's default.
- **Deleting** removes the circle and everything in it at once (hard delete), after telling every other member (`circleDeleted`, in the same transaction). `deletedAt` is for staff closing a circle (5.4); a closed circle is 404 to everyone.

### Invites and members (block 4.5)

- **Codes.** A circle gets its first code when it is created (the app goes to the invite screen next). Every member sees the live code (`inviteCode`, `inviteExpiresOn` = its last day on their calendar); the app lets anyone share it. An expired code shows as `null`. Only the owner and admins renew it: `POST /v1/circles/:id/invite` revokes the old code and makes a new one for exactly 7 days. **Removing a member renews it too** (same transaction and lock as the removal): the code the removed person knows stops working at once, so they can only come back with a code someone sends them again ("You can join again if someone sends you a new code"). Leaving on your own keeps the code. Every member seeing the code is a decision (Phase 4 decision B): any member may invite, as in the app. One live code per circle (a partial unique index). Stored upper case; what people type is normalised like the app's `normalizeCode`. A code dead for 30 days may be given out again; never sooner, so an old code in a chat can't open someone else's circle. The daily cleanup deletes codes 30 days after they expire (revoked ones included), so the table doesn't grow with every renewal.
- **Look-up:** `GET /v1/invites/:code` → `{ id, code, name, type, memberCount, maxMembers, full, isMember, challenge, owner: { name, color }, expiresOn }`. Nothing else: no member list, no emails.
- **Accept:** `POST /v1/invites/:code/accept { role: "doer" | "supporter" }`, `Idempotency-Key` required → 201 and the circle. Already a member → 200 and the circle, nothing changed. Someone who left or was removed rejoins as a new member (no badge, default switches).
- **Race and cap.** Joining takes the joiner's per-user circle lock (the one create takes for the 20-circle cap), then the circle's row lock (`SELECT … FOR UPDATE`), and only then counts seats (`409 CIRCLE_FULL`) and the person's circles (`409 CIRCLE_LIMIT_REACHED`). Everything that changes who is in a circle (join, leave, remove, role and badge, renew, rename / change the challenge, delete, account deletion) takes the circle's row lock, always after any per-user lock and in circle-id order, so the locks can't deadlock. A transaction takes all its circle locks before `notify` takes anyone's sync lock (account deletion locks every circle it leaves first, then hands them over).
- **Members:** `PATCH /v1/circles/:id/members/:memberId { role?, badge? }` and `DELETE /v1/circles/:id/members/:memberId` (`memberId` a user id, or `me`). See "Roles" for who may do what. Leaving or removal marks the row `leftAt` (rejoining revives it).
- **Notifications:** the owner hears when someone joins; a removed person gets an inbox line (no push); a new owner is told; deleting tells everyone else. Role and badge changes and ordinary leaves notify nobody.
- **Rate limits:** look-up and accept, each 10 an hour per user and 30 an hour per IP (section 15).

### Testimonies and requests (block 4.8)

- **Testimony wall** (`/v1/circles/:id/testimonies`): any member shares (`{ answered, text, pointId? }`; `answered` ≤ 60, `text` ≤ 5000), reads (newest first, cursor pages, Amen count and whether you said Amen) and says Amen once (and takes it back). Sharing again with the same `pointId` updates your testimony in place. A new one tells the others "God answered!" (`answered`, no text).
- **Prayer requests** (`/v1/circles/:id/requests`): any member asks (≤ 200 characters; the others get `requestNew`), and prays: "I prayed for this" counts once per member per day, on the member's own calendar (`User.timezone`), and **never ticks Prayer** (section 5). The asker hears "Mummy and 2 others prayed for your request" (batched 15 minutes; not for your own request). Only the asker marks it answered.
- **Who removes:** the author, or the circle's owner or an admin (they already look after who is in the circle); anyone else `403 REMOVE_NOT_ALLOWED`. Removing is permanent.
- **In the circle:** `GET /v1/circles/:id` (and every route that returns one circle) carries the newest 20 of each, `testimonyCount` and the cursors for older ones. The circle list and the invite look-up never carry any.
- **Leaving** keeps your testimonies and requests in the circle (shown without a member); **deleting your account** removes them, with your Amens and prayers.
- **Moderation:** `hiddenAt` (set by 5.5 at three open reports) leaves a row out of every list.

### Nudges and stand in the gap (block 4.7)

- `POST /v1/circles/:id/nudges { memberId }` and `POST /v1/circles/:id/gaps { memberId, sessionId }`, any member, `Idempotency-Key` required; both return `201` and the circle. Rules in section 5 (items 4 and 6). The app pushes the finished session through sync first; a session the server hasn't seen is `404 SESSION_NOT_FOUND`.
- The member hears about it (`nudge`, `gapCover`; the push respects their `notifyNudges`, the app's "Nudges and stand in the gap" switch). No private text: the session's note never leaves its owner.
- Every circle response carries the viewer's own `nudgedToday` and `gaps: { coveredToday, leftThisWeek }`, and in partner circles `partner.stoodInGap` (`{ note: "", date }`) when the partner covered the viewer today or yesterday. Nothing else about who nudged or covered whom.
- A cover clears the circle's cached board after the commit.

### Challenges and reading plans

The backend owns both lists; the app fetches them and keeps its bundled files only as the first-launch fallback.

- **`GET /v1/challenges`** and **`GET /v1/plans`**: public, the app's shapes (`challenges` in the app's `circles.json`; its `reading-plans.json`), in the app's order (`sortOrder`). An `ETag` (a hash of the body) and `Cache-Control: public, max-age=300`; `If-None-Match` gets 304. Hidden plans are left out.
- **`GET /v1/plans/mine`** (signed in): every plan the caller is on (progress they haven't left), hidden ones included, same shape and order, `Cache-Control: private, no-cache` with an ETag. A new phone of someone on a plan staff hid gets its days from here.
- Seeded from `prisma/data/challenges.json` and `prisma/data/reading-plans.json` (copies of the app's files). The seed upserts every field from the files, writes nothing when a row already matches, and never deletes: circles point at challenges and people have progress on plans. A plan is retired by setting `hidden` (staff, 5.3); a hidden plan still takes progress from people already on it.
- **Which track a challenge counts** (`Challenge.track`, read by boards): the app's rule (`trackForChallenge`): a `reading` challenge counts the Bible track, every other one Prayer. "Fasting & prayer" and "40 days of thanks" are therefore counted by prayer alone; the app records no fasting and no thank-you notes.

### Boards

A board shows, for each member: name, colour, role, and **done today** (from `DayTrack` for the challenge's track, using that member's own local day), plus "covered" if a `GapCover` exists.

- Built by `board.service.ts` with one query for all members (of every circle asked for), part of `GET /circles` and `GET /circles/:id`; there is no separate board route.
- **Who counts:** doers only. Supporters show "Cheering" and never hold the circle back. A cover counts as done for the circle (`doneToday: true`, "Covered by Bisi"), never for the covered person's own streak.
- **`detail`**, in the app's words: "Prayed 30 min" (today's finished sessions' minutes; "Prayed today" for a tick with no session), "Read today" for reading challenges (not what they read), "Covered by …", "Cheering", or "" when not yet (the app already shows "Not yet"). Never a prayer, note, point or request.
- **Shared circle streak** (`partner.streak`; the app's `Circle` has no streak for family and group circles): the personal streak rule applied to circle days. A circle day is kept when every doer who had joined by then did the track on that day of their own calendar, or was covered. It ends on the circle's today, or yesterday while today isn't kept yet. **The circle's today is the earliest of its doers' todays**, so a day is never lost before everyone has had all of it (Lagos reaches the 16th while Los Angeles is still on the 15th). Counted from the challenge's start, at most 366 days; no challenge, no streak; personal grace days don't count.
- **Partner circles** also get the partner's `todayTracks` ("Bible", "Prayer · 25 min", "Sermons"). `focus` stays "" (the app has no daily focus outside its sample data).
- Cached in Redis for 60 seconds per circle (`board:{circleId}`). Cleared after a sync push that made a `DayTrack` or finished a prayer session (one lookup of the user's circle ids, after the commit), and by 4.7 after a gap cover. A cached board that no longer fits (a member's day turned, members, roles or the challenge changed) is computed again. Redis down: computed without the cache.
- Returns nothing else about members: no counts of sessions, no streak beyond the shared circle streak, nothing they wrote.

### Roles

- `badge`: `OWNER` (one per circle) or `ADMIN`. Owner and admins can rename, change the challenge, manage roles, remove members, renew the code, and remove any testimony or prayer request.
  - Only the owner makes or unmakes admins (`403 CIRCLE_OWNER_ONLY`), and only the owner removes an admin; admins remove plain members.
  - Nobody removes the owner or changes the owner's badge (`403 CIRCLE_OWNER_PROTECTED`). Only the owner deletes the circle.
- `role`: `DOER` (does the challenge, appears on the board) or `SUPPORTER` (prays, nudges, covers; not counted on the board). Anyone changes their own; the owner and admins change anyone's.
- When the owner leaves (or deletes their account), ownership passes to the oldest admin, then the oldest member (by when they joined). An empty circle is deleted.

---

## 9. Push notifications and the inbox

### Outbox

When something happens (nudge, gap cover, request, prayer, testimony, invite, new sermon):

1. In the **same transaction** as the action, `notify(tx, { kind, to, params })` (`src/modules/notifications/`) inserts the `InboxItem` for each recipient and a `PushOutbox` row. It takes each recipient's sync lock first (inbox items are synced rows). Kinds, texts and switches are in `notification-kinds.ts`; no private text (requests, testimonies) ever goes in a notification.
2. The worker (`push` queue, job `send` every 5 seconds) claims due rows (`PENDING`, `sendAfter <= now`) with `FOR UPDATE SKIP LOCKED`, marking them `SENDING`, so several workers never send one twice; a row left `SENDING` by a dead worker is taken back after 2 minutes. It checks the recipient's switches **at send time** (`Preferences.notifyCircles` or `notifyDailyReminder`, and for circle kinds membership and the member's `notify*`), sends one message per device through Expo, and marks the row `SENT`, `SKIPPED` (switch off, not a member, no device) or `FAILED`. Retryable failures (network, 5xx, 429, rate exceeded) wait 30 s, 1, 2, 4 minutes; the 5th failed try is `FAILED`.

It polls instead of being woken: `notify` runs inside an uncommitted transaction, so a job queued from it could run before the row exists, or after a rollback.

This means a push is never sent for something that didn't save, and a crash never loses one. Settled rows are deleted by the daily cleanup 30 days later.

### Batching

Generic: a kind can have `batch: { key, windowMs }`. "Someone prayed for your request" uses `batchKey = prayed:<requestId>`, 15 minutes.

- The first prayer creates the `PushOutbox` row with `sendAfter = now + 15 minutes`, so it waits.
- More prayers inside that window find the `PENDING` row with the same key and update it ("Mummy and 2 others prayed for your request") instead of adding a new one. The same person twice counts once. A partial unique index allows one `PENDING` row per user and key.
- After the worker takes it, the next prayer starts a new 15-minute window (and a new inbox line).
- The `InboxItem` is updated the same way, and shows as unread again, so the inbox shows one line per request per window, not one per person.

### Tokens

- `POST /me/push-token { token, platform }` on start-up after permission; replace on change. Only `ExponentPushToken[…]` / `ExpoPushToken[…]`, platform `ios` / `android`. Upsert by token: a token another user had (shared or resold phone) moves to the caller.
- **A device is a session** (a phone, signed in): Redis remembers each session's token (`push-token:session:{sid}`, the session's TTL), so a new token from the same session replaces the old one, and sign-out removes it. At most 10 tokens per user; the least recently seen go first.
- `DELETE /me/push-token` (`{ token }`, or no body for this session's token) on sign-out. `POST /auth/sign-out` also removes the session's token, as a backstop.
- Remove tokens Expo reports as `DeviceNotRegistered`: at once from a send's ticket, or from its receipt (read 15 minutes after the send by the `receipts` job, every 5 minutes, for up to a day). Only the row the push went to: same user, and `lastSeenAt <= sentAt` (every `POST /me/push-token` sets `lastSeenAt`). A token registered again since the send (a reinstall) or moved to another account is kept.
- **Token takeover is an accepted risk** (Phase 4 decision D): registering a token another account holds moves it to the caller, so a shared or resold phone gets the new owner's pushes. The cost: someone who learns another phone's Expo token could register it to their own account, and that phone would stop getting its owner's pushes (and get theirs) until it registers again on the next start-up. Pushes carry no private text, and Expo only delivers to the device that really has the token, so nothing is read by the wrong person; we accept this rather than break the shared / resold-phone case.
- Global switches are in `Preferences` (synced). Per-circle switches are `CircleMember.notifyFinishes` / `notifyNudges` / `notifyEvening`, set with `PATCH /circles/:id/me/notifications` (block 4.4).

### Circle evening (block 4.9)

Once an hour (minute 1, UTC) the `circle-evening` job picks the stored time zones that are in their 23:00 hour (end of day, the user's decision; the app's own "streak ends tonight" alert is at 20:00), then pages through only the members in those zones who turned the circle's `evening` switch on (off by default), are doers, still in the circle, have Circle activity on and a device. The boards for each page come from one `computeBoards` call. A member who isn't done or covered today (on their own calendar, the board's rules: the challenge's track, Prayer with no challenge) gets `circleEvening`, push only: "3 of 5 done, your turn" / "<circle> · There's still time before midnight.", `/circles/:id`, where 3 and 5 are the board's done and counted doers. One push per circle a member is in; supporters and members already done get nothing. Nothing is sent for a circle where nobody is done yet (0 of N), or once its challenge is past its last day (`startedOn` + `Challenge.days` − 1) on the member's own calendar; a circle with no challenge has no last day and keeps getting it.

Exactly once per member, circle and local day: each one is claimed in Redis first (`SET NX` on `circle-evening:{circleId}:{userId}:{day}`, 48 h), then queued through `notify` in one transaction per circle. A failed transaction releases its claims and the job retries; a crash between the two loses that push for the night rather than sending it twice. (The outbox's batch key `evening:{circleId}:{day}` only guards rows still `PENDING`.)

### Inbox

`GET /me/inbox?cursor=…&limit=…` returns the caller's server items, newest first, dismissed ones left out, in the app's `InboxItem` shape with `createdAt` (ISO) in place of `minutesAgo`. Read and dismissed state syncs through `InboxItem.readAt` / `dismissedAt` (sync type `inboxItem`, read / dismiss only). Every item the app shows exists on the server: circle items come from `notify`, and a milestone's badge is made when the `milestone` change is first stored (same text as the app's `claimMilestone`). The app's bundled demo items go away.

Local notifications (daily reminder, "streak ends tonight") stay on the phone.

---

## 10. Sermons sync

A repeatable BullMQ job once a week (admins can also run it now from the panel):

1. Page through `playlistItems.list` (50 per page) for the CCI playlist.
2. `videos.list?part=contentDetails,status,snippet` for each batch of 50 IDs.
3. Skip private, deleted and Shorts (under 60 seconds, or `#shorts` in the title or description and 3 minutes or shorter).
4. For each video: clean the title (`title-cleaner.ts`), work out series and part, guess the topic (`topic-guesser.ts`) **unless** `topicSource = ADMIN`.
5. Upsert by video ID. Only write when something changed.
6. Videos no longer in the playlist get `removedAt` (soft delete).
7. Flag `embeddable = false` instead of skipping, so admins can see which ones need fixing at the church.
8. Write a `SermonSyncRun` row with counts or the error.

`GET /sermons` returns the list newest first with an `ETag`, excluding removed and non-embeddable videos. About 10 quota units per run. CCI posts sermons weekly, so a weekly run is enough; when a sermon needs to show sooner, staff use "run now".

The title cleaner and topic guesser are pure functions with unit tests built from real titles in the playlist.

---

## 11. Bible

- **Launch:** the app uses the bundled public-domain KJV. The server doesn't serve Bible text.
- **Later:** other translations from YouVersion through `youversion.provider.ts`, with the App Key on the server, responses cached in Redis (chapters for 30 days). Check YouVersion's licence terms before caching longer or allowing offline downloads.
- Reference helpers (`src/common/utils/usfm.ts`): parse and format `JHN.3.16`, ranges, book order, and book → section (Law, History, Poetry & Wisdom, Major Prophets, Minor Prophets, Gospels, Church History, Letters, Prophecy).

---

## 12. Personal word of the day (the algorithm)

Goal: every morning, each user gets **one verse picked for them** and **one friendly line saying why**, based on what they've been reading, praying about and watching. The same verse shows all day on Today, the full screen, the widget and the morning notification.

### 12.1 Guardrails

- **The verse only ever comes from the curated library** (`Verse` table): 2,000–5,000 verses chosen by people, each with themes and a short `thought`. The algorithm never generates or quotes scripture itself.
- **The library is reviewed once by a pastor** (CCI) before launch, and verses are reviewed when added. Only verses with `status = APPROVED` can be picked; the admin panel handles review. This avoids promise verses being used out of context.
- **The reason never quotes private text.** It says "praying about provision", never "praying about your rent".
- **Opt-in by default with a clear off switch** (`Preferences.personalWordOptIn`). Off, or not enough history → the shared daily list (`source = SHARED_LIST`, `reason = null`).

### 12.2 Themes

A fixed list, used for verses, prayer points, sermons and books. Start with:

`anxiety`, `peace`, `provision`, `work`, `healing`, `strength`, `waiting`, `guidance`, `family`, `marriage`, `children`, `friendship`, `forgiveness`, `purity`, `faith`, `courage`, `grief`, `comfort`, `thanksgiving`, `praise`, `purpose`, `wisdom`, `protection`, `restoration`, `love`, `obedience`, `hope`, `joy`

Each theme has a label for reasons ("provision" → "God's provision", "work" → "your work").

### 12.3 Where themes come from

| Signal                                   | How it becomes themes                                                                              | Weight           |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------- | ---------------- |
| Prayer point saved                       | Classified at save time by keyword list, stored in `PrayerPoint.themes`                            | 3.0 per theme    |
| Prayer point answered                    | `thanksgiving`, `praise`                                                                           | 2.0              |
| Prayer point still waiting after 30 days | `waiting`, `faith`, `hope`                                                                         | 1.0              |
| Sermon watched                           | Sermon topic → themes (finance → `provision`, `work`; family → `family`, `marriage`; …)            | 1.5              |
| Chapters read                            | Book → themes (Psalms → `comfort`, `praise`; Proverbs → `wisdom`; James → `faith`, `obedience`; …) | 1.0 per day read |
| Circle challenge                         | `prayer-21` → `faith`, `strength`; `thanks-40` → `thanksgiving`                                    | 1.0              |
| Onboarding choices                       | Tracks picked → starting themes                                                                    | 0.5 (baseline)   |
| "This spoke to me"                       | The verse's themes                                                                                 | +2.0             |
| Saved / shared                           | The verse's themes                                                                                 | +1.0             |
| Skipped                                  | The verse's themes                                                                                 | −0.5             |

**The prayer point classifier** (`theme-classifier.ts`) is a keyword list: whole words, `*` stems and multi-word phrases. Prayers are addressed to God, so many keywords have a second meaning; a wrong tag would surface as "Because you've been praying about …", so each theme can list **"not this theme" phrases** (`NOT_THIS_THEME`): a keyword match for that theme that overlaps one of them is ignored (other themes still see those words). Current rules:

- A child who died or was lost ("my son died", "lost our baby") is `grief`, not `children`.
- God as Father ("You are my Father", "Father God", "God of our fathers", "my father in the Lord") is not `family`; nor are "Mother Mary" and "a mother in Israel".
- The believer as God's child ("Your children", "as Your daughter", "sons and daughters for Your kingdom", "like a baby", "pregnant with vision") is not `children`.
- Other temptations and addictions (gossip, social media, drink, money), and "purify my motives", are not `purity` (which means sexual purity verses).
- Idioms "sick and tired", "sick of …", "ill-equipped", "ill at ease" are not `healing`.
- "let's go" is read as "let us go", not "let go" (`forgiveness`); "lust after money" is not `provision`.

Prefer adding a phrase to a list over changing the matcher. `theme-classifier.spec.ts` holds the realistic cases and `theme-classifier.adversarial.spec.ts` the prayers-to-God cases.

### 12.4 The user's theme profile

For each theme, the score is the sum of its signal weights, each multiplied by how recent it is, with a **7-day half-life**:

```
score(theme) = Σ weight × 0.5 ^ (ageInDays / 7)
```

So a prayer point from today counts fully, one from last week half, one from a month ago very little. Scores are recalculated nightly and stored in `UserThemeScore`, then scaled so the top theme = 1.0.

### 12.5 Scoring each verse

For every approved verse:

```
score(verse) =
    1.0 × Σ profile[theme] for the verse's themes   (best 2 themes only, so long theme lists don't win)
  + 0.6 × reading bonus      1.0 if in the book they're reading, 0.5 if in the same section
  + 0.4 × season bonus       1.0 if the verse matches the season (Advent, Easter, New Year)
  + 0.8 × moment bonus       see below
  − 2.0 × repeat penalty     1.0 if shown in the last 90 days, 0.5 if in the last 180
```

**Moment bonus** (only one applies, in this order):

| Moment                              | Themes boosted                    |
| ----------------------------------- | --------------------------------- |
| Missed yesterday                    | `restoration`, `hope`, `strength` |
| Hits a milestone today (7, 30, 100) | `joy`, `praise`                   |
| Answered prayer in the last 3 days  | `thanksgiving`, `praise`          |
| A prayer point waiting 30+ days     | `waiting`, `faith`                |

### 12.6 Picking

- Take the **top 5** verses by score.
- Pick one with a weighted random choice (higher scores more likely), using `hash(userId + date)` as the seed. So it isn't always the same "best" verse, but asking twice on the same day gives the same answer.
- Save it to `WordOfTheDay` with the winning signals in `signals` (for tuning).

### 12.7 The reason line

Pick the signal that added the most to the winning verse and fill a template:

| Biggest signal  | Reason                                                       |
| --------------- | ------------------------------------------------------------ |
| Prayer themes   | "Because you've been praying about {theme label} this week." |
| Reading         | "You're reading through {book}. Here's a word from it."      |
| Sermon          | "Picking up from {sermon topic}, this week's sermon theme."  |
| Missed day      | "A fresh start for today."                                   |
| Milestone       | "{n} days with God. Here's a word to celebrate."             |
| Answered prayer | "God answered. A word of thanks for today."                  |
| Season          | "A word for {season}."                                       |

Later, an AI can rewrite the line to sound warmer, but only from the template's facts (theme label, book, topic), never from private text, and the template stays as the fallback.

### 12.8 When it runs

- A repeatable job every hour picks users whose local time is **02:00** and computes their word for that day.
- If the app asks before it's ready (new user, job delay), `GET /me/word-of-the-day` computes it on the spot and saves it.
- New users with fewer than 3 days of activity get the shared list.

### 12.9 Endpoint

`GET /v1/me/word-of-the-day?date=YYYY-MM-DD` → the shape in the handoff doc (`date`, `ref`, `book`, `chapter`, `verse`, `verseEnd`, `text`, `translation`, `thought`, `reason`).

`POST /v1/me/word-of-the-day/feedback { verseId, kind }` with `kind` one of `spoke_to_me`, `saved`, `shared`, `skipped`.

### 12.10 Getting smarter (later)

- **Step 2, meaning-based matching:** store an embedding for each verse and each prayer point's themes in Postgres with `pgvector`, so "worried about my job" matches "be careful for nothing" without sharing words. Add it as one more term in the score.
- **Step 3, tuning:** use `VerseFeedback` and the saved `signals` to adjust the weights. Track one number: the share of words that get "This spoke to me" or a save.

---

## 13. Smart quick actions on Today

The 3–4 buttons at the top of Today, chosen from the user's situation.

**Decision: compute these on the phone.** All the data is already local, it must work offline, and it changes minute to minute (quiet time, done tracks). The server doesn't need an endpoint. The rules live in the app (`src/lib/quick-actions.ts`), and the server only supplies data through sync.

Rules, highest priority first; show the first 4 that apply:

| Situation                                          | Button                        | Opens                         |
| -------------------------------------------------- | ----------------------------- | ----------------------------- |
| Evening, streak at risk, nothing done              | **Quick 5-min read**          | Today's chapter               |
| Within an hour of quiet time, Prayer not done      | **Pray {n} min**              | `/prayer/session`             |
| Bible not done                                     | **Continue {book} {chapter}** | Reader                        |
| Circle member not done, not nudged today           | **Nudge {name}**              | Circle board                  |
| Sermon watched, no notes                           | **Finish sermon notes**       | Sermon notes                  |
| Prayer point waiting 30+ days, not asked this week | **Has God answered this?**    | The point                     |
| Word of the day not opened                         | **Pray this verse**           | Prayer session with the verse |
| Active reading plan day not done                   | **Day {n} of {plan}**         | Plan                          |

Later, the order can learn from which buttons people tap (log taps locally, sync counts), but the fixed order is fine for launch.

---

## 14. Jobs

All jobs run in the worker process (`npm run start:worker`) on BullMQ.

| Job                   | When                            | Does                                                                                                            |
| --------------------- | ------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `sermon-sync`         | Weekly, plus "run now"          | Section 10                                                                                                      |
| `push-sender`         | Every 5 s; receipts every 5 min | Sends `PushOutbox` rows; reads Expo receipts and removes dead tokens                                            |
| `word-of-the-day`     | Hourly, users at local 02:00    | Section 12                                                                                                      |
| `theme-scores`        | Inside `word-of-the-day`        | Recomputes `UserThemeScore`                                                                                     |
| `tombstone-cleanup`   | Daily                           | Hard-deletes tombstones stored (`tombstonedAt`) over 90 days ago; records the purged `rev` per user (section 3) |
| `email-token-cleanup` | Daily                           | Removes expired `EmailToken` rows; `PushOutbox` rows settled 30 days ago; invite codes expired 30 days ago      |
| `circle-evening`      | Hourly, members at local 23:00  | "3 of 5 done, your turn" for members who allow it (section 9, "Circle evening")                                  |
| `engagement`          | Daily, 03:00 WAT                | Recomputes `UserEngagement` (last active, segment, streak) for everyone                                         |
| `campaign-sender`     | Continuous                      | Sends scheduled campaigns, applies opt-outs and the weekly cap                                                  |

Every job is safe to run twice.

---

## 15. API conventions

- **Versioned paths:** `/v1/...`. Old app versions keep working; `GET /app-status` (`minVersion`) forces updates only for breaking changes.
- **Response envelope:** `{ data }` on success; `{ error: { code, message } }` on failure. `message` is friendly and shown as is; `code` is for the app's logic (`INVITE_INVALID`, `CIRCLE_FULL`, `DATE_TOO_OLD`, `EMAIL_IN_USE`, `WRONG_CREDENTIALS`, `GAP_LIMIT_REACHED`, `SESSION_NOT_FINISHED`).
- **The app unwraps `data` for every endpoint**, including `GET /v1/app-status` and `GET /v1/sermons` (`{ data: { minVersion, … } }`, `{ data: { playlistId, sermons } }`). A client that reads the body directly (as the app's planned `fetchAppStatus` does) sees no `minVersion` or `maintenance` and must be changed to read `body.data`.
- **Idempotency:** `Idempotency-Key` header on actions that create something (nudge, gap, amen, pray, create circle, add request), marked `@Idempotent()`. 8–128 of `A–Z a–z 0–9 _ -` (a UUID); required on those routes (missing or malformed → `400 IDEMPOTENCY_KEY_INVALID`). The first successful response (status and body) is stored in Redis for 24 hours, per user and route (the matched route pattern with its params filled in, so `/v1/circles/`, `/v1/Circles` and `/v1/circles` share one record; `canonicalRoutePath`) (the body encrypted with the caller's data key, context `idempotency.response`, since a circle response carries testimonies and requests), and replayed for the same key with `Idempotent-Replayed: true`. Still running → `409 REQUEST_IN_PROGRESS`; same key with a different body or query → `422 IDEMPOTENCY_KEY_REUSED`. Errors (4xx and 5xx) are not stored, so a retry with the same key runs again. Redis down → `503 AUTH_UNAVAILABLE` (fail closed).
- **Validation:** Zod schemas in each module's `dto/`, shared with the app where possible.
- **Body errors:** a JSON body over Express's 100 KB limit (2 MB for `POST /sync/push` only) is `413 PAYLOAD_TOO_LARGE`, JSON that doesn't parse is `400`, and any other error carrying a 4xx `status` keeps it. These are the client's fault: never a 500, never logged as errors or sent to Sentry.
- **Pagination:** cursor-based (`?cursor=…&limit=…`) for lists that grow (inbox, testimonies, requests).
- **Swagger** at `/docs` outside production.
- **Rate limits:** default 120 requests a minute per user; tighter on auth and invites. Invite look-up and accept (`GET /invites/:code`, join): 10 an hour per user **and** 30 an hour per IP (an IPv6 address counted by its /64, which one phone or home line usually holds whole), because codes are short (about 920,000 possible) and a look-up shows the circle's name. Public reads (`GET /app-status`, `/sermons`, `/sermons/today`, `/plans`, `/challenges`) and `/health` are not limited: many phones share one IP on church Wi-Fi. If Redis is down the limiter fails open (requests go through, a warning is logged) rather than answering 500.

---

## 16. Account deletion

`DELETE /v1/me { password }` (or a fresh Google/Apple sign-in for accounts without a password), in this order. **Fresh** means the provider token's `iat` is within the last 5 minutes (a minute of clock skew into the future is allowed); an older token, or one without `iat`, is `REAUTH_FAILED`. The same holds for confirming an email change with a provider (`PATCH /me`). Normal sign-in doesn't check this.

1. Revoke Sign in with Apple, if linked. If Apple fails, deletion goes on and a retry job (`apple-revoke`, the token sealed with a one-off key wrapped by the master key) revokes it later. The job retries Apple 5xx and network errors; a seal that can't be opened, or Apple answering `400 invalid_grant` / `invalid_client`, fails at once (BullMQ `UnrecoverableError`), since retrying can't help. The token is never logged.
2. For each circle the user owns: pass ownership (oldest admin, then oldest member, who is told) or delete the circle if empty. Done inside the deletion transaction, before the user row goes, the same way as leaving (`handOverCirclesOf`, block 4.5); a circle where they were the only member is deleted.
3. Remove their circle memberships, requests, testimonies and Amens.
   Other people's **past inbox items keep the deleted user's display name** (e.g. "Ada nudged you", "Ada and 2 others prayed for your request"): the text was made when it happened and is the recipient's own row (Phase 4 decision E). Only the name, as it was in the text; no email, nothing else of theirs.
4. Delete push tokens and all sessions.
5. Delete the user row; their own data cascades and their data key goes with it. Rows that must outlive the user keep their place with the user set to `null`: `AuditLog` (actor and target) and `CampaignRecipient`, so the audit trail and campaign counts stay correct.
6. Send the "account deleted" email.

No 30-day soft delete for launch: the app tells the user it's permanent, and Apple expects deletion to actually happen.

---

## 17. Testing

- **Unit tests** for the pure logic: streaks, grace days, date checks, counting rules, title cleaner, topic guesser, word-of-the-day scoring and reasons.
- **Shared streak cases:** one JSON file of examples (inputs and expected streak), used by both the app's and the server's tests, so the two never disagree.
- **E2E tests** (`test/`) against a real Postgres and Redis in Docker: sign-up/sign-in, sync push/pull with two "phones", circles (join race, gap rules, nudge limit), account deletion.
- CI runs lint, type check, unit and e2e tests on every pull request.

---

## 18. Not for launch

- YouVersion translations (bundled KJV is enough).
- Personal word of the day step 2 and 3 (embeddings, tuning).
- AI-written reasons.
- The church portal (section 20). The data model is in place so stage 1 doesn't need rebuilding.
- Leaderboards.

---

## 19. Admin panel (Lamba staff)

A web app (Next.js, separate repo `lamba-admin`, same pattern as `tendero-frontend`) that talks to this API under `/v1/admin/*`. Designs to come.

### Who can use it

Staff are normal users with `User.staffRole` set. Each route declares the roles it allows (`@Staff('MODERATOR')`):

| Role             | Can                                                               |
| ---------------- | ----------------------------------------------------------------- |
| `SUPER_ADMIN`    | Everything, including staff roles and app status                  |
| `MODERATOR`      | Reports, circles, users (no deletes of staff)                     |
| `CONTENT_EDITOR` | Sermons, challenges, verse library, today's sermon                |
| `SUPPORT`        | Read users and circles, resend emails, sign a user out everywhere |

Staff sign in with email + password and **must** use two-factor (TOTP, as in Tendero). Admin sessions last 12 hours, not 30 days.

### Areas

| Area          | Endpoints (under `/v1/admin`)                                                                                                                                     | Notes                                                                                                                                                |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Overview      | `GET /overview`                                                                                                                                                   | Daily / weekly active users, sign-ups, streak keep rate, prayer minutes, chapters read. Computed from `DayTrack` and `UserEngagement`, cached 10 min |
| Users         | `GET /users?q=`, `GET /users/:id`, `POST /users/:id/sign-out-all`, `DELETE /users/:id`                                                                            | Detail shows account, sign-in methods, engagement, circles. **Never** prayer text, journal or notes                                                  |
| Circles       | `GET /circles?q=`, `GET /circles/:id`, `POST /circles/:id/close`, `POST /circles/:id/transfer`, `DELETE /circles/:id/members/:userId`                             | The board (done / not yet) and member list; shared requests and testimonies only through reports                                                     |
| Challenges    | `GET/POST/PATCH /challenges`, `POST /challenges/:id/feature`                                                                                                      | Featured challenges show as "This week" in the app                                                                                                   |
| Sermons       | `GET /sermons`, `PATCH /sermons/:id` (topic, series, preacher, hidden), `GET /sermon-sync-runs`, `POST /sermon-sync-runs` (run now), `PUT /settings/today_sermon` | Setting a topic sets `topicSource = ADMIN` so the sync never overwrites it                                                                           |
| Verse library | `GET/POST/PATCH /verses`, `POST /verses/:id/approve`, `GET /verses/stats`                                                                                         | Stats: how often picked, "spoke to me" rate                                                                                                          |
| Reports       | `GET /reports?status=OPEN`, `POST /reports/:id/action`, `POST /reports/:id/dismiss`                                                                               | Actions: hide content, remove member, close circle, suspend user                                                                                     |
| Messages      | `GET/POST /campaigns`, `POST /campaigns/:id/send`, `POST /campaigns/:id/cancel`                                                                                   | Staff campaigns (`orgId = null`) to segments, e.g. everyone `INACTIVE`                                                                               |
| App status    | `GET/PUT /settings/app_status`                                                                                                                                    | Feeds `GET /app-status` (maintenance, `minVersion`)                                                                                                  |
| Audit log     | `GET /audit?actor=&action=`                                                                                                                                       | Read-only                                                                                                                                            |

### What "influencing circles" means

Staff can **shape and moderate** circles: feature challenges, close abusive circles, remove members, transfer ownership when an owner disappears. Staff **cannot read private prayer content**: it's encrypted per user and no admin endpoint decrypts it. Shared requests and testimonies are visible to staff only when someone reports them (the report links to the item).

### Reporting in the app

`POST /v1/reports { targetType, targetId, reason, note? }` from any testimony, prayer request, circle or member. One open report per reporter per target. Three open reports on the same item hide it automatically until a moderator looks.

### Audit

Every admin write, and every view of a user's detail page, writes an `AuditLog` row. Super admins can see who looked at what.

---

## 20. Church portal (planned)

Not for launch. The tables exist now so stage 1 doesn't need rebuilding, and so the app can show "Join your church" as soon as it's ready.

### The idea

A church signs up, is reviewed by Lamba staff, and its admins get a portal (same web app, different area) to see their members, find people who have gone quiet, reach out, and run church-wide challenges.

### Members choose to join

- In the app: **Settings → Church → Join with a code** (`Organization.joinCode`), or accept an email/phone invite (`OrgInvite`).
- Before joining, the member sees exactly what the church will see and taps "Join". That creates `OrgMember` with `consentedAt` and `consentVersion`.
- They can leave any time (`leftAt`); the church stops seeing them immediately.
- This consent is the legal basis under the NDPA: churches only see people who agreed, and only what they agreed to.

### What a church sees (consent version "2027-01")

- Name, email, campus, joined date.
- Last active day, engagement segment, current streak, which tracks they use (from `UserEngagement`).
- Whether they joined a church challenge, and the challenge's totals.

### What a church never sees

Prayer points, journal, "What God said" notes, sermon notes, highlights, circle boards, testimonies, or what anyone read or watched. **Whether, not what.**

### Engagement segments

Computed daily into `UserEngagement` by the `engagement` job:

| Segment    | Rule                             |
| ---------- | -------------------------------- |
| `NEW`      | Joined Lamba in the last 14 days |
| `ACTIVE`   | Last active in the last 7 days   |
| `SLIPPING` | Last active 7–14 days ago        |
| `INACTIVE` | 14–30 days ago                   |
| `LAPSED`   | 30+ days ago                     |

### Portal areas (under `/v1/org/:orgId/*`)

| Area       | Who                      | Does                                                                     |
| ---------- | ------------------------ | ------------------------------------------------------------------------ |
| Overview   | All admins               | Members, active this week, by segment and campus, challenge totals       |
| Members    | All admins               | List with filters (segment, campus, track), search, export CSV           |
| Reach out  | Owner, Pastor, Follow-up | Email or push a segment ("We miss you" to `INACTIVE`), see sent / opened |
| Challenges | Owner, Pastor            | Start a church challenge (`OrgChallenge`), see joins and daily totals    |
| Sermons    | Owner, Pastor            | Connect the church's YouTube playlist; the sync job runs per church      |
| Settings   | Owner                    | Name, logo, campuses, join code, admins and roles                        |

### Guards

- `OrgAdminGuard` checks the signed-in user has an `OrgAdmin` row for `:orgId` with an allowed role. **Every** query in the org module filters by `orgId` and by `OrgMember.leftAt IS NULL`.
- Suspended organisations (`status = SUSPENDED`) can't use the portal or send messages.
- Viewing the member list and every campaign send write `AuditLog` rows with `actorType = ORG_ADMIN` and `orgId`.

### Messaging rules

- Only to members with `OrgMember.messagesOptIn` and `Preferences.notifyChurch` on.
- **Weekly cap: at most 2 church messages per person per week, across all churches** (checked from `CampaignRecipient.sentAt`). Extra recipients are `SKIPPED`.
- Emails go through Resend from Lamba's domain, with the church's name as the sender name, and an unsubscribe link that turns off `messagesOptIn` for that church.
- Push uses the same outbox and worker as section 9, channel `church`.

### Sermons for several churches

`Sermon.orgId` and `SermonSyncRun.orgId` let each church sync its own playlist. CCI becomes the first organisation; today's single playlist is just its `youtubePlaylistId`. Members see their church's sermons first.

### Later

- Church sign-up with verification documents and plans or pricing.
- Church announcements and devotional picks in the app.
- Small-group leaders as a lighter admin role.

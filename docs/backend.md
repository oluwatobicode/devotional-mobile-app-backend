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
- Each change is applied or refused on its own. A refusal (`rejected[]`, with a code from `messages.config.ts`: `VALIDATION_FAILED`, `UNKNOWN_CHANGE_TYPE`, `DATE_TOO_OLD`, `DATE_IN_FUTURE`, `GRACE_DAY_LIMIT`, `ID_TAKEN`, `UNKNOWN_SERMON`, `UNKNOWN_PLAN`, `UNKNOWN_INBOX_ITEM`, `PRAYER_NEEDS_SESSION`, `CLOCK_AHEAD`, `KEY_UNAVAILABLE`, `SYNC_LIMIT_REACHED`) never fails the rest. (A whole push can only fail as a request: `400 VALIDATION_FAILED`, `401` (checked before the body is parsed), `413`, `429`, `503 SERVER_BUSY` (below), or `409 IMPORT_ALREADY_DONE` / `IMPORT_WINDOW_CLOSED` for a first sign-in upload that is too late, below.) `applied` counts the accepted ones, including those that were already there.
- `rev` in the push answer is the highest `rev` among the user's rows after the push. It is not a pull cursor (other phones' rows between the phone's cursor and it would be skipped); the phone keeps pulling from its own cursor.
- **Pull** returns every row for this user with `rev > since`, in `rev` order, 1,000 at a time (`limit` can ask for fewer), including tombstones (`op: "delete"`). When `hasMore` is true, pull again with `since` = the returned `rev`. When the answer has `resync: true`, the phone missed deletes that are gone now: it pulls everything again from `since=0` (section "Tombstones and resync" below).
- The app pulls on start-up, on foreground, after a push, and when a push notification says something changed.
- A fresh install pulls with `since=0` to get everything.
- Limits per user: 60 pushes and 120 pulls a minute.
- **Storage caps per user (block 6.4):** at most **3,000 prayer points** and **10,000 prayer sessions** stored (tombstones count until the cleanup purges them), far above real use (the load test's heavy six months: about 25 points and 80 sessions). The other types are bounded by what they are keyed on (days, chapters, verses, sermons, plans). Past a cap, a change that would add a row is refused alone with `SYNC_LIMIT_REACHED` ("You’ve saved as many of these as Lamba can keep. Delete some old ones to save new ones."); edits and deletes of rows the server already has still apply, and the rest of the push goes on. The count is taken once per push, under the user's sync lock (`rowReserver` in `sync.service.ts`, limits in `SYNC_ROW_LIMITS`).

**One transaction per push.** The whole push runs in one transaction that holds the user's sync lock (`withUserSyncLock`), and each change runs in its own savepoint: a refused change (or one that hits a database error such as a clashing id) is rolled back alone. A change whose row was purged by the cleanup job between the applier's read and its write (Prisma `P2025`; cleanup takes no user lock) is rolled back and applied once more, which now creates the row. The lock is taken once, a crash half-way leaves nothing behind (the phone's retry is harmless: every type merges idempotently), and the `rev` and `streak` in the answer are read in the same transaction, so they describe exactly what was committed. A push may wait for another phone's push to finish, but **at most 5 seconds** for the lock (`SYNC_LOCK_WAIT_MS`, a `lock_timeout` set for that one statement, block 6.4): past it the push is `503 SERVER_BUSY` with `Retry-After: 3` and nothing is applied, so a few phones of one user can't hold pool connections for long. Once it has the lock the transaction allows 60 seconds. The lock is still the first thing the push takes, so the lock order below is unchanged.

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
- **Rate limits:** sign-in 5 failures → 15-minute pause per email + IP (an IPv6 address counted by its /64); **20 failures per email from all IPs together → that email is paused for an hour** (block 6.4), counted for any email, known or not, with the same `429 TOO_MANY_ATTEMPTS` answer, so it says nothing about which accounts exist. A successful sign-in clears both counts; a password reset clears every count for the email. Forgot-password 3 per hour per email.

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
- Each user has a **data key** (random 32 bytes), stored encrypted with the **master key** in `User.dekWrapped`. The wrapping's AAD names the user (`lamba:dek:v2:<userId>`), so a wrapped key copied onto another user's row doesn't unwrap; the user id is therefore chosen in code before the row is created. The old unbound wrapping (`lamba:dek:v1`) is no longer accepted (block 6.4, L2): such a key fails to unwrap like a tampered one. The dev and test databases were checked first: every key there was already v2.
- Detached seals (a value that must outlive its user's key for a while, e.g. the Apple token in a revoke retry job) use a one-off key wrapped with AAD `lamba:detached-key:v1`, so a user's wrapped key can't stand in for one, or the other way round.
- The master key comes from the environment (`ENCRYPTION_MASTER_KEY`) at first, and can move to a cloud key service later without changing the data.
- Stored values carry a version byte, so keys can be rotated.
- Deleting a user deletes their rows and their data key from the live database. On the VPS (block 6.4, M6), nightly dumps are encrypted on the box to a key kept off it, shipped to object storage and kept about 30 days; a deleted account lives on in them until they expire, which the privacy policy must say. The env file and master key are never in the same backup ([runbook-notes.md](runbook-notes.md) §7).

**Not encrypted:** data that isn't free text: done days, grace days, chapters read, Bible position, highlights, bookmarks, sermon progress, preferences. The server needs these in plain form for streaks, boards and the word of the day.

**Contexts.** Each encrypted field has its own context (in the AAD), so a ciphertext moved to another column doesn't decrypt: `prayerPoint.text`, `prayerPoint.testimony`, `prayerSession.note`, `sermonNote.stoodOut`, `sermonNote.action`, `sermonNote.verses`, and for what members share with a circle (block 4.8, always the author's key) `circleTestimony.answered`, `circleTestimony.text`, `circleRequest.text`. Sermon note verses are typed freely in the app, so they are user-written text: stored as one encrypted JSON list (`SermonNote.versesEnc`). Prayer point verses are real references picked or checked by the app, stored plain (`PrayerPointVerse`), like highlights. Empty optional texts are stored as `null`. A context is part of the stored data's identity: never rename one without migrating the data. Every blob is `version | iv | tag | ciphertext`, and the version byte is covered by the AAD too (`common/crypto/aes-gcm.ts`).

**What the algorithm may use:** when a prayer point is saved, the server reads it in memory once to work out its **themes** (section 12) and stores only those tags in `PrayerPoint.themes`, unencrypted (the word of the day reads them; they say "healing", never the words). They are worked out again on every winning edit and cleared on delete. The text itself is never logged, sent to analytics, or shown to anyone else.

**Sharing is a copy:** sharing a point with a circle creates a separate `CircleRequest` with its own text. Editing or deleting the private point doesn't change what was shared, and the circle never reads the private row.

**Shared text in lists (block 4.8):** testimonies and requests are decrypted per request, in memory, for a member of that circle, loading each author's key once per list. A row that doesn't decrypt (tampered, wrong key) is left out of the list and logged by id and error class only, like a private row in a pull. Nothing shared is ever put in a notification. Staff can't read them, except one that someone reported: the moderator's report detail (5.5) decrypts that one item for that view, and the view is audited.

**Logging:** request logs never include bodies for `/sync`, `/me/points` or circle text endpoints. Checked in 3.4b: pino-http logs only the request id, method and path (`src/config/logger.config.ts`; bodies are never serialized), and Sentry's `dataCollection` has `httpBodies: []`, no headers, cookies, query strings or user info (`src/instrument.ts`, unit-tested). An e2e captures every log line while pushing distinctive text and finds none.

---

## 8. Circles

- Small and invite-only: 12 members, 2 for partner circles. No public list or search.
- Invite codes: `LAMBA-XXXX-XXXX`, 8 characters from `A–Z` and `2–9` without `0 O 1 I L` (about 40 bits; block 6.4, M2: 4 characters were guessable). 7-day expiry. Asking for a new code revokes the old one. Codes are case-insensitive, and dashes and spaces are ignored when typed. Codes made before block 6.4 (`LAMBA-XXXX`) keep working until they expire or are renewed; both lengths are accepted.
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
- **Moderation:** `hiddenAt` (set at three distinct open reporters, or by a moderator, block 5.5) leaves a row out of every list, the circle response and the testimony count; Amen, pray and answer are 404. A moderator's unhide or dismissal brings it back.

### Nudges and stand in the gap (block 4.7)

- `POST /v1/circles/:id/nudges { memberId }` and `POST /v1/circles/:id/gaps { memberId, sessionId }`, any member, `Idempotency-Key` required; both return `201` and the circle. Rules in section 5 (items 4 and 6). The app pushes the finished session through sync first; a session the server hasn't seen is `404 SESSION_NOT_FOUND`.
- The member hears about it (`nudge`, `gapCover`; the push respects their `notifyNudges`, the app's "Nudges and stand in the gap" switch). No private text: the session's note never leaves its owner.
- Every circle response carries the viewer's own `nudgedToday` and `gaps: { coveredToday, leftThisWeek }`, and in partner circles `partner.stoodInGap` (`{ note: "", date }`) when the partner covered the viewer today or yesterday. Nothing else about who nudged or covered whom.
- A cover clears the circle's cached board after the commit.

### Challenges and reading plans

The backend owns both lists; the app fetches them and keeps its bundled files only as the first-launch fallback.

- **`GET /v1/challenges`** and **`GET /v1/plans`**: public, the app's shapes (`challenges` in the app's `circles.json`; its `reading-plans.json`), in the app's order (`sortOrder`). An `ETag` (a hash of the body) and `Cache-Control: public, max-age=300`; `If-None-Match` gets 304. Hidden plans are left out.
- **`GET /v1/plans/mine`** (signed in): every plan the caller is on (progress they haven't left), hidden ones included, same shape and order, `Cache-Control: private, no-cache` with an ETag. A new phone of someone on a plan staff hid gets its days from here.
- Seeded from `prisma/data/challenges.json` and `prisma/data/reading-plans.json` (copies of the app's files). The seed upserts every field from the files, writes nothing when a row already matches, and never deletes: circles point at challenges and people have progress on plans. A row staff edited in the panel (`editedAt` set, 5.3) is left as it is. A plan is retired by setting `hidden` (staff, 5.3); a hidden plan still takes progress from people already on it.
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
2. The worker (`push` queue, job `send` every 5 seconds) claims due rows (`PENDING`, `sendAfter <= now`) with `FOR UPDATE SKIP LOCKED`, marking them `SENDING`, so several workers never send one twice; a row left `SENDING` by a dead worker is taken back after 2 minutes. It checks the recipient's switches **at send time** (`Preferences.notifyCircles`, `notifyDailyReminder` or, for staff campaigns, `notifyAnnouncements`, and for circle kinds membership and the member's `notify*`), sends one message per device through Expo, and marks the row `SENT`, `SKIPPED` (switch off, not a member, no device) or `FAILED`. Retryable failures (network, 5xx, 429, rate exceeded) wait 30 s, 1, 2, 4 minutes; the 5th failed try is `FAILED`. Every write after the claim checks `claimedAt` is still ours, so a slow worker whose claim was taken back can't overwrite a newer result.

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
4. For each video: clean the title (`title-cleaner.ts`), work out series and part, guess the topic (`topic-guesser.ts`), except fields staff set in the panel: `topicSource`, `preacherSource` or `seriesSource` (series and part together) `= ADMIN`.
5. Upsert by video ID. Only write when something changed.
6. Videos no longer in the playlist get `removedAt` (soft delete).
7. Flag `embeddable = false` instead of skipping, so admins can see which ones need fixing at the church.
8. Write a `SermonSyncRun` row with counts or the error.

`GET /sermons` returns the list newest first with an `ETag`, excluding removed and non-embeddable videos. About 10 quota units per run. CCI posts sermons weekly, so a weekly run is enough; when a sermon needs to show sooner, staff use "run now".

The title cleaner and topic guesser are pure functions with unit tests built from real titles in the playlist.

---

## 11. Bible

- **KJV:** bundled in the app (public domain), read offline. The server never serves it, and YouVersion doesn't license KJV to our key anyway (403).
- **Other translations (block 6.1):** from the YouVersion Platform API (`https://api.youversion.com/v1`) through `src/modules/bible/youversion.provider.ts`. The App Key (`YOUVERSION_APP_KEY`, optional) is sent server-side in `X-YVP-App-Key` and never logged. Without it the app still boots and both Bible routes answer `503 BIBLE_UNAVAILABLE`.
  - `GET /v1/bible/translations`: the English versions (`language_ranges[]=en`) our key is licensed for. YouVersion's list has no copyright, so each version is read too (`/bibles/{id}`, 5 at a time, cached). A version with no attribution (`copyright`, else `promotional_content`, as YouVersion's SDKs do) is left out; today that drops ASV and CPDV. A small deny-list, `HIDDEN_TRANSLATIONS` in `bible.service.ts` (matched on `abbreviation` **or** `localized_abbreviation`, trimmed, any case), hides TPT (marked "(In Review)" upstream), TOJB2011, WMB and WMBBE (decided 2026-12-16), leaving 14.
  - **One version failing** (`BIBLE_UNAVAILABLE` on its `/bibles/{id}` after the retry) is left out of that answer only: it is logged as a warning by id with the upstream reason (never the key, never Sentry), and the answer is `Cache-Control: private, no-store`, so the phone asks again next time and the version is tried again (an error is never cached). If every version fails, or the list call itself fails, the route answers `503 BIBLE_UNAVAILABLE` (Phase 6 review).
  - `GET /v1/bible/:translation/:book/:chapter`: `/bibles/{id}/passages/{BOOK}.{n}?format=html&include_headings=false&include_notes=false`, turned into plain verses by `passage-html.ts` in one linear pass (splits on the `yv-v` markers, drops labels and headings, decodes entities, joins poetry lines; drops comments, `script` / `style` bodies, NULs and an unclosed trailing tag; tags may hold `>` inside quoted attributes; surrogate entities stay as written). Html over 1 MB is `503 BIBLE_UNAVAILABLE`, never parsed. The list is paged at most 5 pages, de-duplicated by id, and stops when a `next_page_token` repeats. Book and chapter are checked against `src/modules/sync/bible-books.ts` first; a book the version lacks (`books` list) is `404 CHAPTER_NOT_FOUND` without calling YouVersion. A hidden translation is `404 TRANSLATION_NOT_FOUND`; only its (cached) version metadata is read, never the chapter.
  - Signed-in users only, default rate limit (120 a minute per user): unlike plans and sermons, this is licensed text behind a per-key upstream rate limit, so it is not an open proxy.
  - **Made-up translation ids can't spend the quota** (block 6.4, L10): the chapter route answers `404 TRANSLATION_NOT_FOUND` without any upstream call unless the id is in the (cached) translation list, and an upstream 404 (version or chapter) is remembered for 10 minutes (`<cache key>:404`), so the same miss doesn't go upstream again. Outages are never remembered.
- **Licence and caching (YouVersion's "Caching responses" guide):** cache a response only as long as its `Cache-Control` allows (`s-maxage` if present, else `max-age`, less `Age`; Redis is a shared cache); no `max-age`, `private`, `no-cache` or `no-store` → don't reuse it; never store a 5xx; don't hard-code a lifetime; Bible text is "licensed for display, not for download": no bulk downloads, no permanent copies. `public` answers may sit in a shared server cache.
  - So the Redis TTL is **min(our cap, upstream s-maxage or max-age − Age)**. `Age` counts only as a non-negative integer; anything else (negative, junk, too large) means expired: not cached. Caps: chapters 30 days, version metadata and the list 1 day. Seen live (Dec 2026): the list `max-age=3600` (so 1 hour), versions and BSB chapters `86400` (1 day), NIV chapters `3600`. In practice nothing is kept longer than a day.
  - Keys: `bible:v1:list:en`, `bible:v1:version:{id}`, `bible:v1:chapter:{id}:{BOOK}.{n}`; each entry stores its expiry so the answer's `Cache-Control: private, max-age=N` never outlives it (`private, no-store` when upstream allowed no caching). Errors are never cached. Redis errors or a 500 ms timeout count as a miss and the request goes upstream.
  - Offline downloads of licensed translations are not allowed by these terms.
- **Attribution:** "always display a Bible Version's copyright attribution in accordance with the license agreement". Both routes return it as `copyright` (plain text, may contain new lines); the app shows it with the chapter.
- **Errors:** upstream 404 → `CHAPTER_NOT_FOUND` (passage) or `TRANSLATION_NOT_FOUND` (version); 403 (licence not accepted) → `404 TRANSLATION_NOT_FOUND`; 401, 429, 5xx, timeout (8 s), network error, bad JSON or an unexpected shape → `503 BIBLE_UNAVAILABLE`. 500/502/503/504 and network errors are retried once after 250 ms; timeouts, 401 and 429 aren't.
- **Outages stay out of Sentry:** `BIBLE_UNAVAILABLE` is in the error filter's `UNREPORTED_CODES` (`src/common/filters/http-exception.filter.ts`), so it is never sent to Sentry or logged as an error. Instead the filter logs one warning per code at most once a minute per process, with the upstream reason the provider put on the `AppException` (e.g. `YouVersion bibles/111 failed (HTTP 503)`, `(timeout)`, `sent an unexpected shape`, `YOUVERSION_APP_KEY is not set`); the key is never in it. Retries are logged at debug only.
- Reference helpers: `src/modules/sync/bible-books.ts` (USFM codes, chapter counts) and `verse-refs.ts` (book names). There is no `src/common/utils/usfm.ts`.

---

## 12. Personal word of the day (the algorithm)

Goal: every morning, each user gets **one verse picked for them** and **one friendly line saying why**, based on what they've been reading, praying about and watching. The same verse shows all day on Today, the full screen, the widget and the morning notification.

### 12.1 Guardrails

- **The verse only ever comes from the curated library** (`Verse` table): 2,000–5,000 verses chosen by people, each with themes and a short `thought`. The algorithm never generates or quotes scripture itself.
- **The library is reviewed once by a pastor** (CCI) before launch, and verses are reviewed when added. Only verses with `status = APPROVED` can be picked; the admin panel handles review. Verses can be loaded in bulk from a CSV (`npm run verses:import`, section 19), always as `DRAFT`. This avoids promise verses being used out of context.
- **The reason never quotes private text.** It says "praying about provision", never "praying about your rent".
- **Opt-in by default with a clear off switch** (`Preferences.personalWordOptIn`). Off, or not enough history → the shared daily list (`source = SHARED_LIST`, `reason = null`).
- **Turning it off takes effect at once** (Phase 6 fixes): a saved personal word for today or yesterday keeps its verse (the same verse all day) but its row loses the reason and signals (`source = SHARED_LIST`, `reason = null`) and the theme scores are deleted; a saved personal word for a future day (tomorrow, fetched ahead) is replaced by the shared-list verse, like a verse that stopped being approved. The job goes through the same path. The push never held the reason.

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

So a prayer point from today counts fully, one from last week half, one from a month ago very little. Scores are recalculated whenever a word is computed (the 02:00 job, or a GET) and stored in `UserThemeScore`, then scaled so the top theme = 1.0; themes at or below zero (skips) are left out, and an opted-out user's rows are deleted. Signals are read for the last 120 days. As built (6.3): "waiting 30 days" is dated 30 days after the point was saved; "chapters read" counts one signal per book and distinct day among each chapter's first and last read (all `ChapterRead` keeps); circle challenges count while they run and onboarding tracks are a no-decay baseline. The book, topic, challenge and track tables are in `theme-sources.ts`.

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

- Take the **top 5** verses by score (ties by id).
- Pick one with a weighted random choice (weight = score; only positive scores are drawn, and with none the best one), using `sha256(userId:date)` as the seed. So it isn't always the same "best" verse, but asking twice on the same day gives the same answer.
- If the winner has no positive signal to name (no history worth a reason), the user gets the shared list.
- **Reading book** = the Bible position if touched in the last 14 days, else the latest chapter read in 14 days; "same section" = the app's ten Bible sections. **Seasons:** Advent Sunday to 24 December, Palm Sunday to a week after Easter, 31 December to 7 January. **Moments:** "missed yesterday" = no tick and no grace day yesterday but a tick in the week before; "milestone" = a streak of 7 / 30 / 100 ending yesterday; both only once yesterday is over.
- Save it to `WordOfTheDay` with the winning signals in `signals` (for tuning).
- **Verse cache (block 6.4):** the approved library is kept in memory per process for up to 60 s, checked on each use against the count and latest `updatedAt` of approved verses (one small aggregate), so staff edits and database changes show at once. The top 5 are found without sorting the whole library (`topVerses`).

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

Added in 6.3 where the table has no line: a theme whose biggest source is reading → "From your reading in {book}, a word on {theme label}."; challenge, onboarding or feedback → "A word on {theme label} for today."; a same-section reading bonus → "You're reading through {book}. Here's a word from close by."; the waiting moment → the praying line with "waiting on God". Reasons are built only from theme ids, book codes, sermon topics, numbers and seasons (`ReasonFacts`), so no private text can reach them.

Later, an AI can rewrite the line to sound warmer, but only from the template's facts (theme label, book, topic), never from private text, and the template stays as the fallback.

### 12.8 When it runs

- A repeatable job every hour picks users whose local time is **02:00** and computes their word for that day.
- If the app asks before it's ready (new user, job delay), `GET /me/word-of-the-day` computes it on the spot and saves it.
- New users with fewer than 3 days of activity (local days with any tick) get the shared list.
- **Shared list:** the approved verses in a fixed shuffled order (by `sha256(id)`), indexed by the day number: everyone gets the same verse that day, and the whole library goes round before a repeat. In a season with at least 7 season verses, only those.
- As built (6.3): the job runs at minute 1 of every hour (UTC) for stored zones at 02:xx (or the first run past 02:xx when the previous run was before it, i.e. a spring-forward day that skips 02:00, even by two hours as in Antarctica/Troll), for users who aren't suspended and have a push token or a tick in the last 30 days (others get theirs on request). It then queues the **morning push** (`wordOfTheDay`, channel `reminders`, switch `notifyDailyReminder`) for **07:00 local for everyone** (decided 2026-12-16: 06:00 clashed with the app's own 06:00 local reminder); once per day (claimed by `WordOfTheDay.pushQueuedAt`), never after 12:00 local. The push shows the verse reference and text, never the reason (it names prayer themes and shows on a lock screen). With no approved verse the job does nothing and doesn't fail. **Lock order** for the push claim (one transaction): the `User` row `FOR KEY SHARE` first, then the `WordOfTheDay` row (the `pushQueuedAt` claim), then `notify`'s sync lock and the `PushOutbox` insert. Account deletion locks the `User` row before its cascade reaches `WordOfTheDay` and `PushOutbox`, so both take the user first and can't deadlock (Phase 6 review). A user deleted mid-run (no `User` row for the claim, or their word's insert failing on the foreign key) is skipped and counted `gone`, not a failure, so the job doesn't retry or reach Sentry.

### 12.9 Endpoint

`GET /v1/me/word-of-the-day?date=YYYY-MM-DD` → the shape in the handoff doc (`date`, `verseId`, `ref`, `book`, `chapter`, `verse`, `verseEnd`, `text`, `translation`, `thought`, `reason`, `source`). `date` may be yesterday, today or tomorrow on the user's calendar (`400 WORD_DATE_OUT_OF_RANGE`); no approved verse → `404 WORD_NOT_AVAILABLE`. A saved word whose verse stopped being approved is picked again.

`POST /v1/me/word-of-the-day/feedback { verseId, kind }` with `kind` one of `spoke_to_me`, `saved`, `shared`, `skipped` → 204. Only for a verse that was one of the user's words (`404 VERSE_NOT_FOUND`). A NUL in `verseId` is `400 VALIDATION_FAILED`. One row per user, verse and kind: a repeat only refreshes its time.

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
| `engagement`          | Daily, 03:00 WAT (02:00 UTC)    | Recomputes `UserEngagement` (last active, segment, streak, active days in 30, tracks used) for everyone, 1,000 users a batch (section 19, "Engagement"); `npm run engagement:run` runs it once |
| `campaign-sender`     | Every 10 s, plus "send now"     | Starts due staff campaigns (exactly once), writes their recipients, hands each one to the inbox / push outbox with opt-outs applied, 1,000 recipients a tick (section 19, "Overview and campaigns"). The church weekly cap comes with the church portal |

Every job is safe to run twice.

---

## 15. API conventions

- **Versioned paths:** `/v1/...`. Old app versions keep working; `GET /app-status` (`minVersion`) forces updates only for breaking changes.
- **Response envelope:** `{ data }` on success; `{ error: { code, message } }` on failure. `message` is friendly and shown as is; `code` is for the app's logic (`INVITE_INVALID`, `CIRCLE_FULL`, `DATE_TOO_OLD`, `EMAIL_IN_USE`, `WRONG_CREDENTIALS`, `GAP_LIMIT_REACHED`, `SESSION_NOT_FINISHED`).
- **The app unwraps `data` for every endpoint**, including `GET /v1/app-status` and `GET /v1/sermons` (`{ data: { minVersion, … } }`, `{ data: { playlistId, sermons } }`). A client that reads the body directly (as the app's planned `fetchAppStatus` does) sees no `minVersion` or `maintenance` and must be changed to read `body.data`.
- **Idempotency:** `Idempotency-Key` header on actions that create something (nudge, gap, amen, pray, create circle, add request), marked `@Idempotent()`. 8–128 of `A–Z a–z 0–9 _ -` (a UUID); required on those routes (missing or malformed → `400 IDEMPOTENCY_KEY_INVALID`). **Small records only (block 6.4, H3):** a response body up to 8 KB (as JSON) is kept for replay; a bigger one (e.g. a whole circle with long testimonies) keeps only its status and a hash, and its replay answers that status with `{ data: null }` and the header `Idempotent-Body: omitted` (the action is done: the app refetches what it shows). **At most 500 records per user per 24 hours** (a counter that starts with the first record; a request that fails gives its slot back): past it the request is refused with `429 RATE_LIMITED` and `Retry-After` (the seconds left in the window) before it runs, rather than run unprotected, so the app's outbox retries later and nothing is ever created twice. Replays of kept keys still work. Amen and "I prayed for this" are also limited to 60 an hour per user each. The first successful response (status and body, or status and hash) is stored in Redis for 24 hours, per user and route (the matched route pattern with its params filled in, so `/v1/circles/`, `/v1/Circles` and `/v1/circles` share one record; `canonicalRoutePath`) (the body encrypted with the caller's data key, context `idempotency.response`, since a circle response carries testimonies and requests), and replayed for the same key with `Idempotent-Replayed: true`. Still running → `409 REQUEST_IN_PROGRESS`; same key with a different body or query → `422 IDEMPOTENCY_KEY_REUSED`. Errors (4xx and 5xx) are not stored, so a retry with the same key runs again. Redis down → `503 AUTH_UNAVAILABLE` (fail closed).
- **Validation:** Zod schemas in each module's `dto/`, shared with the app where possible.
- **NUL (`\u0000`):** Postgres text and jsonb can't store it, so it is `400 VALIDATION_FAILED` ("Text can’t contain a NUL character (\u0000).") instead of a 500: `ZodValidationPipe` refuses it anywhere in a validated body, query or param; a global `NoNulPipe` (`APP_PIPE`) refuses it in every query and route param, validated or not; admin cursors refuse it once decoded. `safeString()` (`src/common/utils/no-nul.ts`) is the zod helper for fields also parsed outside HTTP (the verse import reuses the admin verse schema). Exception: `POST /sync/push` (`allowNul`), whose changes are checked one by one so one bad change can't block a phone's outbox; encrypted text keeps a NUL (Phase 6 fixes).
- **Body errors:** a JSON body over Express's 100 KB limit (2 MB for `POST /sync/push` only) is `413 PAYLOAD_TOO_LARGE`, JSON that doesn't parse is `400`, and any other error carrying a 4xx `status` keeps it. These are the client's fault: never a 500, never logged as errors or sent to Sentry.
- **Unreported 5xx:** every other 5xx is logged as an error and sent to Sentry, except codes in `UNREPORTED_CODES` (`BIBLE_UNAVAILABLE`, an expected upstream outage, and `SERVER_BUSY`): those get one warning per code per minute per process, with the `AppException`'s internal `reason` (never sent to the client).
- **`503 SERVER_BUSY` (block 6.4):** load, not bugs. A query that can't get a pool connection in `DATABASE_CONNECT_TIMEOUT_MS` (10 s), a transaction that can't start within its `maxWait` (Prisma `P2028` "Unable to start a transaction") or ran past its timeout, Postgres out of connections or restarting, and a sync push that waited 5 s for the user's lock all answer `503 { code: "SERVER_BUSY" }` with `Retry-After: 3` instead of `500`. The app backs off and retries (same `Idempotency-Key`, same outbox batch). Pool size per process: `DATABASE_POOL_MAX` (default 15, API) and `WORKER_DATABASE_POOL_MAX` (default 8).
- **Prisma errors in logs and Sentry (block 6.4, L4):** their messages can quote query arguments (emails, names), so the filter logs and reports them as name + code + stack only, and Sentry's `beforeSend` blanks the text of every Prisma error type wherever it is captured. Request logs mask invite codes (`/v1/invites/:code`, L5).
- **Pagination:** cursor-based (`?cursor=…&limit=…`) for lists that grow (inbox, testimonies, requests).
- **Swagger** at `/docs` outside production. `NODE_ENV` is required (block 6.4, M3: no default, so a missing value can't silently mean development); production also refuses the public CI secrets, the dev Postgres password and a Redis URL without a password. The API listens on `HOST`, by default `127.0.0.1` in production (behind nginx) and every interface elsewhere.
- **Rate limits:** default 120 requests a minute per user; tighter on auth and invites. Invite look-up and accept (`GET /invites/:code`, join): 10 an hour per user **and** 30 an hour per IP (an IPv6 address counted by its /64, which one phone or home line usually holds whole), because a look-up shows the circle's name (codes are 8 characters since block 6.4; old 4-character codes, about 920,000 possible, still work until renewed). Every per-IP count treats an IPv6 /64 as one address (block 6.4). Public reads (`GET /app-status`, `/plans`, `/challenges`) are not limited: many phones share one IP on church Wi-Fi. `/sermons` and `/sermons/today` allow 600 a minute per IP and the list is served from a 60-second in-process cache (cleared by the sermon sync and staff edits in that process); `/health` allows 60 a minute per IP and runs one real check per process every 5 seconds (block 6.4, M5). If Redis is down the limiter fails open (requests go through, a warning is logged) rather than answering 500.

---

## 16. Account deletion

`DELETE /v1/me { password }` (or a fresh Google/Apple sign-in for accounts without a password), in this order. **Fresh** means the provider token's `iat` is within the last 5 minutes (a minute of clock skew into the future is allowed); an older token, or one without `iat`, is `REAUTH_FAILED`. The same holds for confirming an email change with a provider (`PATCH /me`). Normal sign-in doesn't check this.

1. Revoke Sign in with Apple, if linked. If Apple fails, deletion goes on and a retry job (`apple-revoke`, the token sealed with a one-off key wrapped by the master key) revokes it later. The job retries Apple 5xx and network errors; a seal that can't be opened, or Apple answering `400 invalid_grant` / `invalid_client`, fails at once (BullMQ `UnrecoverableError`), since retrying can't help. The token is never logged.
2. For each circle the user owns: pass ownership (oldest admin, then oldest member, who is told) or delete the circle if empty. Done inside the deletion transaction, before the user row goes, the same way as leaving (`handOverCirclesOf`, block 4.5); a circle where they were the only member is deleted.
3. Remove their circle memberships, requests, testimonies and Amens.
   Other people's **past inbox items keep the deleted user's display name** (e.g. "Ada nudged you", "Ada and 2 others prayed for your request"): the text was made when it happened and is the recipient's own row (Phase 4 decision E). Only the name, as it was in the text; no email, nothing else of theirs.
4. Delete push tokens and all sessions.
5. Delete the user row; their own data cascades and their data key goes with it. **Reports about them** (`Report` with `targetType` `USER` and their id; no foreign key) are deleted in the same transaction, under the item's report lock so none is added meanwhile; reports they made cascade (Phase 5 review). **Reports about their testimonies and requests** go too (under each item's report lock, taken right after the person's), and so do reports about a circle deleted because they were its last member (with its posts' reports). Rows that must outlive the user keep their place with the user set to `null`: `AuditLog` (actor and target) and `CampaignRecipient`, so the audit trail and campaign counts stay correct. **Their id is also stripped from every other audit row's `meta`** (Phase 5 fixes, decided): a user id may only sit in `meta` under a top-level key listed in `AUDIT_USER_ID_KEYS` (`src/modules/admin/audit/audit-meta.ts`: `userId`, `newOwnerId`, `from`, `to`, `targetId`, `itemId`; e.g. `report.view`'s `targetId`, `report.*`'s `itemId` / `userId`, `circle.remove-member`'s `userId` / `newOwnerId`, `circle.transfer`'s `from` / `to`), and deletion sets every top-level value equal to their id to `null` on the rows matching those keys, in one statement (backed by a GIN index on `meta`). The key stays, so a row still shows that someone was there. A new audit row with a user id in `meta` must use one of those keys (a unit test pins the list; an e2e test checks every row the Phase 5 suite writes).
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
| `CONTENT_EDITOR` | Sermons, challenges, reading plans, verse library, today's sermon, campaign drafts (and staff-only test sends) |
| `SUPPORT`        | Read users and circles, resend emails, sign a user out everywhere |

Staff sign in with email + password and **must** use two-factor (TOTP, as in Tendero). Admin sessions last 12 hours, not 30 days.

### Staff sign-in and sessions (block 5.2)

- **Step 1:** `POST /v1/admin/auth/sign-in { email, password }`. Same lockout as the app (5 failures per email + IP → 15 minutes, counted before checking) and the same constant-time password check. Someone who isn't staff gets exactly the wrong-password answer (`401 WRONG_CREDENTIALS`), and the try counts. The answer is never a session: `{ step: 'totp', ticket, expiresIn }`, a single-use ticket (10 minutes; Redis keeps only its SHA-256).
- **First sign-in:** without two-factor on, step 1 answers `{ step: 'totp-setup', ticket, expiresIn, secret, otpauthUri }`. The secret (20 random bytes) is stored encrypted as pending and shown only here; the first right code confirms it and turns two-factor on (`User.totpEnabledAt`). Signing in again before confirming makes a new secret.
- **One-time setup code (Phase 5 review).** The password alone must not be enough to enrol an authenticator, so turning two-factor on also needs `setupCode` in step 2: 12 base32 characters (`XXXX-XXXX-XXXX`, any case, dashes and spaces ignored), valid **24 hours**, stored only as its SHA-256 (`User.totpSetupCodeHash`, `totpSetupCodeExpiresAt`). `npm run admin:create` prints one whenever two-factor isn't on (a new staff member, a promotion, `--reset-totp`), and `PATCH /users/:id/staff-role` returns one (once) when it makes someone staff who hasn't set up two-factor; a new code replaces the old one, and turning two-factor on spends it. Missing, wrong or expired → `401 TOTP_SETUP_CODE_INVALID`, counted toward the 5-try TOTP lockout; the ticket keeps working. Someone with only the password still sees a pending secret in step 1, but can't turn it on (and a later sign-in replaces it). Staff with two-factor already on never need a code.
- **Step 2:** `POST /v1/admin/auth/totp { ticket, code }` → `{ staff: { id, name, email, role }, accessToken, expiresIn, expiresAt }`. RFC 6238, SHA-1, 6 digits, 30-second steps, ±1 step, implemented with `node:crypto` (no dependency; tested with the RFC vectors). 5 wrong codes per staff member → 15 minutes. **Replays:** the last step used is remembered, and a code from that step or an earlier one is refused (`TOTP_REUSED`), atomically, so two requests with one code can't both sign in.
- **Secret at rest:** `User.totpSecretEnc`, encrypted with the staff member's own data key (context `user.totpSecret`, section 7), like everything else stored per user: bound to that row and gone with the account.
- **Sessions:** the same Redis session store as the app, marked `kind: 'admin'`, ending **12 hours after sign-in** (never extended, no refresh token). The staff JWT has audience `lamba-admin`, the app's `lamba-app`: an app token never works on `/v1/admin/*`, and a staff token never works on app routes. Staff sessions are listed with the user's app sessions, so a password reset or change, account deletion, and "sign out everywhere" end them too. `POST /v1/admin/auth/sign-out` ends one; `GET /v1/admin/me` shows who is signed in, their role and when the session ends.
- **Every admin route is staff-only by default.** Any route under `/v1/admin` (decided from the matched route, not the URL as typed) goes through `AdminGuard` instead of the app's session guard, unless marked `@Public()` (only the two sign-in steps). The guard reads `User.staffRole` from the database **on every request**, so a demotion counts at once; someone no longer staff has the session ended (`403 NOT_STAFF`). `@Staff('MODERATOR', …)` lists the roles a route allows, `SUPER_ADMIN` always passes, and a route without `@Staff` is super-admin only. Wrong role → `403 STAFF_ROLE_REQUIRED`. Maintenance mode doesn't block admin routes.
- **First super admin, lost phones:** `npm run admin:create -- --email … [--name …] [--role …] [--reset-totp]` (README). It makes an existing account staff or creates one (password read from stdin, never the command line), and `--reset-totp` clears two-factor and signs the person out everywhere. When two-factor isn't on it prints the one-time setup code (above).

### Areas

| Area          | Endpoints (under `/v1/admin`)                                                                                                                                     | Notes                                                                                                                                                |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Overview      | `GET /overview`                                                                                                                                                   | Users, sign-ups, DAU / WAU / MAU, segments, streaks, circles, prayer minutes, open reports, a 30-day series. Staff accounts never counted. Any staff; cached 10 min (block 5.6, below) |
| Users         | `GET /users?q=`, `GET /users/:id`, `POST /users/:id/sign-out-all`, `POST /users/:id/suspend`, `POST /users/:id/unsuspend`, `DELETE /users/:id`, `PATCH /users/:id/staff-role` | Detail shows account, sign-in methods, suspension, staff role, engagement, counts, circles. **Never** prayer text, journal or notes (block 5.4, below) |
| Circles       | `GET /circles?q=`, `GET /circles/:id`, `POST /circles/:id/close`, `POST /circles/:id/transfer`, `DELETE /circles/:id/members/:userId`                             | Member list with roles, challenge, counts; shared requests and testimonies only through reports (block 5.4, below)                                  |
| Challenges    | `GET/POST/PATCH /challenges`, `POST/DELETE /challenges/:id/feature`                                                                                               | Featured challenges are for "This week" in the app (stored; the app doesn't show them yet)                                                           |
| Reading plans | `GET/POST/PATCH /plans`, `PUT /plans/order`, `POST /plans/:id/hide`, `POST /plans/:id/unhide`, `DELETE /plans/:id`                                                | A plan with any progress is never deleted (`409 PLAN_HAS_PROGRESS`): hide it. Never made shorter while people are on it (`409 PLAN_DAYS_IN_USE`) |
| Sermons       | `GET /sermons`, `PATCH /sermons/:id` (topic, series, preacher, hidden), `GET /sermon-sync-runs`, `POST /sermon-sync-runs` (run now), `GET/PUT/DELETE /settings/today_sermon` | Setting a topic sets `topicSource = ADMIN` so the sync never overwrites it (likewise `preacherSource`, `seriesSource`)                         |
| Verse library | `GET/POST/PATCH /verses`, `POST /verses/:id/approve`, `GET /verses/stats`                                                                                         | Stats: how often picked, "spoke to me" rate                                                                                                          |
| Reports       | `GET /reports?status=open&targetType=`, `GET /reports/:id`, `POST /reports/:id/action`, `POST /reports/:id/dismiss`                                              | Grouped per item. Actions: hide / unhide content, remove member, close circle, suspend user; each resolves every open report on the item (5.5)        |
| Messages      | `GET/POST /campaigns`, `GET/PATCH /campaigns/:id`, `GET /campaigns/:id/audience`, `POST /campaigns/audience`, `POST /campaigns/:id/schedule`, `POST /campaigns/:id/send`, `POST /campaigns/:id/cancel` | Staff campaigns (`orgId = null`): push, inbox or both, to everyone or segments, e.g. everyone `INACTIVE` (block 5.6, below) |
| App status    | `GET/PUT /settings/app_status`                                                                                                                                    | Feeds `GET /app-status` (maintenance, `minVersion`). Read: any staff; change: super admins only, the maintenance message included (decided)          |
| Jobs          | `POST /engagement/run`                                                                                                                                            | Adds a `run-now` job to the engagement queue (super admins)                                                                                          |
| Audit log     | `GET /audit?actor=&action=&targetType=&targetId=&from=&to=&cursor=&limit=`                                                                                       | Super admins only; read-only, not itself audited (Phase 5 fixes, below)                                                                              |

### Users and circles (block 5.4)

**Who may.** Reading users and circles: `SUPPORT`, `MODERATOR`. Sign out everywhere: `SUPPORT`, `MODERATOR`. Suspend, unsuspend, delete, and close / transfer / remove members: `MODERATOR`. Staff roles: `SUPER_ADMIN` only (making someone staff who hasn't set up two-factor returns their one-time setup code, once). `CONTENT_EDITOR`: none. Only a super admin acts on a **staff** member's account (sign out, suspend, delete); nobody suspends, deletes or changes the role of themselves (`403 STAFF_SELF_ACTION`); there is always at least one active super admin (`409 LAST_SUPER_ADMIN`). Changes to staff accounts are serialized by one lock and re-read who is acting, so two super admins can't demote each other at once.

**Suspension** (`User.suspendedAt`). Every session of the user ends at once (app and staff), and from then on sign-in (email, Google, Apple), refresh, staff sign-in and every staff request answer `403 ACCOUNT_SUSPENDED` ("Your account has been suspended. Contact support if you think this is a mistake."). The app's requests fail at once because their sessions are gone (`401 SESSION_EXPIRED`); its refresh then says `403 ACCOUNT_SUSPENDED` (ended sessions are remembered as suspended for 30 days). The app's session guard doesn't read the database per request: sign-in checks the flag *after* storing the new session, and suspending sets the flag *before* ending sessions, so no session can slip between the two. Only after the right password does sign-in say "suspended"; a wrong one is still `WRONG_CREDENTIALS`. The reason staff give is kept in the audit log only, never shown to the user. Unsuspending lets them sign in again. The message keeps "Contact support" until there is a support address to name (decided).

**User detail** (`GET /users/:id`, audited as `user.view`): account, sign-in methods and linked identities, suspension (when, by whom, why), staff role and whether two-factor is on, the engagement row, counts (circles, sessions, push tokens, days, prayer sessions, testimonies, requests, reports), their circles. Never private text (only counts), never a password hash, TOTP secret, key or token.

**Deleting** a user from the panel runs exactly the steps of section 16, without the user's own confirmation; its audit row is written in the same transaction (and, like every row about a deleted user, loses the user id; the reason stays). The staff rules (who may delete whom, the last super admin) are checked once **before** step 1 (revoking Sign in with Apple can't be undone, so a refused deletion must never reach it) and again inside the transaction.

**Circles.** Closing is a soft close (`Circle.deletedAt`, `closedByStaffId`, `closedReason`): the circle is `404` to its members at once, its code stops working, it no longer counts toward anyone's 20 circles, and its rows stay for staff (reports). Every member is told ("<circle> was closed" / "The Lamba team closed this circle. Your own streak and history are safe."), never the reason. Transferring makes a current member the owner (the old owner stays as a plain member; the new owner is told "The Lamba team made you the owner", and the old owner "<circle> has a new owner" / "The Lamba team made <name> the owner. You're still in the circle.", kind `circleOwnerChanged`, Circle activity; never the reason). Removing a member is the owner's removal path (the code is renewed, they get "You're no longer in …"); staff may remove the owner too, and then the circle passes as when an owner leaves. All of these take the circle's row lock and write their audit row in the same transaction.

### Content (block 5.3)

Controllers in `src/modules/admin/content/` (`AdminContentModule`). Every write is audited (`sermon.update`, `today-sermon.set` / `.clear`, `sermon-sync.run-now`, `challenge.create` / `.update` / `.feature` / `.unfeature`, `plan.create` / `.update` / `.reorder` / `.hide` / `.unhide` / `.delete`, `verse.create` / `.update` / `.approve`, `app-status.update`, `engagement.run-now`); creates, the reorder, plan deletes, today's sermon and app status write their row in the same transaction.

- **Roles.** Sermons, today's sermon, challenges, reading plans and the verse library: `CONTENT_EDITOR` (and super admins), reads included; **any content editor may approve verses** (decided: no separate pastor role; `reviewedBy` records the pastor's name). App status: any staff member reads it, only super admins change it, maintenance message included (decided). Engagement "run now": super admins (it recomputes every user).
- **Lists** are cursor pages `{ items, nextCursor }` (`?limit=` 1–100, default 50; `?cursor=` from the last page): sermons newest first (`?q=` title / preacher / series, `?topic=`, `?hidden=`, `?removed=`, `?embeddable=`), sync runs newest first, verses by reference (`?status=`, `?theme=`, `?book=`, `?q=`). Challenges and plans are short lists returned whole, in the app's order.
- **Sermon edits win over the sync.** A topic, preacher or series / part set in the panel marks that field `ADMIN` (`topicSource`, `preacherSource`, `seriesSource`) and the weekly sync leaves it alone; `null` clears a field and keeps it cleared. `PATCH { auto: ["topic"] }` hands a field back to the sync (filled in on the next run). Hiding a sermon drops it from `GET /sermons` at once.
- **Today's sermon:** `PUT /settings/today_sermon { sermonId, date? }` stores `{ id, date }` in `AppSetting` `today_sermon`. With `date` (a local day) the pick holds only that day; without it, until `DELETE`. Only a sermon the app can see (not hidden, removed or non-embeddable) can be picked (`409 SERMON_NOT_VISIBLE`); if it is hidden later, `GET /sermons/today` falls back to the daily cycle as before.
- **Run now** (`POST /sermon-sync-runs`, `POST /engagement/run`, `202 { queued, jobId }`): adds a `run-now` job under a fixed id, so pressing twice queues one run (`queued: false` while one waits or runs). The worker runs it; the API never processes jobs.
- **Seed vs. staff edits.** `ReadingPlan.editedAt` and `Challenge.editedAt` are stamped by every create, edit and reorder in the panel. `prisma db seed` leaves a row with `editedAt` exactly as staff left it (counted as `kept`) and only creates rows missing from the database; untouched rows still follow the files. Hiding a plan and featuring a challenge don't stamp it (the seed never touches `hidden` or the featured dates). To hand a row back to the file, clear its `editedAt`.
- **Plans.** Create and edit take the app's plan shape (strict, as in the seed file; `null` clears an optional field). `GET /plans` hashes its body for the ETag, so every edit, reorder or hide changes it. Reorder (`PUT /plans/order { ids }`) must list every plan once (`400 PLAN_ORDER_INVALID`). **Fewer days** while anyone is on the plan (a `PlanProgress` row not left) → `409 PLAN_DAYS_IN_USE` (their done days past the new end would vanish from view); the same number of days or more is fine, and so is shortening a plan only people who left were on (Phase 5 review). The check holds the plan's row (`FOR UPDATE`), so a start racing it waits; it also takes the plan's left (`deletedAt`) progress rows `FOR SHARE` before counting, because a restart from sync revives that row with an `UPDATE`, which the plan's row lock doesn't block (no foreign-key check). A restart in flight is waited for and counted (`409`); one that comes after waits for the edit (Phase 5 fixes). Delete only works on a plan with no `PlanProgress` row at all, including people who left it while their tombstone is kept (`409 PLAN_HAS_PROGRESS`; the foreign key backs this up against a race). A plan deleted from the panel that is still in `prisma/data/reading-plans.json` comes back on the next seed.
- **Challenges.** Create (the app's shape; goes to the end) and edit; changing `kind` (which changes the counted track) is refused while circles use it (`409 CHALLENGE_IN_USE`). Never deleted. Featuring stores `featuredFrom` / `featuredTo` (local days, at most a year); `GET /challenges` doesn't send them until the app has a "This week" section (decided: not shown in the app yet).
- **Verse library.** References like `PHP.4.13` or `LAM.3.22-23` (the id). New verses are `DRAFT`. `POST /verses/:id/approve { expectedUpdatedAt, reviewedBy? }`: `expectedUpdatedAt` (**required**, ISO time) is the verse's `updatedAt` as the reviewer saw it; if the verse changed since (an editor's patch or `verses:import` updating the draft), approve is refused with `409 VERSE_CHANGED` ("This verse changed since you opened it. Reload and review again."), checked again in the update itself (`WHERE updatedAt = …`), so text the reviewer never saw is never approved. A refusal writes no audit row. Approve needs text, a thought and at least one theme (`400 VERSE_INCOMPLETE`) and records `reviewedBy` (the pastor's name if given, else the staff member's) and `reviewedAt`. Changing the text or thought of an approved verse sends it back to `DRAFT`; themes and seasons don't. `PATCH { status }` moves a verse to `DRAFT` or `RETIRED`. Bulk loading: `npm run verses:import -- --file verses.csv [--dry-run] [--allow-partial]` (block 6.2) reads `ref,text,thought,themes,seasons` (refs like `John 3:16` or `JHN.3.16`; themes and seasons separated by `|`), checks every row with the same rules as `POST /verses`, creates new verses as `DRAFT`, updates existing drafts and never overwrites an `APPROVED` or `RETIRED` verse (skipped and reported). Any invalid row stops the whole write unless `--allow-partial`. Not audited (CLI). Stats: counts by status, picks (all time, last 30 days), feedback by kind, and the "spoke to me" rate (`SPOKE_TO_ME` ÷ picks); each listed verse carries its own picks and feedback.
- **App status:** `PUT` replaces the whole value (validated like the stored setting), then clears the cached copies, so `GET /app-status` shows it at once on that instance and within 30 seconds on others.

### Overview and campaigns (block 5.6)

**Overview** (`GET /overview`, any staff, not audited). Aggregate queries only, never a list of people. **Staff accounts (`staffRole` set) are never counted** anywhere in it (the recommended answer to "do our own accounts count?": the team's test accounts would otherwise inflate a small launch's numbers). Days are Lagos days: sign-ups by the Lagos day of `createdAt`; activity by `DayTrack.localDate` (each person's own calendar, with tomorrow counted as today for people ahead of Lagos, as in the engagement rules).

- `users`: total (suspended included), suspended, new today / 7 / 30 days. `active`: people with any ticked track today / 7 / 30 days (DAU / WAU / MAU). `segments`: 5.1's counts (no row yet = `NEW`). `streaks.going`: streak ≥ 1 at the last engagement run. `circles`: not closed, and of those "active" (a current member ticked a track in the last 7 days). `prayer`: finished sessions and minutes, 7 and 30 days. `reports`: open reports and the distinct items they're about. `series`: 30 days of sign-ups and active people.
- Cached in Redis (`admin-overview:v1`) for 10 minutes, with `computedAt` and `cached` in the answer. Redis down: worked out every time.

**Campaigns** (`/campaigns`). Lamba staff only (`orgId = null`; churches come later).

- **Who.** `CONTENT_EDITOR` (and super admins) list, read, create and edit drafts, preview the audience and cancel. **Scheduling and sending: super admins only**: a message to every phone is the biggest thing the panel can do, and stopping one is always allowed. The one exception is a **staff-only** audience (a test send, below): content editors may schedule and send those themselves (Phase 5 review). Editing a campaign that is already `SCHEDULED` takes the same right for the audience it will then have, so a content editor can't rewrite a message a super admin scheduled, or widen a staff-only test to everyone (`403 STAFF_ROLE_REQUIRED`); narrowing one to staff only is fine. Moderators and support: none.
- **A campaign:** `title` (≤ 65, one line), `body` (≤ 240), `channel` `PUSH` / `INBOX` / `PUSH_AND_INBOX` (`MessageChannel`; `EMAIL` is for churches), optional `deepLink` from an allow-list of app screens (fixed paths like `/circles/challenges`, `/library/sermons`, `/settings/notifications`, and `/sermons/:id`, `/sermons/series/:id`, `/bible/plans/:id`, `/bible/:book/:chapter`; no query, no outside links; none = Today `/`), and `audience` `{ segments: [], platforms: [], includeStaff: false, staffOnly: false }` (no segments = everyone; platforms = has a push token on iOS / Android; staff only with `includeStaff`; **`staffOnly: true` = nobody but staff**, the safe test send; segments and platforms still narrow it).
- **States:** `DRAFT` → (`schedule { at }`, at most 90 days ahead, or `send`) `SCHEDULED` → `SENDING` → `SENT`; `cancel` from any of the first three → `CANCELLED`. Drafts and scheduled campaigns can be edited (and rescheduled); after that `409 CAMPAIGN_NOT_EDITABLE`. "Send now" makes it due at once and queues a `run-now` job.
- **Preview** (`GET /campaigns/:id/audience`, or `POST /campaigns/audience` before saving): total, suspended, opted out, with a device, and reachable for the channel.
- **Sending** (`campaign-sender` job, section 14): the start is one `UPDATE … WHERE status = 'SCHEDULED' AND scheduledAt <= now`, so it happens once however many workers tick. The audience then becomes `CampaignRecipient` rows (5,000 people a step, only people who had signed up when it started). Then pages of 100 pending rows (`FOR UPDATE SKIP LOCKED`): each person is checked **at that moment**: deleted (`DELETED`), suspended (`SUSPENDED`), became staff (`STAFF`), no longer staff for a staff-only campaign (`NOT_STAFF`), "News from Lamba" off (`OPTED_OUT`), push-only without a device (`NO_DEVICE`) → `SKIPPED`; everyone else gets the inbox item and / or push through `notify` (kind `campaign`) and becomes `SENT`, in the same transaction, so a retry or a second worker never sends twice (unique per campaign and person). `PUSH_AND_INBOX` without a device gets the inbox item alone. At most 1,000 recipients a tick (100 a second, under half the push worker's rate), so circle pushes never wait behind a campaign. The push worker checks the switch again when it sends. A page takes all its recipients' sync locks first, in one sorted pass (it makes up to three `notify` calls), so it can't deadlock with a circle notification to the same people, and **before** reading their facts, so a "News from Lamba" switch turned off by a sync push that commits while the page waits is seen (`OPTED_OUT`; Phase 5 fixes).
- **Opt-out:** `Preferences.notifyAnnouncements` ("News from Lamba", default on), synced as `notifications.announcements`. The app has no switch yet (handoff).
- **Channel and opens (decided):** campaign pushes use the `reminders` Android channel for now; a dedicated `news` channel comes later, once the app creates it. Push opens aren't tracked (`CampaignRecipient.openedAt` stays empty): "read" comes from the inbox item only.
- **Cancel** waits for a page in flight (the campaign row lock), then marks every pending recipient `SKIPPED` (`CANCELLED`) and skips their pushes still waiting in the outbox. What was already delivered stays.
- **Detail** adds stats: recipient counts by status and skip reason, the pushes (waiting, delivered, skipped, failed, or `expired` once the outbox row is cleaned after 30 days) and inbox items made / read.
- **Audit:** `campaign.create`, `.update`, `.schedule`, `.send`, `.cancel` (staff, in the transaction); `campaign.start` and `campaign.finish` (system, by the worker, with counts). Logs hold counts only: never a recipient's id or email.

### What "influencing circles" means

Staff can **shape and moderate** circles: feature challenges, close abusive circles, remove members, transfer ownership when an owner disappears. Staff **cannot read private prayer content**: it's encrypted per user and no admin endpoint decrypts it. Shared requests and testimonies are visible to staff only when someone reports them (the report links to the item).

### Reporting in the app

`POST /v1/reports { targetType, targetId, reason?, note? }` from any testimony, prayer request, circle or member (`targetType` `testimony` / `request` / `circle` / `user`; `reason` `spam` / `abuse` / `inappropriate` / `other`, default `other`; `Idempotency-Key` required; 20 an hour per user).

- **Only what you can see:** a testimony or request in a circle you're in (and not hidden), a circle you're in, a person you share a circle with. Anything else answers like a missing item (`404 TESTIMONY_NOT_FOUND` / `REQUEST_NOT_FOUND` / `CIRCLE_NOT_FOUND` / `MEMBER_NOT_FOUND`). Never yourself, your own words or a circle you own (`400 CANNOT_REPORT_OWN`).
- **One open report per reporter per item.** Reporting again while yours is open returns it (`200`, nothing changes). Enforced under a per-item advisory lock rather than a unique index (it also serializes the count below and staff actions).
- **The note** (≤ 500) is encrypted with the reporter's data key (`report.note`), never logged, and only staff read it.
- **Three distinct reporters with open reports hide a testimony or request** (`hiddenAt`) until a moderator looks; it then behaves as if gone for members (section 8). Circles and people are only **flagged** for review at three; nothing closes or suspends automatically.
- **Reporters aren't told the outcome** (decided): reporting answers "thanks, we'll take a look", and nothing follows.
- **Reports about a person go with their account** (section 16); reports they made cascade.
- **Reports about a testimony or request go with it** (Phase 5 fixes, decided): deleted by its author or a circle manager (4.8's routes, under the item's report lock, so no report is added meanwhile), by an account deletion, or with its circle. **A hard-deleted circle** (the owner deletes it, or the last member leaves) takes the reports about it and about its posts. **A circle closed by staff keeps them** (it still exists, for staff). A migration removed reports whose item was already gone.

### Moderation (block 5.5)

Moderators and super admins, under `/v1/admin/reports`:

- **List:** reports with one status (default open), grouped per item, newest activity first, with counts (reports, distinct reporters, reasons), `flagged` at three reporters, and a summary of the item without any text.
- **Detail:** the reported words decrypted for this view only (a testimony's title and text, a request's text, with the author's key), the circle and author, and every report on the item with the reporter (staff only) and their note. Audited as `report.view`. This is the only admin route that decrypts shared text.
- **Act:** `hide` / `unhide` (testimonies and requests), `remove_member` (the author, or a named member or circle; 5.4's staff removal, so the invite code is renewed), `close_circle` (5.4's close, with a reason), `suspend_user` (5.4's rules and suspension, with a reason; staff accounts only by a super admin). Every open report on the item becomes `ACTIONED`; audited in the same transaction (`report.<action>`, plus the circle's or person's own row). These are the same functions the 5.4 routes call (`closeCircleByStaff`, `removeMemberByStaff`, and `revokeAllForSuspension` after the commit). Lock order: the item's report lock, then the circle's row, then `notify`'s sync locks; a suspension takes the staff-roles lock after the item lock (account deletion takes the person's report lock before the staff-roles lock too).
- **Dismiss:** every open report on the item becomes `DISMISSED`, and a testimony or request hidden by three reports comes back.
- **An item deleted while a moderator acts** (Phase 5 fixes): hide, unhide and dismiss write the testimony or request with `updateMany`; if it was deleted meanwhile (0 rows) the answer is `404 REPORT_TARGET_GONE` and nothing is resolved, never a 500. Dismiss touches the item's row before the report rows, the same order as hide and as a circle deletion (circle, posts, then reports), so they can't deadlock.

### Audit

Every admin write, and every view of a user's detail page, writes an `AuditLog` row. Super admins can see who looked at what.

How (block 5.2): `AuditInterceptor` writes a row after every successful `POST` / `PUT` / `PATCH` / `DELETE` under `/v1/admin`, and after every `GET` marked `@AuditView('user')`. A row holds the staff member (`actorType STAFF`), the action (`@Audit('circle.close', { type: 'circle' })`, otherwise `<METHOD> <route>`), the target type and id (`:id` by default), the IP, the time, and a **safe summary** in `meta`: method, route pattern, status, the role, the *names* of the body's fields (never their values), and whatever ids or counts the handler adds. Never private text, passwords, codes, tokens or secrets. Failed and refused requests write nothing.

The interceptor can't join the handler's transaction, so a handler that changes data in a transaction writes its row in that transaction (`AuditService.recordForRequest(req, …, tx)`), and the interceptor skips it. Otherwise the row is written straight after the handler: a view whose row can't be written fails instead of showing the details; a write that already committed still answers, and the missing row is logged as an error. Sign-in writes `staff.sign-in` and `staff.totp-enabled`, sign-out `staff.sign-out`, and the `admin:create` script a `SYSTEM` row `staff.role-set`.

A user id in `meta` goes only under a key in `AUDIT_USER_ID_KEYS`, so account deletion can strip it (section 16).

**Browsing (Phase 5 fixes):** `GET /v1/admin/audit`, super admins only. Filters, all optional and combined: `actor` (a staff id), `action` (exact, e.g. `report.hide`), `targetType`, `targetId`, `from` / `to` (ISO times, inclusive). Newest first (`createdAt`, then id), keyset pages (`cursor` from the last page, `limit` 1–100, default 50), on the existing `(actorId, createdAt)`, `(action, createdAt)` and `(targetType, targetId, createdAt)` indexes. Each row: `id`, `at`, `actorType`, `actorId`, `actor` (`{ id, name, email }` while the account exists, else `null`), `action`, `targetType`, `targetId`, `meta`, `ip`. **Reading the log is not audited** (decided: only super admins can read it, and a row per page would bury the rows that matter).

### Engagement (block 5.1)

`UserEngagement` holds one row per user, rewritten every night by the `engagement` job (section 14) at **03:00 WAT** (`0 3 * * *`, `Africa/Lagos`; Lagos has no DST, so always 02:00 UTC). The overview and staff campaigns (5.6) read it; nothing in the app does.

Everything is worked out on the **user's own calendar** (`User.timezone`; a missing or unknown zone counts as Lagos, as on the boards). At 03:00 WAT it is still the previous evening in the Americas, so "today" there is the day before Lagos's.

- **Active day:** a local day with at least one `DayTrack`, any track. A finished prayer session makes one (section 5), and the app pushes Bible and Sermons ticks. Nothing else counts: a grace day is a missed day, and a chapter read, part of a sermon watched, a highlight or a settings change without a tick are not "doing the day". (`ChapterRead` and `SermonProgress` have no local day anyway.)
- **`lastActiveOn`:** the latest active day ever (null if none). It can be the user's tomorrow (the one day of travel leeway, section 4); that counts as today.
- **`segment`**, first match wins:

  | Segment    | Rule (days counted on the user's calendar)                          |
  | ---------- | ------------------------------------------------------------------- |
  | `NEW`      | Joined less than 14 days ago (local day of `createdAt`), whatever they did |
  | `ACTIVE`   | Last active 0–6 days ago (today and the 6 days before)             |
  | `SLIPPING` | Last active 7–13 days ago                                           |
  | `INACTIVE` | Last active 14–29 days ago                                          |
  | `LAPSED`   | Last active 30+ days ago, or never (and joined 14+ days ago)        |

- **`streak`:** exactly the sync push response's streak (`streakLength` in `sync/streak.ts`, section 4): covered days (every track in `Preferences.tracks`, or a grace day) in a row ending today or yesterday. No `Preferences` row → the sync default plan (Bible + Prayer). At 03:00 today is rarely full yet, so it usually counts from yesterday, as the app does in the morning.
- **`activeDays30`:** distinct active days among the 30 local days ending today (today included).
- **`tracksUsed`:** the tracks ticked in those same 30 days (enum order). Empty if none.
- **`updatedAt`:** when the row was last computed (every run rewrites every row).

**How it runs.** Users are read 1,000 at a time (keyset on id). Per batch: the latest active day per user (an index seek each), active days of the last ~2 months grouped per day, grace days in the same window, then one upsert for the batch. A user whose streak reaches the start of that window gets their whole history read (one more query for just those users). Running twice gives the same rows; a failed run is retried from the start (3 tries, 5 minutes apart). Rows cascade when a user is deleted; one deleted while their batch runs is skipped. Logs hold counts only.

**Decided (Phase 5):** `NEW` wins for the first 14 days whatever the person did; only `DayTrack` ticks count as active; `tracksUsed` covers the last 30 days; staff accounts get rows like everyone, but are left out of every count (the overview and `segmentCounts({ excludeStaff: true })`).

**For other blocks:** `EngagementService.run()` (the "run now"; the worker also runs any job added to the `engagement` queue, e.g. `run-now` from an admin route later) and `segmentCounts()` → `{ counts, total, computedAt }`, where users who signed up after the last run (no row yet) count as `NEW`.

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

Computed daily into `UserEngagement` by the `engagement` job (the exact rules, edges and time zones are in section 19, "Engagement"):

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

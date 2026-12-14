-- Sync cursor: one shared sequence feeds `rev` on every synced table.
-- See docs/backend.md section 3.
--
-- Every insert or update of a synced row gets the next number from `sync_rev`.
-- GET /v1/sync/pull?since=<rev> returns a user's rows with rev > since, in rev order.
--
-- Commit order: the app takes a per-user advisory lock before writing a user's
-- synced rows (withUserSyncLock -> pg_advisory_xact_lock(hashtext('sync:' || userId))).
-- This trigger runs while that lock is held, so for one user a later write always
-- gets a higher rev AND commits later, and a pull never skips a row.

CREATE SEQUENCE IF NOT EXISTS "sync_rev" AS BIGINT START WITH 1 INCREMENT BY 1;

CREATE OR REPLACE FUNCTION "set_sync_rev"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW."rev" := nextval('sync_rev');
  RETURN NEW;
END;
$$;

-- One trigger per synced table. Add new synced tables to this list (in a new migration).
DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'Preferences',
    'DayTrack',
    'GraceDay',
    'MilestoneSeen',
    'ChapterRead',
    'BiblePosition',
    'Highlight',
    'Bookmark',
    'PrayerPoint',
    'PrayerSession',
    'SermonProgress',
    'SermonNote',
    'PlanProgress',
    'InboxItem'
  ]
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS "%s_sync_rev" ON %I', t, t);
    EXECUTE format(
      'CREATE TRIGGER "%s_sync_rev" BEFORE INSERT OR UPDATE ON %I
         FOR EACH ROW EXECUTE FUNCTION "set_sync_rev"()',
      t, t
    );
  END LOOP;
END;
$$;

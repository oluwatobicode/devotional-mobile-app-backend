-- Block 3.4b (private sync types).

-- The app shows a prayer point's verses in order; keep it.
ALTER TABLE "PrayerPointVerse" ADD COLUMN "position" INTEGER NOT NULL DEFAULT 0;

-- Sermon note verses are typed freely by the user, so they are user-written text and
-- stored encrypted (an encrypted JSON list) like the rest of the note. No rows exist yet:
-- sermon notes only arrive through sync, which starts with this block.
ALTER TABLE "SermonNote" DROP COLUMN "verses";
ALTER TABLE "SermonNote" ADD COLUMN "versesEnc" BYTEA;

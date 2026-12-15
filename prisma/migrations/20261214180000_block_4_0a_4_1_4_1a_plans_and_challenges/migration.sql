-- Blocks 4.0a, 4.1 and 4.1a (hand-edited):
-- 1. Leaving a reading plan syncs: PlanProgress gets tombstones (deletedAt + tombstonedAt), the
--    set_tombstoned_at backstop trigger and the cleanup's partial index, like the Phase 3 tables.
-- 2. ReadingPlan holds the app's whole plan (served by GET /v1/plans), plus sortOrder, hidden
--    and updatedAt.
-- 3. Challenge holds the app's whole challenge template (GET /v1/challenges), plus the track a
--    done day is counted from, sortOrder and updatedAt.
-- Existing rows get placeholder text so NOT NULL holds; `npx prisma db seed` fills them in
-- (the seed upserts every field from prisma/data/*.json).

-- 1. PlanProgress tombstones
ALTER TABLE "PlanProgress" ADD COLUMN "deletedAt" TIMESTAMP(3),
ADD COLUMN "tombstonedAt" TIMESTAMP(3);

CREATE TRIGGER set_tombstoned_at BEFORE INSERT OR UPDATE ON "PlanProgress" FOR EACH ROW EXECUTE FUNCTION set_tombstoned_at();

CREATE INDEX "PlanProgress_tombstonedAt_idx" ON "PlanProgress"("tombstonedAt") WHERE "tombstonedAt" IS NOT NULL;

-- 2. ReadingPlan
ALTER TABLE "ReadingPlan" ADD COLUMN "challenge" TEXT,
ADD COLUMN "color" TEXT NOT NULL DEFAULT 'track-bible',
ADD COLUMN "darkText" BOOLEAN,
ADD COLUMN "description" TEXT NOT NULL DEFAULT '',
ADD COLUMN "hidden" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "icon" TEXT NOT NULL DEFAULT 'book',
ADD COLUMN "meta" TEXT,
ADD COLUMN "minutes" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "readers" INTEGER,
ADD COLUMN "sortOrder" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "summary" TEXT NOT NULL DEFAULT '',
ADD COLUMN "tag" TEXT,
ADD COLUMN "tone" TEXT NOT NULL DEFAULT 'blue',
ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

ALTER TABLE "ReadingPlan" ALTER COLUMN "color" DROP DEFAULT,
ALTER COLUMN "description" DROP DEFAULT,
ALTER COLUMN "icon" DROP DEFAULT,
ALTER COLUMN "minutes" DROP DEFAULT,
ALTER COLUMN "summary" DROP DEFAULT,
ALTER COLUMN "tone" DROP DEFAULT,
ALTER COLUMN "updatedAt" DROP DEFAULT;

-- 3. Challenge
ALTER TABLE "Challenge" ADD COLUMN "color" TEXT NOT NULL DEFAULT 'prayer',
ADD COLUMN "icon" TEXT NOT NULL DEFAULT 'star',
ADD COLUMN "sortOrder" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "track" "Track",
ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- The app counts a reading challenge from the Bible track and every other one from Prayer
-- (lamb-app/src/lib/circles.ts trackForChallenge).
UPDATE "Challenge" SET "track" = CASE WHEN "kind" = 'READING' THEN 'BIBLE'::"Track" ELSE 'PRAYER'::"Track" END;

ALTER TABLE "Challenge" ALTER COLUMN "track" SET NOT NULL,
ALTER COLUMN "color" DROP DEFAULT,
ALTER COLUMN "icon" DROP DEFAULT,
ALTER COLUMN "updatedAt" DROP DEFAULT;

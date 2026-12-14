-- Phase 3 fixes (approved items 1 and 3):
-- 1. Tombstones get a server-set `tombstonedAt` (cleanup purges by it, not by the phone's time),
--    and `SyncPurge` records the highest purged rev per user (pull answers `resync: true` below it).
-- 3. Prayer point and session ids are unique per user: primary keys become (userId, id), and the
--    link tables carry userId so their foreign keys stay inside one user.

-- DropForeignKey
ALTER TABLE "GapCover" DROP CONSTRAINT "GapCover_sessionId_fkey";

-- DropForeignKey
ALTER TABLE "PrayerPointVerse" DROP CONSTRAINT "PrayerPointVerse_pointId_fkey";

-- DropForeignKey
ALTER TABLE "PrayerSessionPoint" DROP CONSTRAINT "PrayerSessionPoint_pointId_fkey";

-- DropForeignKey
ALTER TABLE "PrayerSessionPoint" DROP CONSTRAINT "PrayerSessionPoint_sessionId_fkey";

-- DropIndex
DROP INDEX "GapCover_sessionId_key";

-- DropIndex
DROP INDEX "PrayerPointVerse_pointId_idx";

-- AlterTable
ALTER TABLE "Bookmark" ADD COLUMN     "tombstonedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "Highlight" ADD COLUMN     "tombstonedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "PrayerPoint" DROP CONSTRAINT "PrayerPoint_pkey",
ADD COLUMN     "tombstonedAt" TIMESTAMP(3),
ADD CONSTRAINT "PrayerPoint_pkey" PRIMARY KEY ("userId", "id");

-- AlterTable (hand-edited: add, fill from the point, then require)
ALTER TABLE "PrayerPointVerse" ADD COLUMN     "userId" TEXT;
UPDATE "PrayerPointVerse" v SET "userId" = p."userId" FROM "PrayerPoint" p WHERE p."id" = v."pointId";
ALTER TABLE "PrayerPointVerse" ALTER COLUMN "userId" SET NOT NULL;

-- AlterTable
ALTER TABLE "PrayerSession" DROP CONSTRAINT "PrayerSession_pkey",
ADD CONSTRAINT "PrayerSession_pkey" PRIMARY KEY ("userId", "id");

-- AlterTable (hand-edited: add, fill from the session, then require)
ALTER TABLE "PrayerSessionPoint" ADD COLUMN     "userId" TEXT;
UPDATE "PrayerSessionPoint" l SET "userId" = s."userId" FROM "PrayerSession" s WHERE s."id" = l."sessionId";
ALTER TABLE "PrayerSessionPoint" ALTER COLUMN "userId" SET NOT NULL;
ALTER TABLE "PrayerSessionPoint" DROP CONSTRAINT "PrayerSessionPoint_pkey",
ADD CONSTRAINT "PrayerSessionPoint_pkey" PRIMARY KEY ("userId", "sessionId", "pointId");

-- AlterTable
ALTER TABLE "SermonNote" ADD COLUMN     "tombstonedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "SyncPurge" (
    "userId" TEXT NOT NULL,
    "purgedRev" BIGINT NOT NULL,
    "purgedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SyncPurge_pkey" PRIMARY KEY ("userId")
);

-- CreateIndex
CREATE UNIQUE INDEX "GapCover_byUserId_sessionId_key" ON "GapCover"("byUserId", "sessionId");

-- CreateIndex
CREATE INDEX "PrayerPointVerse_userId_pointId_idx" ON "PrayerPointVerse"("userId", "pointId");

-- CreateIndex
CREATE INDEX "PrayerSessionPoint_userId_pointId_idx" ON "PrayerSessionPoint"("userId", "pointId");

-- AddForeignKey
ALTER TABLE "PrayerPointVerse" ADD CONSTRAINT "PrayerPointVerse_userId_pointId_fkey" FOREIGN KEY ("userId", "pointId") REFERENCES "PrayerPoint"("userId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PrayerSessionPoint" ADD CONSTRAINT "PrayerSessionPoint_userId_sessionId_fkey" FOREIGN KEY ("userId", "sessionId") REFERENCES "PrayerSession"("userId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PrayerSessionPoint" ADD CONSTRAINT "PrayerSessionPoint_userId_pointId_fkey" FOREIGN KEY ("userId", "pointId") REFERENCES "PrayerPoint"("userId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SyncPurge" ADD CONSTRAINT "SyncPurge_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GapCover" ADD CONSTRAINT "GapCover_byUserId_sessionId_fkey" FOREIGN KEY ("byUserId", "sessionId") REFERENCES "PrayerSession"("userId", "id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Existing tombstones: their real delete time is unknown, so they start their 90 days now.
UPDATE "Highlight" SET "tombstonedAt" = now() WHERE "deletedAt" IS NOT NULL;
UPDATE "Bookmark" SET "tombstonedAt" = now() WHERE "deletedAt" IS NOT NULL;
UPDATE "PrayerPoint" SET "tombstonedAt" = now() WHERE "deletedAt" IS NOT NULL;
UPDATE "SermonNote" SET "tombstonedAt" = now() WHERE "deletedAt" IS NOT NULL;

-- Backstop for any writer that sets deletedAt without tombstonedAt (the appliers set it to the
-- push's time): a live row never has one, a tombstone always does.
CREATE OR REPLACE FUNCTION set_tombstoned_at() RETURNS trigger AS $$
BEGIN
  IF NEW."deletedAt" IS NULL THEN
    NEW."tombstonedAt" := NULL;
  ELSIF NEW."tombstonedAt" IS NULL THEN
    NEW."tombstonedAt" := now();
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER set_tombstoned_at BEFORE INSERT OR UPDATE ON "Highlight" FOR EACH ROW EXECUTE FUNCTION set_tombstoned_at();
CREATE TRIGGER set_tombstoned_at BEFORE INSERT OR UPDATE ON "Bookmark" FOR EACH ROW EXECUTE FUNCTION set_tombstoned_at();
CREATE TRIGGER set_tombstoned_at BEFORE INSERT OR UPDATE ON "PrayerPoint" FOR EACH ROW EXECUTE FUNCTION set_tombstoned_at();
CREATE TRIGGER set_tombstoned_at BEFORE INSERT OR UPDATE ON "SermonNote" FOR EACH ROW EXECUTE FUNCTION set_tombstoned_at();

-- Cleanup picks tombstones by tombstonedAt.
CREATE INDEX "Highlight_tombstonedAt_idx" ON "Highlight"("tombstonedAt") WHERE "tombstonedAt" IS NOT NULL;
CREATE INDEX "Bookmark_tombstonedAt_idx" ON "Bookmark"("tombstonedAt") WHERE "tombstonedAt" IS NOT NULL;
CREATE INDEX "PrayerPoint_tombstonedAt_idx" ON "PrayerPoint"("tombstonedAt") WHERE "tombstonedAt" IS NOT NULL;
CREATE INDEX "SermonNote_tombstonedAt_idx" ON "SermonNote"("tombstonedAt") WHERE "tombstonedAt" IS NOT NULL;

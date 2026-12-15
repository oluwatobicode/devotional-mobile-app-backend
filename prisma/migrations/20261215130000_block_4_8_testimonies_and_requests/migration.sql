-- Block 4.8: testimonies and circle requests.
--
-- Testimony.answered was a boolean; the app's testimony has an "answered" title the author
-- writes ("Healing for Grandma"), which is private text, so it becomes `answeredEnc`
-- (encrypted with the author's key, like `textEnc`). SQL can't encrypt, so testimonies made
-- before this (development data only: no endpoint wrote them yet) are removed.
--
-- Delete is a hard delete (the words are the author's), so `deletedAt` goes on both tables.
-- `hiddenAt` is for moderation (5.5): a hidden row is left out of every list.
-- The same pointId updates a testimony per author (two people's phones can make the same id),
-- so the unique key becomes (circleId, userId, pointId).

-- DropIndex
DROP INDEX "CircleRequest_circleId_createdAt_idx";

-- DropIndex
DROP INDEX "CircleRequest_pointId_idx";

-- DropIndex
DROP INDEX "Testimony_circleId_pointId_key";

-- AlterTable
ALTER TABLE "CircleRequest" DROP COLUMN "deletedAt",
ADD COLUMN     "hiddenAt" TIMESTAMP(3);

-- Development rows only (see above); amens cascade.
DELETE FROM "Testimony";

-- AlterTable
ALTER TABLE "Testimony" DROP COLUMN "answered",
DROP COLUMN "deletedAt",
ADD COLUMN     "answeredEnc" BYTEA NOT NULL,
ADD COLUMN     "hiddenAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "CircleRequest_circleId_createdAt_id_idx" ON "CircleRequest"("circleId", "createdAt" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "CircleRequest_userId_pointId_idx" ON "CircleRequest"("userId", "pointId");

-- CreateIndex
CREATE INDEX "Testimony_circleId_createdAt_id_idx" ON "Testimony"("circleId", "createdAt" DESC, "id" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "Testimony_circleId_userId_pointId_key" ON "Testimony"("circleId", "userId", "pointId");

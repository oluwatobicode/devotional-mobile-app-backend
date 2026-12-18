-- AlterTable: morning push queued once per word (block 6.3)
ALTER TABLE "WordOfTheDay" ADD COLUMN     "pushQueuedAt" TIMESTAMP(3);

-- one feedback row per user, verse and kind: keep the newest of any repeats
DELETE FROM "VerseFeedback" f
USING "VerseFeedback" g
WHERE f."userId" = g."userId" AND f."verseId" = g."verseId" AND f.kind = g.kind
  AND (f."createdAt", f.id) < (g."createdAt", g.id);

-- CreateIndex
CREATE UNIQUE INDEX "VerseFeedback_userId_verseId_kind_key" ON "VerseFeedback"("userId", "verseId", "kind");

-- Block 4.3: outbox, push worker and inbox (docs/backend.md section 9).
--
-- Nothing wrote PushOutbox before this block, so the table is empty; "kind" still gets a
-- temporary default so the migration can't fail on a database that has rows.

-- AlterEnum: SENDING = claimed by a worker (claimedAt); taken back if still SENDING 2 minutes later.
ALTER TYPE "OutboxStatus" ADD VALUE 'SENDING';

-- AlterTable
ALTER TABLE "PushOutbox" ADD COLUMN     "batchCount" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "circleId" TEXT,
ADD COLUMN     "claimedAt" TIMESTAMP(3),
ADD COLUMN     "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN     "kind" TEXT NOT NULL DEFAULT 'unknown',
ADD COLUMN     "params" JSONB,
ADD COLUMN     "receiptsCheckedAt" TIMESTAMP(3),
ADD COLUMN     "settledAt" TIMESTAMP(3),
ADD COLUMN     "tickets" JSONB;

ALTER TABLE "PushOutbox" ALTER COLUMN "kind" DROP DEFAULT;

-- CreateIndex
CREATE INDEX "PushOutbox_status_sentAt_idx" ON "PushOutbox"("status", "sentAt");

-- CreateIndex
CREATE INDEX "PushOutbox_settledAt_idx" ON "PushOutbox"("settledAt");

-- One waiting row per batch (e.g. "prayed:<requestId>"): later notifications in the window
-- update it instead of adding another. Partial, so sent rows don't block the next window.
CREATE UNIQUE INDEX "PushOutbox_pending_batchKey_key" ON "PushOutbox"("userId", "batchKey")
  WHERE "status" = 'PENDING' AND "batchKey" IS NOT NULL;

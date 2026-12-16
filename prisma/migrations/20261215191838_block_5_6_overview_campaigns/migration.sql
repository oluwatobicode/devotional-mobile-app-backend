-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "MessageChannel" ADD VALUE 'INBOX';
ALTER TYPE "MessageChannel" ADD VALUE 'PUSH_AND_INBOX';

-- AlterTable
ALTER TABLE "Campaign" ADD COLUMN     "cancelledAt" TIMESTAMP(3),
ADD COLUMN     "cancelledById" TEXT,
ADD COLUMN     "deepLink" TEXT,
ADD COLUMN     "expandCursor" TEXT,
ADD COLUMN     "expandedAt" TIMESTAMP(3),
ADD COLUMN     "recipientCount" INTEGER,
ADD COLUMN     "startedAt" TIMESTAMP(3),
ADD COLUMN     "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN     "updatedById" TEXT;

-- AlterTable
ALTER TABLE "CampaignRecipient" ADD COLUMN     "inboxItemId" TEXT,
ADD COLUMN     "pushOutboxId" TEXT;

-- AlterTable
ALTER TABLE "Preferences" ADD COLUMN     "notifyAnnouncements" BOOLEAN NOT NULL DEFAULT true;

-- CreateIndex
CREATE INDEX "Campaign_status_scheduledAt_idx" ON "Campaign"("status", "scheduledAt");

-- CreateIndex
CREATE INDEX "CampaignRecipient_campaignId_status_idx" ON "CampaignRecipient"("campaignId", "status");

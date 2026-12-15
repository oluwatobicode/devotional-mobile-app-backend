-- Block 4.5: invites and members.
--
-- 1. CircleInvite.expiresOn (a DATE) becomes expiresAt (a timestamp): a code lasts exactly
--    7 days from when it was made, whatever the time zone. Nothing wrote CircleInvite before
--    this block, so the table is empty; any stray row is removed rather than given a made-up
--    expiry.
DELETE FROM "CircleInvite";

ALTER TABLE "CircleInvite" DROP COLUMN "expiresOn",
ADD COLUMN     "expiresAt" TIMESTAMP(3) NOT NULL;

-- 2. One live code per circle: asking for a new code revokes the old one in the same
--    transaction (under the circle's row lock), and this keeps it that way.
CREATE UNIQUE INDEX "CircleInvite_one_live_code_per_circle"
  ON "CircleInvite" ("circleId")
  WHERE "revokedAt" IS NULL;

-- 3. One owner per circle among the members still in it. Ownership handover clears the
--    leaver's badge before giving it to the heir, in one transaction.
CREATE UNIQUE INDEX "CircleMember_one_owner_per_circle"
  ON "CircleMember" ("circleId")
  WHERE "badge" = 'OWNER' AND "leftAt" IS NULL;

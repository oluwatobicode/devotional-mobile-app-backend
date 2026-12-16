-- Phase 5 review: the one-time staff setup code. Until a staff member turns two-factor on,
-- the setup step also needs this code (stored as its SHA-256, with a 24-hour expiry).
-- Staff who already have two-factor on are unaffected; one still setting up needs a code
-- from `npm run admin:create` (or a super admin's staff-role change).

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "totpSetupCodeExpiresAt" TIMESTAMP(3),
ADD COLUMN     "totpSetupCodeHash" TEXT;


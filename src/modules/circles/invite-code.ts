import { randomInt } from 'node:crypto';
import type { Prisma } from '../../generated/prisma/client';

// invite codes: LAMBA-XXXX-XXXX, 8 chars without 0 O 1 I L; stored upper case
export const INVITE_CODE_PREFIX = 'LAMBA-';
export const INVITE_CODE_LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const INVITE_CODE_LENGTH = 8;
// codes made before block 6.4 (LAMBA-XXXX) keep working until renewed or expired
export const LEGACY_INVITE_CODE_LENGTH = 4;

// A code works for 7 days from the moment it is made.
export const INVITE_TTL_MS = 7 * 24 * 3600_000;

// codes dead 30 days may be reused, so old chat codes can't open new circles
export const INVITE_REUSE_AFTER_MS = 30 * 24 * 3600_000;

// Tries to find a free code before giving up (31^8 ≈ 852 billion codes).
const MAX_CODE_TRIES = 10;

const BODY_PATTERN = new RegExp(
  `^(?:[${INVITE_CODE_LETTERS}]{${INVITE_CODE_LENGTH}}|[${INVITE_CODE_LETTERS}]{${LEGACY_INVITE_CODE_LENGTH}})$`,
);

// LAMBA- + the body, an 8-char body split 4-4 for reading aloud
function formatCode(body: string): string {
  return body.length === INVITE_CODE_LENGTH
    ? `${INVITE_CODE_PREFIX}${body.slice(0, 4)}-${body.slice(4)}`
    : INVITE_CODE_PREFIX + body;
}

// A new random code, from a cryptographic source.
export function makeInviteCode(): string {
  let body = '';
  for (let i = 0; i < INVITE_CODE_LENGTH; i++) {
    body += INVITE_CODE_LETTERS[randomInt(INVITE_CODE_LETTERS.length)];
  }
  return formatCode(body);
}

// typed code → LAMBA-XXXX-XXXX (or an old LAMBA-XXXX), else null (INVITE_INVALID)
export function normalizeInviteCode(input: string): string | null {
  if (input.length > 64) return null;
  const raw = input.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const body = raw.startsWith('LAMBA') ? raw.slice(5) : raw;
  return BODY_PATTERN.test(body) ? formatCode(body) : null;
}

// Where a code is live: not revoked, not expired, in a circle that isn't closed.
export const liveInviteWhere = (
  code: string,
  now: Date,
): Prisma.CircleInviteWhereInput => ({
  code,
  revokedAt: null,
  expiresAt: { gt: now },
  circle: { deletedAt: null },
});

// Revokes the circle's live code, if it has one.
export async function revokeInvite(
  tx: Prisma.TransactionClient,
  circleId: string,
  now: Date,
): Promise<void> {
  await tx.circleInvite.updateMany({
    where: { circleId, revokedAt: null },
    data: { revokedAt: now },
  });
}

// issue a 7-day code; caller holds the lock and revoked the old one
export async function issueInvite(
  tx: Prisma.TransactionClient,
  circleId: string,
  now: Date,
): Promise<{ code: string; expiresAt: Date }> {
  const expiresAt = new Date(now.getTime() + INVITE_TTL_MS);
  const reuseBefore = new Date(now.getTime() - INVITE_REUSE_AFTER_MS);
  for (let i = 0; i < MAX_CODE_TRIES; i++) {
    const code = makeInviteCode();
    const rows = await tx.$queryRaw<{ code: string }[]>`
      INSERT INTO "CircleInvite" (code, "circleId", "expiresAt", "createdAt")
      VALUES (${code}, ${circleId}, ${expiresAt}, ${now})
      ON CONFLICT (code) DO UPDATE SET
        "circleId" = EXCLUDED."circleId",
        "expiresAt" = EXCLUDED."expiresAt",
        "revokedAt" = NULL,
        "createdAt" = EXCLUDED."createdAt"
      WHERE "CircleInvite"."expiresAt" < ${reuseBefore}
      RETURNING code`;
    if (rows.length) return { code, expiresAt };
  }
  // 31^8 codes: unreachable unless the random source is broken.
  throw new Error('Could not find a free invite code');
}

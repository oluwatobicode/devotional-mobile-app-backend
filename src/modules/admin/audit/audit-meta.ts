import { Prisma } from '../../../generated/prisma/client';

// the only top-level meta keys that may hold a user id (backend.md §16, §19)
export const AUDIT_USER_ID_KEYS = [
  'userId',
  'newOwnerId',
  'from',
  'to',
  'targetId',
  'itemId',
] as const;

export type AuditUserIdKey = (typeof AUDIT_USER_ID_KEYS)[number];

// null every top-level meta value equal to a deleted user's id (GIN index on meta)
export async function stripUserFromAuditMeta(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<number> {
  const matches = AUDIT_USER_ID_KEYS.map(
    (key) => Prisma.sql`meta @> ${JSON.stringify({ [key]: userId })}::jsonb`,
  );
  return tx.$executeRaw`
    UPDATE "AuditLog"
    SET meta = meta || (
      SELECT jsonb_object_agg(e.key, 'null'::jsonb)
      FROM jsonb_each(meta) e
      WHERE e.value = to_jsonb(${userId}::text))
    WHERE ${Prisma.join(matches, ' OR ')}`;
}

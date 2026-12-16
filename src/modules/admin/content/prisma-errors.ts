import { Prisma } from '../../../generated/prisma/client';

/** A unique constraint failed (e.g. creating a row whose id exists). */
export function isUniqueViolation(err: unknown): boolean {
  return (
    err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002'
  );
}

/** A foreign key blocked the write (e.g. deleting a row others point at). */
export function isForeignKeyViolation(err: unknown): boolean {
  return (
    err instanceof Prisma.PrismaClientKnownRequestError &&
    (err.code === 'P2003' || err.code === 'P2014')
  );
}

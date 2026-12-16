import type { Prisma } from '../../generated/prisma/client';
import { ReportTarget } from '../../generated/prisma/enums';

// reports go with the item they are about (Phase 5 fixes)

// delete every report about these items
export async function deleteReportsAbout(
  tx: Prisma.TransactionClient,
  type: ReportTarget,
  ids: readonly string[],
): Promise<number> {
  if (!ids.length) return 0;
  const { count } = await tx.report.deleteMany({
    where: { targetType: type, targetId: { in: [...ids] } },
  });
  return count;
}

// hard-delete a circle (caller holds its row lock), then reports about it and its posts
export async function deleteCircleWithReports(
  tx: Prisma.TransactionClient,
  circleId: string,
): Promise<void> {
  // ids first: the posts cascade with the circle
  const testimonies = await tx.testimony.findMany({
    where: { circleId },
    select: { id: true },
  });
  const requests = await tx.circleRequest.findMany({
    where: { circleId },
    select: { id: true },
  });
  // circle (and its post rows) before report rows: the row order hide and dismiss use
  await tx.circle.delete({ where: { id: circleId } });
  await deleteReportsAbout(tx, ReportTarget.CIRCLE, [circleId]);
  await deleteReportsAbout(
    tx,
    ReportTarget.TESTIMONY,
    testimonies.map((t) => t.id),
  );
  await deleteReportsAbout(
    tx,
    ReportTarget.CIRCLE_REQUEST,
    requests.map((r) => r.id),
  );
}

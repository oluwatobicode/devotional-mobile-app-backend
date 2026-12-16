-- CreateIndex
CREATE INDEX "AuditLog_meta_idx" ON "AuditLog" USING GIN ("meta" jsonb_path_ops);

-- reports about items that no longer exist go (reports now go with their item)
DELETE FROM "Report" r
WHERE (r."targetType" = 'TESTIMONY' AND NOT EXISTS (SELECT 1 FROM "Testimony" t WHERE t.id = r."targetId"))
   OR (r."targetType" = 'CIRCLE_REQUEST' AND NOT EXISTS (SELECT 1 FROM "CircleRequest" q WHERE q.id = r."targetId"))
   OR (r."targetType" = 'CIRCLE' AND NOT EXISTS (SELECT 1 FROM "Circle" c WHERE c.id = r."targetId"))
   OR (r."targetType" = 'USER' AND NOT EXISTS (SELECT 1 FROM "User" u WHERE u.id = r."targetId"));

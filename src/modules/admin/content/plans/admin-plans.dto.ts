import { z } from 'zod';
import { readingPlanSchema } from '../../../plans/dto/reading-plan.dto';

/**
 * `POST /v1/admin/plans`: the app's plan shape (same rules as the seed file). A new plan goes to
 * the end of the list, shown at once (send `hidden: true` to prepare it first).
 */
export const adminPlanCreateSchema = readingPlanSchema.extend({
  hidden: z.boolean().optional(),
});
export type AdminPlanCreate = z.output<typeof adminPlanCreateSchema>;

/**
 * `PATCH /v1/admin/plans/:id`: any field but the id (title, text, days, …). `null` clears an
 * optional field.
 */
export const adminPlanPatchSchema = readingPlanSchema
  .omit({ id: true })
  .extend({
    darkText: z.boolean().nullable().optional(),
    readers: z.number().int().min(0).nullable().optional(),
    meta: z.string().nullable().optional(),
    tag: z.string().nullable().optional(),
    challenge: z.string().nullable().optional(),
  })
  .partial()
  .strict()
  .refine((b) => Object.values(b).some((v) => v !== undefined), {
    message: 'Nothing to change.',
  });
export type AdminPlanPatch = z.output<typeof adminPlanPatchSchema>;

/** `PUT /v1/admin/plans/order`: every plan id, hidden ones included, in the new order. */
export const adminPlanOrderSchema = z
  .object({
    ids: z
      .array(z.string().min(1).max(64))
      .min(1)
      .max(500)
      .refine((ids) => new Set(ids).size === ids.length, {
        message: 'A plan is listed twice.',
      }),
  })
  .strict();
export type AdminPlanOrder = z.output<typeof adminPlanOrderSchema>;

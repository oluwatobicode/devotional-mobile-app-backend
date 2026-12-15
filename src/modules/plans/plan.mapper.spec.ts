import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readingPlanFileSchema } from './dto/reading-plan.dto';
import { planColumns, toReadingPlan } from './plan.mapper';

const file = JSON.parse(
  readFileSync(
    join(__dirname, '../../../prisma/data/reading-plans.json'),
    'utf8',
  ),
) as unknown;

describe('reading plans data file and mapper', () => {
  it('the data file passes the schema', () => {
    expect(readingPlanFileSchema.parse(file).length).toBeGreaterThan(0);
  });

  it('a plan stored and read back is the plan in the file, field for field', () => {
    const plans = readingPlanFileSchema.parse(file);
    for (const [i, plan] of plans.entries()) {
      // jsonb reorders keys; the mapper puts them back.
      const columns = planColumns(plan, i);
      const stored = {
        id: plan.id,
        ...columns,
        days: columns.days.map((d) =>
          Object.fromEntries(Object.entries(d).reverse()),
        ),
      };
      expect(toReadingPlan(stored)).toEqual(plan);
      expect(JSON.stringify(toReadingPlan(stored).days)).toBe(
        JSON.stringify(plan.days),
      );
    }
  });

  it('refuses a misspelt field, a repeated id and a day ending before it starts', () => {
    const [first] = readingPlanFileSchema.parse(file);
    expect(
      readingPlanFileSchema.safeParse([{ ...first, titel: 'x' }]).success,
    ).toBe(false);
    expect(readingPlanFileSchema.safeParse([first, first]).success).toBe(false);
    expect(
      readingPlanFileSchema.safeParse([
        { ...first, days: [{ book: 'MAT', from: 3, to: 1, title: 'x' }] },
      ]).success,
    ).toBe(false);
  });
});

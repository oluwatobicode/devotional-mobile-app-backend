import { z } from 'zod';
import { AppException } from '../errors/app.exception';
import { NUL_MESSAGE } from '../utils/no-nul';
import { ZodValidationPipe } from './zod-validation.pipe';

const schema = z.object({
  name: z.string().min(1, 'Please add a name.'),
  size: z.number().int(),
});

function errorOf(fn: () => unknown): AppException {
  try {
    fn();
  } catch (e) {
    return e as AppException;
  }
  throw new Error('expected an error');
}

describe('ZodValidationPipe', () => {
  const pipe = new ZodValidationPipe(schema);

  it('returns the parsed value', () => {
    expect(pipe.transform({ name: 'Family', size: 4 })).toEqual({
      name: 'Family',
      size: 4,
    });
  });

  it("uses the schema's own message when it has one", () => {
    const err = errorOf(() => pipe.transform({ name: '', size: 4 }));
    expect(err).toBeInstanceOf(AppException);
    expect(err.getStatus()).toBe(400);
    expect(err.error).toEqual({
      code: 'VALIDATION_FAILED',
      message: 'Please add a name.',
    });
  });

  it("falls back to a friendly message instead of Zod's wording", () => {
    const err = errorOf(() => pipe.transform({ name: 'Family', size: 'x' }));
    expect(err.error.message).toBe(
      'Some details are missing or not quite right.',
    );
  });

  it('refuses a NUL anywhere in the input, even in a field the schema drops', () => {
    for (const value of [
      { name: 'Fam\u0000ily', size: 4 },
      { name: 'Family', size: 4, extra: ['ok', { deep: 'x\u0000' }] },
      { name: 'Family', size: 4, ['k\u0000']: 1 },
    ]) {
      const err = errorOf(() => pipe.transform(value));
      expect(err.getStatus()).toBe(400);
      expect(err.error).toEqual({
        code: 'VALIDATION_FAILED',
        message: NUL_MESSAGE,
      });
    }
  });

  it('allowNul (sync push only) lets NUL through to the per-change checks', () => {
    const push = new ZodValidationPipe(schema, { allowNul: true });
    expect(push.transform({ name: 'a\u0000', size: 1 })).toEqual({
      name: 'a\u0000',
      size: 1,
    });
  });
});

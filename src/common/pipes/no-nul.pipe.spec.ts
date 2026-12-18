import { AppException } from '../errors/app.exception';
import { NUL_MESSAGE } from '../utils/no-nul';
import { NoNulPipe } from './no-nul.pipe';

describe('NoNulPipe', () => {
  const pipe = new NoNulPipe();

  it('passes values without NUL through unchanged', () => {
    const body = { a: 'x', b: [1, 'y'] };
    expect(pipe.transform(body, { type: 'body' })).toBe(body);
    expect(pipe.transform('JHN.3.16', { type: 'param' })).toBe('JHN.3.16');
  });

  it('refuses NUL in a query or param with 400 VALIDATION_FAILED', () => {
    for (const type of ['query', 'param'] as const) {
      let err: unknown;
      try {
        pipe.transform({ q: 'a\u0000' }, { type });
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(AppException);
      expect((err as AppException).getStatus()).toBe(400);
      expect((err as AppException).error).toEqual({
        code: 'VALIDATION_FAILED',
        message: NUL_MESSAGE,
      });
    }
  });

  it('leaves bodies (ZodValidationPipe checks them) and custom decorators alone', () => {
    expect(pipe.transform('a\u0000', { type: 'custom' })).toBe('a\u0000');
    expect(pipe.transform({ t: 'a\u0000' }, { type: 'body' })).toEqual({
      t: 'a\u0000',
    });
  });
});

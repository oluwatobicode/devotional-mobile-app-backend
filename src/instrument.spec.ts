import * as Sentry from '@sentry/nestjs';

// sentry must never collect bodies, headers or query strings (private text)
describe('Sentry data collection (instrument.ts)', () => {
  beforeAll(() => {
    // Sentry warns that Jest can't host its module hooks; that's expected here.
    const warn = jest
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined);
    jest.requireActual('./instrument');
    warn.mockRestore();
  });

  it('collects no bodies, headers, cookies, query strings or user info', () => {
    const client = Sentry.getClient();
    expect(client).toBeDefined();
    expect(client!.getDataCollectionOptions()).toMatchObject({
      httpBodies: [],
      httpHeaders: { request: false, response: false },
      cookies: false,
      urlQueryParams: false,
      userInfo: false,
      databaseQueryData: false,
      stackFrameVariables: false,
    });
  });
});

describe('Sentry Prisma redaction (instrument.ts)', () => {
  it('drops the text of Prisma errors and keeps other errors', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { redactPrismaEvent } = require('./instrument') as {
      redactPrismaEvent: (e: Sentry.ErrorEvent) => Sentry.ErrorEvent;
    };
    const event = redactPrismaEvent({
      type: undefined,
      exception: {
        values: [
          {
            type: 'PrismaClientValidationError',
            value: 'email: "ada@example.com"',
          },
          { type: 'DriverAdapterError', value: 'ada@example.com' },
          { type: 'TypeError', value: 'x is undefined' },
        ],
      },
    });
    const values = event.exception!.values!;
    expect(values[0].value).toBe('(message redacted)');
    expect(values[1].value).toBe('(message redacted)');
    expect(values[2].value).toBe('x is undefined');
    expect(JSON.stringify(event)).not.toContain('ada@example.com');
  });
});

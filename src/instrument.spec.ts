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

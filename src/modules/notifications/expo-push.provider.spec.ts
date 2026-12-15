import { Logger } from '@nestjs/common';
import {
  EXPO_RECEIPTS_CHUNK,
  EXPO_RECEIPTS_URL,
  EXPO_SEND_CHUNK,
  EXPO_SEND_URL,
  ExpoPushProvider,
  maskToken,
  type PushMessage,
} from './expo-push.provider';

const message = (i: number): PushMessage => ({
  to: `ExponentPushToken[device-${i}]`,
  title: 'Bisi nudged you',
  body: 'Private-ish body text',
  channelId: 'circles',
  data: { url: '/circles/c1' },
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

function provider(
  answer: (url: string, body: unknown) => Response | Promise<Response>,
) {
  const p = new ExpoPushProvider();
  const calls: { url: string; body: unknown; headers: Headers }[] = [];
  p.fetchFn = jest.fn((input: string | URL | Request, init?: RequestInit) => {
    const url = input as string;
    const body: unknown = JSON.parse(init?.body as string);
    calls.push({ url, body, headers: new Headers(init?.headers) });
    return Promise.resolve(answer(url, body));
  }) as typeof fetch;
  return { p, calls };
}

describe('ExpoPushProvider', () => {
  let logged: string[];
  beforeEach(() => {
    logged = [];
    for (const level of ['log', 'warn', 'error'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation((msg: unknown) => {
        logged.push(String(msg));
      });
    }
  });
  afterEach(() => jest.restoreAllMocks());

  it('sends in chunks of 100, in order, and returns one ticket per message', async () => {
    const { p, calls } = provider((_url, body) =>
      json({
        data: (body as PushMessage[]).map((m) => ({
          status: 'ok',
          id: `t-${m.to}`,
        })),
      }),
    );
    const messages = Array.from({ length: 250 }, (_, i) => message(i));
    const tickets = await p.send(messages);

    expect(calls.map((c) => c.url)).toEqual([
      EXPO_SEND_URL,
      EXPO_SEND_URL,
      EXPO_SEND_URL,
    ]);
    expect(calls.map((c) => (c.body as unknown[]).length)).toEqual([
      EXPO_SEND_CHUNK,
      EXPO_SEND_CHUNK,
      50,
    ]);
    expect(tickets).toHaveLength(250);
    expect(tickets[0]).toEqual({
      status: 'ok',
      id: 't-ExponentPushToken[device-0]',
    });
    expect(tickets[249]).toEqual({
      status: 'ok',
      id: 't-ExponentPushToken[device-249]',
    });
    expect(calls[0].headers.get('content-type')).toBe('application/json');
  });

  it('maps ticket errors: DeviceNotRegistered is final, MessageRateExceeded retryable', async () => {
    const { p } = provider(() =>
      json({
        data: [
          { status: 'ok', id: 'a' },
          {
            status: 'error',
            message:
              '"ExponentPushToken[device-1]" is not a registered push notification recipient',
            details: { error: 'DeviceNotRegistered' },
          },
          { status: 'error', details: { error: 'MessageRateExceeded' } },
          { status: 'error', details: { error: 'MessageTooBig' } },
        ],
      }),
    );
    expect(await p.send([0, 1, 2, 3].map(message))).toEqual([
      { status: 'ok', id: 'a' },
      { status: 'error', error: 'DeviceNotRegistered', retryable: false },
      { status: 'error', error: 'MessageRateExceeded', retryable: true },
      { status: 'error', error: 'MessageTooBig', retryable: false },
    ]);
  });

  it('a failed request fails only its own chunk: 5xx and 429 retryable, other 4xx not', async () => {
    let call = 0;
    const { p } = provider((_url, body) => {
      call++;
      if (call === 1) return json({ errors: [{ code: 'INTERNAL' }] }, 503);
      if (call === 2) return json({ errors: [{ code: 'BAD' }] }, 400);
      return json({
        data: (body as unknown[]).map((_, i) => ({
          status: 'ok',
          id: `x${i}`,
        })),
      });
    });
    const tickets = await p.send(
      Array.from({ length: 201 }, (_, i) => message(i)),
    );
    expect(tickets[0]).toEqual({
      status: 'error',
      error: 'HTTP_503',
      retryable: true,
    });
    expect(tickets[100]).toEqual({
      status: 'error',
      error: 'HTTP_400',
      retryable: false,
    });
    expect(tickets[200]).toEqual({ status: 'ok', id: 'x0' });
  });

  it('a network error makes retryable tickets and is never thrown', async () => {
    const p = new ExpoPushProvider();
    p.fetchFn = jest.fn(() =>
      Promise.reject(new TypeError('fetch failed')),
    ) as typeof fetch;
    expect(await p.send([message(1)])).toEqual([
      { status: 'error', error: 'NETWORK', retryable: true },
    ]);
  });

  it('a missing ticket is retryable', async () => {
    const { p } = provider(() => json({ data: [{ status: 'ok', id: 'a' }] }));
    expect(await p.send([message(1), message(2)])).toEqual([
      { status: 'ok', id: 'a' },
      { status: 'error', error: 'NoTicket', retryable: true },
    ]);
  });

  it('reads receipts in chunks of 300; ids not ready are left out', async () => {
    const { p, calls } = provider((url, body) => {
      expect(url).toBe(EXPO_RECEIPTS_URL);
      const ids = (body as { ids: string[] }).ids;
      return json({
        data: Object.fromEntries(
          ids
            .filter((id) => id !== 'r-5')
            .map((id) => [
              id,
              id === 'r-1'
                ? {
                    status: 'error',
                    message: 'gone',
                    details: { error: 'DeviceNotRegistered' },
                  }
                : { status: 'ok' },
            ]),
        ),
      });
    });
    const ids = Array.from({ length: 650 }, (_, i) => `r-${i}`);
    const receipts = await p.getReceipts(ids);

    expect(calls.map((c) => (c.body as { ids: string[] }).ids.length)).toEqual([
      EXPO_RECEIPTS_CHUNK,
      EXPO_RECEIPTS_CHUNK,
      50,
    ]);
    expect(receipts.size).toBe(649);
    expect(receipts.get('r-0')).toEqual({ status: 'ok' });
    expect(receipts.get('r-1')).toEqual({
      status: 'error',
      error: 'DeviceNotRegistered',
    });
    expect(receipts.has('r-5')).toBe(false);
  });

  it('a failed receipts request throws (the rows are asked again next run)', async () => {
    const { p } = provider(() => json({}, 502));
    await expect(p.getReceipts(['a'])).rejects.toThrow('HTTP 502');
  });

  it('never logs message text or whole tokens', async () => {
    const { p } = provider(() => json({}, 500));
    await p.send([message(1)]);
    const net = new ExpoPushProvider();
    net.fetchFn = jest.fn(() =>
      Promise.reject(new Error('ExponentPushToken[device-1] Private-ish')),
    ) as typeof fetch;
    await net.send([message(1)]);
    expect(logged.length).toBeGreaterThan(0);
    for (const line of logged) {
      expect(line).not.toContain('device-1');
      expect(line).not.toContain('Private-ish');
      expect(line).not.toContain('nudged');
    }
  });

  it('maskToken keeps only the start of the token', () => {
    expect(maskToken('ExponentPushToken[abcdefghij]')).toBe(
      'ExponentPushToken[abcd…]',
    );
    expect(maskToken('weird')).toBe('weir…');
  });
});

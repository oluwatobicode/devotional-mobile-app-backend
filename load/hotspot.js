// one user, DEVICES phones pushing at the same moment: lock contention on the user's sync lock
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter } from 'k6/metrics';
import exec from 'k6/execution';
import {
  BASE,
  USERS,
  auth,
  history,
  maxBatch,
  morningBatch,
} from './lib/common.js';

const MODE = __ENV.MODE || 'typical';
const USER = Number(__ENV.USER_INDEX || 1999);
const DEVICES = Number(__ENV.DEVICES || 3);
const limited = new Counter('rate_limited');

export const options = {
  scenarios: {
    // each round all devices fire together; ROUNDS rounds, PAUSE seconds apart
    hot: {
      executor: 'per-vu-iterations',
      vus: DEVICES,
      iterations: Number(__ENV.ROUNDS || 15),
      maxDuration: '10m',
    },
  },
  summaryTrendStats: ['avg', 'p(50)', 'p(95)', 'p(99)', 'max'],
};

function batch(device, round) {
  if (MODE === 'max') return maxBatch(USER, device * 1000 + round);
  if (MODE === 'import') return history(USER + device * 10000).slice(0, 500);
  return morningBatch(USER, device * 1000 + round);
}

export default function () {
  const device = exec.vu.idInTest - 1;
  const round = exec.vu.iterationInScenario;
  // line up on the next whole PAUSE-second boundary so devices collide
  const pause = Number(__ENV.PAUSE || 3) * 1000;
  sleep((pause - (Date.now() % pause)) / 1000);
  const token = USERS[USER].tokens[device % USERS[USER].tokens.length];
  const res = http.post(
    `${BASE}/sync/push`,
    JSON.stringify({ changes: batch(device, round) }),
    {
      ...auth(token, MODE === 'import' ? { 'X-Sync-Import': 'initial' } : {}),
      tags: { name: `hot-push-${MODE}` },
      timeout: '120s',
    },
  );
  if (res.status === 429) limited.add(1);
  check(res, { 'push 200': (r) => r.status === 200 });
}

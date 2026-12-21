// sync push: MODE=typical (5-20 changes) or MODE=max (500 long prayer points, ~1.8 MB)
import http from 'k6/http';
import { check } from 'k6';
import { Counter } from 'k6/metrics';
import exec from 'k6/execution';
import {
  BASE,
  USERS,
  auth,
  maxBatch,
  morningBatch,
  userRange,
} from './lib/common.js';

const MODE = __ENV.MODE || 'typical';
const limited = new Counter('rate_limited');
const rejected = new Counter('changes_rejected');
const range = userRange();

export const options = {
  scenarios: {
    push: {
      executor: 'constant-vus',
      vus: Number(__ENV.VUS || 10),
      duration: __ENV.DURATION || '60s',
    },
  },
  summaryTrendStats: ['avg', 'p(50)', 'p(95)', 'p(99)', 'max'],
};

export default function () {
  const n = exec.scenario.iterationInTest;
  const index = range.from + (n % range.size);
  const changes = MODE === 'max' ? maxBatch(index, n) : morningBatch(index, n);
  const res = http.post(`${BASE}/sync/push`, JSON.stringify({ changes }), {
    ...auth(USERS[index].tokens[0]),
    tags: { name: `push-${MODE}` },
    timeout: '120s',
  });
  if (res.status === 429) limited.add(1);
  if (check(res, { 'push 200': (r) => r.status === 200 })) {
    rejected.add(res.json('data.rejected').length);
  } else if (__ENV.DEBUG) {
    console.log(res.status, res.body && res.body.slice(0, 200));
  }
}

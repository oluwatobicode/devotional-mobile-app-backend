// email sign-in (bcrypt cost 12): how many a second one instance takes
import http from 'k6/http';
import { check } from 'k6';
import exec from 'k6/execution';
import { BASE, USERS, userRange } from './lib/common.js';

const range = userRange();

export const options = {
  scenarios: {
    signin: {
      executor: 'constant-vus',
      vus: Number(__ENV.VUS || 10),
      duration: __ENV.DURATION || '20s',
    },
  },
  summaryTrendStats: ['avg', 'p(50)', 'p(95)', 'p(99)', 'max'],
};

export default function () {
  const n = exec.scenario.iterationInTest;
  const user = USERS[range.from + (n % range.size)];
  // a different client ip per request, so the per-ip limit (20 a minute) doesn't hide the cost
  const ip = `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`;
  const res = http.post(
    `${BASE}/auth/sign-in`,
    JSON.stringify({ email: user.email, password: 'load test passphrase 42' }),
    {
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip },
      tags: { name: 'sign-in' },
    },
  );
  check(res, { 'sign-in 200': (r) => r.status === 200 });
}

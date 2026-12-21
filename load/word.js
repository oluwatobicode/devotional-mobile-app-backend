// GET /me/word-of-the-day alone: cold (job not run yet: computed on the request) or warm (saved)
import http from 'k6/http';
import { check } from 'k6';
import exec from 'k6/execution';
import { BASE, USERS, auth, userRange } from './lib/common.js';

const range = userRange();

export const options = {
  scenarios: {
    word: {
      executor: __ENV.ONCE ? 'shared-iterations' : 'constant-vus',
      vus: Number(__ENV.VUS || 10),
      ...(__ENV.ONCE
        ? { iterations: range.size }
        : { duration: __ENV.DURATION || '30s' }),
    },
  },
  summaryTrendStats: ['avg', 'p(50)', 'p(95)', 'p(99)', 'max'],
};

export default function () {
  const index = range.from + (exec.scenario.iterationInTest % range.size);
  const res = http.get(`${BASE}/me/word-of-the-day`, {
    ...auth(USERS[index].tokens[0]),
    tags: { name: 'word-of-the-day' },
  });
  check(res, { 'word 200': (r) => r.status === 200 });
}

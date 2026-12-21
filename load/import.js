// first sign-in upload: each user's ~4 months of history in import pushes of up to 500
import http from 'k6/http';
import { check } from 'k6';
import { Counter, Trend } from 'k6/metrics';
import exec from 'k6/execution';
import { BASE, USERS, auth, history, userRange } from './lib/common.js';

const applied = new Counter('changes_applied');
const rejected = new Counter('changes_rejected');
const changesPerPush = new Trend('changes_per_push');
const range = userRange();

export const options = {
  scenarios: {
    import: {
      executor: 'shared-iterations',
      vus: Number(__ENV.VUS || 10),
      iterations: range.size,
      maxDuration: '30m',
    },
  },
  summaryTrendStats: ['avg', 'p(50)', 'p(95)', 'p(99)', 'max'],
};

export default function () {
  const index = range.from + exec.scenario.iterationInTest;
  const user = USERS[index];
  const changes = history(index);
  for (let i = 0; i < changes.length; i += 500) {
    const batch = changes.slice(i, i + 500);
    const res = http.post(
      `${BASE}/sync/push`,
      JSON.stringify({ changes: batch }),
      {
        ...auth(user.tokens[0], { 'X-Sync-Import': 'initial' }),
        tags: { name: 'push-import' },
        timeout: '120s',
      },
    );
    changesPerPush.add(batch.length);
    const ok = check(res, { 'import 200': (r) => r.status === 200 });
    if (ok) {
      const body = res.json('data');
      applied.add(body.applied);
      rejected.add(body.rejected.length);
      if (body.rejected.length && __ENV.DEBUG)
        console.log(JSON.stringify(body.rejected.slice(0, 3)));
    } else if (__ENV.DEBUG) {
      console.log(res.status, res.body && res.body.slice(0, 200));
    }
  }
}

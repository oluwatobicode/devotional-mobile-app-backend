// sync pull: MODE=full (since=0, every page) or MODE=incremental (~20 new rows)
import http from 'k6/http';
import { check } from 'k6';
import { Counter, Trend } from 'k6/metrics';
import exec from 'k6/execution';
import { BASE, USERS, auth, userRange } from './lib/common.js';

const MODE = __ENV.MODE || 'full';
const fullPull = new Trend('full_pull_duration', true);
const rows = new Counter('rows_pulled');
const limited = new Counter('rate_limited');
const range = userRange();

export const options = {
  scenarios: {
    pull: {
      executor: 'constant-vus',
      vus: Number(__ENV.VUS || 10),
      duration: __ENV.DURATION || '60s',
    },
  },
  summaryTrendStats: ['avg', 'p(50)', 'p(95)', 'p(99)', 'max'],
};

// incremental: start 20 rows back from each user's latest rev (cursors.mjs)
const CURSORS =
  MODE === 'incremental' ? JSON.parse(open('./.out/cursors-back20.json')) : {};

export default function () {
  const index = range.from + (exec.scenario.iterationInTest % range.size);
  const token = USERS[index].tokens[0];
  if (MODE === 'incremental') {
    const since = CURSORS[USERS[index].id] || '0';
    const res = http.get(`${BASE}/sync/pull?since=${since}`, {
      ...auth(token),
      tags: { name: 'pull-incremental' },
    });
    if (res.status === 429) limited.add(1);
    if (check(res, { 'pull 200': (r) => r.status === 200 })) {
      rows.add(res.json('data.changes').length);
    }
    return;
  }
  const t0 = Date.now();
  const out = walk(token, '0', 'pull-full-page');
  if (out.ok) fullPull.add(Date.now() - t0);
}

// pulls page after page until hasMore is false
function walk(token, since, name) {
  let rev = since;
  let full = '';
  for (let page = 0; page < 50; page++) {
    const res = http.get(`${BASE}/sync/pull?since=${rev}${full}`, {
      ...auth(token),
      tags: { name },
    });
    if (res.status === 429) limited.add(1);
    if (!check(res, { 'pull 200': (r) => r.status === 200 }))
      return { ok: false, rev };
    const data = res.json('data');
    rows.add(data.changes.length);
    rev = data.rev;
    full = '&full=1';
    if (!data.hasMore) return { ok: true, rev };
  }
  return { ok: false, rev };
}

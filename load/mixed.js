// morning peak: each iteration is one person opening the app (pull, push, then the home screens)
import http from 'k6/http';
import { check, group, sleep } from 'k6';
import { Counter, Trend } from 'k6/metrics';
import exec from 'k6/execution';
import { BASE, USERS, auth, morningBatch, userRange } from './lib/common.js';

const range = userRange();
const sessionTime = new Trend('morning_session_duration', true);
const limited = new Counter('rate_limited');
const THINK = Number(__ENV.THINK || 0.5);
// cursors.json from cursors.mjs: { userId: rev }
const CURSORS = JSON.parse(open('./.out/cursors.json'));

// RATE set: open model, sessions started per second; else closed model with VUS
const scenario = __ENV.RATE
  ? {
      executor: 'constant-arrival-rate',
      rate: Number(__ENV.RATE),
      timeUnit: '1s',
      duration: __ENV.DURATION || '60s',
      preAllocatedVUs: Number(__ENV.RATE) * 6,
      maxVUs: Number(__ENV.RATE) * 20,
    }
  : {
      executor: 'constant-vus',
      vus: Number(__ENV.VUS || 10),
      duration: __ENV.DURATION || '60s',
    };

export const options = {
  scenarios: { mixed: scenario },
  summaryTrendStats: ['avg', 'p(50)', 'p(95)', 'p(99)', 'max'],
  // loose thresholds only so k6 prints each endpoint's latency
  thresholds: Object.fromEntries(
    [
      'pull',
      'push',
      'word-of-the-day',
      'me',
      'plans',
      'sermons',
      'circles',
      'circle-board',
    ].map((n) => [`http_req_duration{name:${n}}`, ['p(95)<60000']]),
  ),
};

// BASES: comma-separated base urls (several api instances); vus spread over them
const BASES = (__ENV.BASES || BASE).split(',');
const baseFor = (n) => BASES[n % BASES.length];

function get(url, token, name) {
  const res = http.get(url, { ...auth(token), tags: { name } });
  if (res.status === 429) limited.add(1);
  check(res, { [`${name} ok`]: (r) => r.status === 200 || r.status === 304 });
  return res;
}

export default function () {
  const n = exec.scenario.iterationInTest;
  const index = range.from + (n % range.size);
  const user = USERS[index];
  const token = user.tokens[0];
  const t0 = Date.now();

  const base = baseFor(n);
  const pull = get(
    `${base}/sync/pull?since=${CURSORS[user.id] || '0'}`,
    token,
    'pull',
  );
  sleep(THINK * Math.random());
  const push = http.post(
    `${base}/sync/push`,
    JSON.stringify({ changes: morningBatch(index, n) }),
    {
      ...auth(token),
      tags: { name: 'push' },
      timeout: '120s',
    },
  );
  if (push.status === 429) limited.add(1);
  check(push, { 'push ok': (r) => r.status === 200 });
  get(`${base}/me/word-of-the-day`, token, 'word-of-the-day');
  get(`${base}/me`, token, 'me');
  get(`${base}/plans`, token, 'plans');
  get(`${base}/sermons`, token, 'sermons');
  sleep(THINK * Math.random());
  const circles = get(`${base}/circles`, token, 'circles');
  const list = circles.status === 200 ? circles.json('data') : [];
  if (Array.isArray(list) && list.length)
    get(`${base}/circles/${list[0].id}`, token, 'circle-board');
  if (pull.status === 200 && push.status === 200)
    sessionTime.add(Date.now() - t0);
}

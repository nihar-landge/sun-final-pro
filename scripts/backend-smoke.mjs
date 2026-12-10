#!/usr/bin/env node
// Backend-only smoke test for CivicPulse.
//
// Talks to the API gateway exactly like the mobile app and the admin panel do.
// Requires Node 18+ (global fetch/FormData). No extra packages.
//
// Usage:
//   node scripts/backend-smoke.mjs
//   node scripts/backend-smoke.mjs http://127.0.0.1:8080

const BASE = (process.argv[2] || process.env.BASE_URL || 'http://127.0.0.1:8080').replace(/\/$/, '');
const ADMIN_EMAIL = 'admin@civicpulse.in';
const ADMIN_PASSWORD = 'Admin@123';
const CITIZEN_PASSWORD = 'Smoke@12345';

let pass = 0;
let fail = 0;

const check = (name, expected, actual) => {
  if (String(expected) === String(actual)) {
    pass += 1;
    console.log(`  OK   ${name} (${actual})`);
  } else {
    fail += 1;
    console.log(`  FAIL ${name} - expected ${expected}, got ${actual}`);
  }
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function call(method, path, { token, body, form } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload;
  if (form) {
    payload = form;
  } else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(BASE + path, { method, headers, body: payload });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json, text };
}

const login = async (email, password) =>
  call('POST', '/api/v1/auth/login', { body: { email, password } });

async function main() {
  console.log(`CivicPulse backend smoke test -> ${BASE}\n`);

  console.log('1. Gateway and authentication');
  const health = await call('GET', '/actuator/health');
  check('gateway health is UP', 'UP', health.json?.status);

  let admin;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    admin = await login(ADMIN_EMAIL, ADMIN_PASSWORD);
    if (admin.status === 200) break;
    await sleep(2000);
  }
  check('admin login', 200, admin.status);
  const adminToken = admin.json?.data?.accessToken ?? '';

  const citizenEmail = `smoke-${Date.now()}@civicpulse.test`;
  const registered = await call('POST', '/api/v1/auth/register', {
    body: { name: 'Smoke Citizen', email: citizenEmail, password: CITIZEN_PASSWORD },
  });
  check('citizen register', 201, registered.status);

  const citizen = await login(citizenEmail, CITIZEN_PASSWORD);
  check('citizen login', 200, citizen.status);
  const citizenToken = citizen.json?.data?.accessToken ?? '';

  const duplicate = await call('POST', '/api/v1/auth/register', {
    body: { name: 'Duplicate', email: ADMIN_EMAIL, password: CITIZEN_PASSWORD },
  });
  check('duplicate registration rejected', 409, duplicate.status);

  check('bad token rejected', 401, (await call('GET', '/api/v1/auth/me', { token: 'garbage' })).status);
  check('missing token rejected', 401, (await call('GET', '/api/v1/feedback')).status);

  console.log('\n2. Polls and one-person-one-vote');
  const poll = await call('POST', '/api/v1/polls', {
    token: adminToken,
    body: {
      title: `Smoke poll ${Date.now()}`,
      startTime: '2026-01-01T00:00:00',
      endTime: '2027-01-01T00:00:00',
      isAnonymous: true,
      options: ['Yes', 'No'],
    },
  });
  check('admin creates poll', 201, poll.status);
  const pollId = poll.json?.data?.id;
  const optionId = poll.json?.data?.results?.[0]?.optionId;

  const citizenPoll = await call('POST', '/api/v1/polls', {
    token: citizenToken,
    body: {
      title: 'Citizen attempt',
      startTime: '2026-01-01T00:00:00',
      endTime: '2027-01-01T00:00:00',
      options: ['A', 'B'],
    },
  });
  check('citizen cannot create poll', 403, citizenPoll.status);

  check('first vote accepted', 200,
    (await call('POST', `/api/v1/polls/${pollId}/vote`, { token: citizenToken, body: { optionId } })).status);
  check('second vote rejected', 409,
    (await call('POST', `/api/v1/polls/${pollId}/vote`, { token: citizenToken, body: { optionId } })).status);

  const results = await call('GET', `/api/v1/polls/${pollId}/results`, { token: citizenToken });
  check('hasVoted is true for the voter', 'true', results.json?.data?.hasVoted);

  console.log('\n3. Feedback workflow and photos');
  const feedback = await call('POST', '/api/v1/feedback', {
    token: citizenToken,
    body: {
      title: 'Smoke-test pothole',
      description: 'Created by the backend smoke script.',
      category: 'ROADS',
      latitude: 18.529,
      longitude: 73.862,
    },
  });
  check('feedback submitted', 201, feedback.status);
  const feedbackId = feedback.json?.data?.id;
  check('new feedback starts OPEN', 'OPEN', feedback.json?.data?.status);

  check('near-me responds', 200,
    (await call('GET', '/api/v1/feedback/near-me?lat=18.5204&lng=73.8567&radiusKm=5', { token: citizenToken })).status);

  check('upvote accepted', 200,
    (await call('POST', `/api/v1/feedback/${feedbackId}/upvote`, { token: adminToken })).status);
  check('duplicate upvote rejected', 409,
    (await call('POST', `/api/v1/feedback/${feedbackId}/upvote`, { token: adminToken })).status);

  check('OPEN -> IN_PROGRESS', 200,
    (await call('POST', `/api/v1/feedback/${feedbackId}/status`, { token: adminToken, body: { newStatus: 'IN_PROGRESS' } })).status);
  check('IN_PROGRESS -> RESOLVED', 200,
    (await call('POST', `/api/v1/feedback/${feedbackId}/status`, { token: adminToken, body: { newStatus: 'RESOLVED' } })).status);
  check('illegal transition rejected', 409,
    (await call('POST', `/api/v1/feedback/${feedbackId}/status`, { token: adminToken, body: { newStatus: 'IN_PROGRESS' } })).status);

  check('admin assigns and annotates', 200,
    (await call('PATCH', `/api/v1/feedback/${feedbackId}`, {
      token: adminToken,
      body: { assignedTo: 'Public Works', publicNote: 'Scheduled for repair' },
    })).status);
  check('audit trail readable', 200,
    (await call('GET', '/api/v1/feedback/admin/audit?limit=5', { token: adminToken })).status);

  const form = new FormData();
  form.append('file', new Blob([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], { type: 'image/png' }), 'smoke.png');
  check('photo upload accepted', 201,
    (await call('POST', `/api/v1/feedback/${feedbackId}/photos`, { token: adminToken, form })).status);

  const detail = await call('GET', `/api/v1/feedback/${feedbackId}`, { token: citizenToken });
  const photoUrl = detail.json?.data?.images?.[0];
  check('detail lists one photo', 'true', Boolean(photoUrl));
  if (photoUrl) {
    check('photo is served through the gateway', 200, (await fetch(BASE + photoUrl)).status);
  }

  const bigForm = new FormData();
  bigForm.append('file', new Blob([Buffer.alloc(6 * 1024 * 1024)], { type: 'image/png' }), 'too-big.png');
  check('oversized photo rejected', 400,
    (await call('POST', `/api/v1/feedback/${feedbackId}/photos`, { token: adminToken, form: bigForm })).status);

  console.log('\n4. Notifications, analytics and roles');
  let inboxRows = 0;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const inbox = await call('GET', '/api/v1/notifications/inbox', { token: citizenToken });
    inboxRows = Array.isArray(inbox.json?.data) ? inbox.json.data.length : 0;
    if (inboxRows > 0) break;
    await sleep(1000);
  }
  check('inbox has status-change rows', 'true', inboxRows > 0);

  const unread = await call('GET', '/api/v1/notifications/unread-count', { token: citizenToken });
  check('unread count is positive', 'true', Number(unread.json?.data) > 0);

  check('citizen blocked from user admin', 403,
    (await call('GET', '/api/v1/auth/admin/users', { token: citizenToken })).status);

  const me = await call('GET', '/api/v1/auth/me', { token: adminToken });
  const adminId = me.json?.data?.id;
  check('admin cannot demote self', 409,
    (await call('PATCH', `/api/v1/auth/admin/users/${adminId}/role`, {
      token: adminToken,
      body: { newRole: 'CITIZEN' },
    })).status);

  console.log('\n------------------------------');
  console.log(`Smoke test: ${pass} passed, ${fail} failed`);
  console.log('------------------------------');
  if (fail > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error('Smoke test could not finish:', error.message);
  process.exitCode = 1;
});

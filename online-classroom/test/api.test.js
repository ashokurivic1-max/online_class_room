'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../server');

let app;
let base;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test.before(async () => {
  app = createApp({ dbFile: ':memory:', graceMs: 200, maxStudents: 25, hostSignupCode: '' });
  await new Promise((r) => app.server.listen(0, r));
  base = `http://127.0.0.1:${app.server.address().port}`;
});
test.after(() => app.close());

// A tiny browser: keeps a cookie and reads the event stream.
function client() {
  let cookie = '';
  const c = {
    async call(path, body, headers = {}) {
      const res = await fetch(base + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const set = res.headers.get('set-cookie');
      if (set) cookie = set.split(';')[0];
      const text = await res.text();
      return { status: res.status, text, data: res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : null };
    },
    async join(classId, name = '') {
      const abort = new AbortController();
      const res = await fetch(`${base}/api/classes/${classId}/events?name=${encodeURIComponent(name)}`, { headers: { cookie }, signal: abort.signal });
      const events = [];
      (async () => {
        let buffer = '';
        const decoder = new TextDecoder();
        try {
          for await (const chunk of res.body) {
            buffer += decoder.decode(chunk, { stream: true });
            let end;
            while ((end = buffer.indexOf('\n\n')) >= 0) {
              const block = buffer.slice(0, end);
              buffer = buffer.slice(end + 2);
              const event = block.match(/^event: (.*)$/m)?.[1];
              if (event) events.push({ event, data: JSON.parse(block.match(/^data: (.*)$/m)[1]) });
            }
          }
        } catch { /* aborted */ }
      })();
      await sleep(60);
      const last = (type) => events.filter((e) => e.event === type).at(-1)?.data;
      return {
        events, last, drop: () => abort.abort(),
        conn: last('welcome')?.conn,
        all: (type) => events.filter((e) => e.event === type).map((e) => e.data),
      };
    },
  };
  return c;
}

const host = client();
const alice = client();
const bob = client();
let id;
let h;
let a;
let b;
const control = (who, body) => who.call(`/api/classes/${id}/control`, body);

test('registration, login and password rules', async () => {
  const account = { name: 'Ms Rao', email: 'rao@example.com', password: 'correct-horse', role: 'host' };
  assert.equal((await host.call('/api/register', { ...account, password: 'short' })).status, 400);
  assert.equal((await host.call('/api/register', account)).status, 200);
  assert.equal((await client().call('/api/register', account)).status, 409);
  assert.equal((await client().call('/api/login', { email: account.email, password: 'wrong-password' })).status, 401);
  assert.equal((await client().call('/api/login', account)).data.user.role, 'host');
});

test('cross-site form posts are refused', async () => {
  assert.equal((await host.call('/api/classes', { title: 'x' }, { origin: 'http://evil.example' })).status, 403);
  assert.equal((await host.call('/api/classes', { title: 'x' }, { 'content-type': 'text/plain' })).status, 415);
});

test('only teachers create classes; students join with just a name', async () => {
  id = (await host.call('/api/classes', { title: 'Algebra' })).data.class.id;
  assert.match(id, /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/);
  assert.equal((await alice.call('/api/guest', { name: 'Alice', classId: id })).status, 200);
  await bob.call('/api/guest', { name: 'Bob', classId: id });
  assert.equal((await alice.call('/api/classes', { title: 'nope' })).status, 403);
  assert.equal((await alice.call('/api/classes')).data.classes[0].status, 'scheduled');
});

test('students cannot enter before the class starts or start it themselves', async () => {
  const early = await alice.join(id);
  assert.match(early.last('refused').reason, /not started/);
  assert.equal((await alice.call(`/api/classes/${id}/start`, {})).status, 403);
  assert.equal((await host.call(`/api/classes/${id}/start`, {})).status, 200);
});

test('live roster and count; everyone starts muted', async () => {
  h = await host.join(id);
  a = await alice.join(id, 'Alice');
  b = await bob.join(id, 'Bob');
  assert.equal(h.last('state').count, 2);
  assert.deepEqual(h.last('state').students.map((s) => [s.name, s.mic]), [['Alice', false], ['Bob', false]]);
  assert.equal(a.last('state').count, 2);
  assert.equal(a.last('state').students, undefined, 'students do not receive the roster');
});

test('only the teacher controls microphones', async () => {
  const aliceId = h.last('state').students[0].userId;
  assert.equal((await control(alice, { action: 'mic', studentId: aliceId, value: true })).status, 403);
  assert.equal((await control(alice, { action: 'micAll', value: true })).status, 403);
  await control(host, { action: 'mic', studentId: aliceId, value: true });
  await sleep(40);
  assert.equal(a.last('state').you.mic, true);
  assert.equal(b.last('state').you.mic, false);
  await control(host, { action: 'micAll', value: false });
  await sleep(40);
  assert.equal(a.last('state').you.mic, false);
});

test('another teacher cannot control or read this class', async () => {
  const other = client();
  await other.call('/api/register', { name: 'Other', email: 'o@example.com', password: 'correct-horse', role: 'host' });
  assert.equal((await control(other, { action: 'micAll', value: true })).status, 403);
  assert.equal((await other.call(`/api/classes/${id}/report`)).status, 403);
  assert.match((await other.join(id)).last('refused').reason, /another teacher/);
});

test('camera permissions are enforced by the server', async () => {
  assert.equal((await alice.call(`/api/classes/${id}/camera`, { conn: a.conn, on: true })).status, 200);
  await control(host, { action: 'cameras', value: false });
  assert.equal((await alice.call(`/api/classes/${id}/camera`, { conn: a.conn, on: true })).status, 403);
  await control(host, { action: 'cameras', value: true });
  const aliceId = h.last('state').students[0].userId;
  await control(host, { action: 'cameraAllow', studentId: aliceId, value: false });
  assert.equal((await alice.call(`/api/classes/${id}/camera`, { conn: a.conn, on: true })).status, 403);
});

test('students cannot signal each other', async () => {
  assert.equal((await alice.call(`/api/classes/${id}/signal`, { conn: a.conn, to: b.conn, data: {} })).status, 403);
  assert.equal((await alice.call(`/api/classes/${id}/signal`, { conn: a.conn, to: h.conn, data: { type: 'x' } })).status, 200);
  assert.equal((await bob.call(`/api/classes/${id}/signal`, { conn: a.conn, to: h.conn, data: {} })).status, 409, 'cannot borrow a connection');
});

test('chat privacy: student to teacher, teacher to one or all', async () => {
  const bodies = (s) => s.all('chat').map((m) => m.body);
  const aliceId = h.last('state').students[0].userId;
  const bobId = h.last('state').students[1].userId;
  await alice.call(`/api/classes/${id}/chat`, { conn: a.conn, text: 'question from alice', to: bobId });
  await host.call(`/api/classes/${id}/chat`, { conn: h.conn, text: 'private to alice', to: aliceId });
  await host.call(`/api/classes/${id}/chat`, { conn: h.conn, text: 'announcement' });
  await sleep(60);
  assert.deepEqual(bodies(h), ['question from alice', 'private to alice', 'announcement']);
  assert.deepEqual(bodies(a), ['question from alice', 'private to alice', 'announcement']);
  assert.deepEqual(bodies(b), ['announcement']);
  assert.ok(h.all('chat')[0].createdAt > 0);
});

test('a short disconnect keeps the student in class; a long one marks them left', async () => {
  b.drop();
  await sleep(60);
  assert.equal(h.last('state').count, 2);
  assert.equal(h.last('state').students[1].connected, false);
  b = await bob.join(id, 'Bob');
  await sleep(300);
  assert.equal(h.last('state').count, 2);
  assert.ok(!b.last('welcome').messages.some((m) => m.body === 'private to alice'), 'history stays private');
  b.drop();
  await sleep(400);
  assert.equal(h.last('state').count, 1);
  assert.ok(h.all('activity').some((x) => x.text === 'Bob left'));
});

test('20 students can join at the same moment', async () => {
  const crowd = Array.from({ length: 20 }, () => client());
  await Promise.all(crowd.map((c, i) => c.call('/api/guest', { name: `S${i}`, classId: id })));
  const streams = await Promise.all(crowd.map((c) => c.join(id)));
  await sleep(200);
  assert.equal(h.last('state').count, 21);
  await Promise.all(crowd.map((c, i) => c.call(`/api/classes/${id}/leave`, { conn: streams[i].conn })));
  await sleep(100);
  assert.equal(h.last('state').count, 1);
});

test('a removed student cannot return', async () => {
  const aliceId = h.last('state').students[0].userId;
  await control(host, { action: 'remove', studentId: aliceId });
  await sleep(60);
  assert.ok(a.last('removed'));
  assert.equal(h.last('state').count, 0);
  assert.match((await alice.join(id)).last('refused').reason, /removed/);
});

test('ending the class saves history and attendance', async () => {
  assert.equal((await host.call(`/api/classes/${id}/end`, {})).status, 200);
  await sleep(60);
  assert.ok(h.last('ended'));
  const history = (await host.call('/api/history')).data.classes;
  assert.equal(history[0].attended, 22);
  const report = (await host.call(`/api/classes/${id}/report`)).data;
  assert.equal(report.attendance.find((p) => p.name === 'Bob').present, false);
  assert.equal(report.messages.length, 3);
  assert.match((await host.call(`/api/classes/${id}/attendance.csv`)).text, /"Bob"/);
  assert.equal((await bob.call('/api/history')).data.classes.length, 1);
  assert.match((await bob.join(id)).last('refused').reason, /ended/);
});

test('class can require accounts, and static paths cannot escape', async () => {
  const closed = (await host.call('/api/classes', { title: 'Closed', allowGuests: false })).data.class.id;
  assert.equal((await client().call('/api/guest', { name: 'x', classId: closed })).status, 403);
  const res = await client().call('/..%2f..%2fserver.js');
  assert.ok(!res.text.includes('createApp'));
});

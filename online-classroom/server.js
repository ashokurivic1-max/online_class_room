'use strict';
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { openDb } = require('./src/db');
const auth = require('./src/auth');
const { createRooms } = require('./src/rooms');

const PUBLIC = path.join(__dirname, 'public');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const fail = (status, message) => { throw new HttpError(status, message); };

function newClassId() {
  const a = 'abcdefghjkmnpqrstuvwxyz';
  const pick = (n) => Array.from({ length: n }, () => a[crypto.randomInt(a.length)]).join('');
  return `${pick(3)}-${pick(4)}-${pick(3)}`;
}

const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '').trim().slice(0, max);

function createApp(options = {}) {
  const config = {
    dbFile: process.env.DB_FILE || path.join(__dirname, 'data', 'classroom.db'),
    graceMs: Number(process.env.GRACE_MS || 15000),
    maxStudents: Number(process.env.MAX_STUDENTS || 30),
    hostSignupCode: process.env.HOST_SIGNUP_CODE || '',
    trustProxy: process.env.TRUST_PROXY === '1',
    iceServers: process.env.ICE_SERVERS
      ? JSON.parse(process.env.ICE_SERVERS)
      : [{ urls: 'stun:stun.l.google.com:19302' }],
    ...options,
  };
  const db = openDb(config.dbFile);
  // After a restart nobody is connected, so close any attendance left open.
  db.prepare('UPDATE attendance SET left_at = ? WHERE left_at IS NULL').run(Date.now());
  const rooms = createRooms(db, config);

  const hits = new Map();
  function rateLimit(key, max, windowMs) {
    const now = Date.now();
    const list = (hits.get(key) || []).filter((t) => now - t < windowMs);
    if (list.length >= max) fail(429, 'Too many attempts. Please wait a moment and try again.');
    list.push(now);
    hits.set(key, list);
  }
  const clientIp = (req) => (config.trustProxy && req.headers['x-forwarded-for']
    ? String(req.headers['x-forwarded-for']).split(',').pop().trim()
    : req.socket.remoteAddress);

  const getClass = (id) => db.prepare(`SELECT c.*, u.name AS host_name FROM classes c
    JOIN users u ON u.id = c.host_id WHERE c.id = ?`).get(id) || fail(404, 'No class found with that ID.');

  const view = (c) => ({
    id: c.id, title: c.title, description: c.description, hostName: c.host_name,
    status: c.status, scheduledAt: c.scheduled_at, startedAt: c.started_at, endedAt: c.ended_at,
    createdAt: c.created_at, allowGuests: !!c.allow_guests, count: rooms.count(c.id),
  });

  const publicUser = (u) => u && { id: u.id, name: u.name, email: u.email, role: u.role, isGuest: !!u.is_guest };

  function enroll(classId, userId) {
    db.prepare('INSERT OR IGNORE INTO members (class_id, user_id) VALUES (?,?)').run(classId, userId);
  }
  const membership = (classId, userId) =>
    db.prepare('SELECT * FROM members WHERE class_id = ? AND user_id = ?').get(classId, userId);

  const requireUser = (ctx) => ctx.user || fail(401, 'Please sign in first.');
  const requireRole = (ctx, role) => {
    requireUser(ctx);
    if (ctx.user.role !== role) fail(403, role === 'host' ? 'Only the teacher can do that.' : 'Only students can do that.');
    return ctx.user;
  };
  const requireOwner = (ctx) => {
    const user = requireRole(ctx, 'host');
    const cls = getClass(ctx.params.id);
    if (cls.host_id !== user.id) fail(403, 'This class belongs to another teacher.');
    return cls;
  };
  const requireParticipant = (ctx) => {
    const user = requireUser(ctx);
    return rooms.participant(ctx.params.id, user.id, ctx.body.conn) || fail(409, 'You are not connected to this class.');
  };

  function report(classId) {
    const rows = db.prepare(`SELECT user_id AS userId, name, joined_at AS joinedAt, left_at AS leftAt
      FROM attendance WHERE class_id = ? ORDER BY joined_at`).all(classId);
    const people = new Map();
    for (const row of rows) {
      const p = people.get(row.userId) || { userId: row.userId, name: row.name, firstJoined: row.joinedAt, lastLeft: null, totalMs: 0, sessions: 0, present: false };
      p.name = row.name;
      p.sessions += 1;
      p.totalMs += (row.leftAt ?? Date.now()) - row.joinedAt;
      if (row.leftAt === null) p.present = true;
      else p.lastLeft = Math.max(p.lastLeft ?? 0, row.leftAt);
      people.set(row.userId, p);
    }
    return [...people.values()];
  }

  const routes = [];
  const route = (method, pattern, handler) => {
    const keys = [];
    const re = new RegExp(`^${pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; })}$`);
    routes.push({ method, re, keys, handler });
  };

  // ---------- accounts ----------
  route('GET', '/api/config', () => ({ iceServers: config.iceServers, hostCodeRequired: !!config.hostSignupCode }));
  route('GET', '/api/me', (ctx) => ({ user: publicUser(ctx.user) }));

  route('POST', '/api/register', async (ctx) => {
    rateLimit(`reg:${clientIp(ctx.req)}`, 60, 600000);
    const name = clean(ctx.body.name, 60);
    const email = clean(ctx.body.email, 120).toLowerCase();
    const password = String(ctx.body.password ?? '');
    const role = ctx.body.role === 'host' ? 'host' : 'student';
    if (!name) fail(400, 'Please enter your name.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'Please enter a valid email address.');
    if (password.length < 8 || password.length > 200) fail(400, 'Password must be at least 8 characters.');
    if (role === 'host' && config.hostSignupCode && ctx.body.hostCode !== config.hostSignupCode) fail(403, 'The teacher sign-up code is not correct.');
    const hash = await auth.hashPassword(password);
    let id;
    try {
      id = db.prepare('INSERT INTO users (email, name, password_hash, role, created_at) VALUES (?,?,?,?,?)')
        .run(email, name, hash, role, Date.now()).lastInsertRowid;
    } catch (e) {
      if (/UNIQUE/.test(e.message)) fail(409, 'An account with this email already exists.');
      throw e;
    }
    auth.createSession(db, ctx.req, ctx.res, id);
    return { user: { id: Number(id), name, email, role, isGuest: false } };
  });

  route('POST', '/api/login', async (ctx) => {
    const email = clean(ctx.body.email, 120).toLowerCase();
    rateLimit(`login:${clientIp(ctx.req)}:${email}`, 10, 600000);
    const row = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    const ok = row && await auth.verifyPassword(String(ctx.body.password ?? ''), row.password_hash);
    if (!ok) fail(401, 'Email or password is incorrect.');
    auth.createSession(db, ctx.req, ctx.res, row.id);
    return { user: publicUser(row) };
  });

  route('POST', '/api/logout', (ctx) => { auth.destroySession(db, ctx.req, ctx.res); return { ok: true }; });

  // Quick join: a student with a class link only needs to type a name.
  route('POST', '/api/guest', (ctx) => {
    rateLimit(`guest:${clientIp(ctx.req)}`, 100, 600000);
    const name = clean(ctx.body.name, 60);
    if (!name) fail(400, 'Please enter your name.');
    const cls = getClass(clean(ctx.body.classId, 20).toLowerCase());
    if (!cls.allow_guests) fail(403, 'This class requires a student account. Please sign in or register.');
    if (cls.status === 'ended') fail(410, 'This class has ended.');
    const id = db.prepare("INSERT INTO users (name, role, is_guest, created_at) VALUES (?, 'student', 1, ?)")
      .run(name, Date.now()).lastInsertRowid;
    enroll(cls.id, id);
    auth.createSession(db, ctx.req, ctx.res, id);
    return { user: { id: Number(id), name, email: null, role: 'student', isGuest: true } };
  });

  // ---------- classes ----------
  route('GET', '/api/classes', (ctx) => {
    const user = requireUser(ctx);
    const sql = user.role === 'host'
      ? `SELECT c.*, u.name AS host_name FROM classes c JOIN users u ON u.id = c.host_id
         WHERE c.host_id = ? AND c.status != 'ended'`
      : `SELECT c.*, u.name AS host_name FROM classes c JOIN users u ON u.id = c.host_id
         JOIN members m ON m.class_id = c.id WHERE m.user_id = ? AND m.removed = 0 AND c.status != 'ended'`;
    const rows = db.prepare(`${sql} ORDER BY (c.status = 'live') DESC, COALESCE(c.scheduled_at, c.created_at)`).all(user.id);
    return { classes: rows.map(view) };
  });

  route('POST', '/api/classes', (ctx) => {
    const user = requireRole(ctx, 'host');
    const title = clean(ctx.body.title, 100);
    if (!title) fail(400, 'Please give the class a title.');
    const scheduledAt = ctx.body.scheduledAt ? Number(ctx.body.scheduledAt) : null;
    if (scheduledAt !== null && !Number.isFinite(scheduledAt)) fail(400, 'The date is not valid.');
    const id = newClassId();
    db.prepare(`INSERT INTO classes (id, host_id, title, description, scheduled_at, allow_guests, created_at)
      VALUES (?,?,?,?,?,?,?)`).run(id, user.id, title, clean(ctx.body.description, 500), scheduledAt,
      ctx.body.allowGuests === false ? 0 : 1, Date.now());
    return { class: view(getClass(id)) };
  });

  // Anyone holding the link can see the basic details needed to join.
  route('GET', '/api/classes/:id', (ctx) => {
    rateLimit(`lookup:${clientIp(ctx.req)}`, 600, 60000);
    const cls = getClass(ctx.params.id);
    return { class: { ...view(cls), count: undefined, isOwner: ctx.user?.id === cls.host_id } };
  });

  route('POST', '/api/classes/:id/save', (ctx) => {
    const user = requireRole(ctx, 'student');
    const cls = getClass(ctx.params.id);
    enroll(cls.id, user.id);
    return { ok: true };
  });

  route('POST', '/api/classes/:id/start', (ctx) => {
    const cls = requireOwner(ctx);
    if (cls.status === 'ended') fail(409, 'This class has already ended.');
    if (cls.status === 'scheduled') {
      db.prepare("UPDATE classes SET status = 'live', started_at = ? WHERE id = ?").run(Date.now(), cls.id);
    }
    return { class: view(getClass(cls.id)) };
  });

  route('POST', '/api/classes/:id/end', (ctx) => {
    const cls = requireOwner(ctx);
    if (cls.status !== 'live') fail(409, 'This class is not live.');
    rooms.end(cls.id);
    return { ok: true };
  });

  route('POST', '/api/classes/:id/delete', (ctx) => {
    const cls = requireOwner(ctx);
    if (cls.status !== 'scheduled') fail(409, 'Only classes that have not started can be deleted.');
    db.prepare('DELETE FROM classes WHERE id = ?').run(cls.id);
    return { ok: true };
  });

  // ---------- history ----------
  route('GET', '/api/history', (ctx) => {
    const user = requireUser(ctx);
    if (user.role === 'host') {
      const rows = db.prepare(`SELECT c.*, u.name AS host_name,
        (SELECT COUNT(DISTINCT user_id) FROM attendance a WHERE a.class_id = c.id) AS attended
        FROM classes c JOIN users u ON u.id = c.host_id
        WHERE c.host_id = ? AND c.status = 'ended' ORDER BY c.ended_at DESC`).all(user.id);
      return { classes: rows.map((r) => ({ ...view(r), attended: r.attended })) };
    }
    const rows = db.prepare(`SELECT c.*, u.name AS host_name,
      SUM(COALESCE(a.left_at, ?) - a.joined_at) AS my_ms
      FROM attendance a JOIN classes c ON c.id = a.class_id JOIN users u ON u.id = c.host_id
      WHERE a.user_id = ? AND c.status = 'ended' GROUP BY c.id ORDER BY c.ended_at DESC`).all(Date.now(), user.id);
    return { classes: rows.map((r) => ({ ...view(r), myMs: r.my_ms })) };
  });

  route('GET', '/api/classes/:id/report', (ctx) => {
    const cls = requireOwner(ctx);
    const messages = db.prepare(`SELECT sender_name AS senderName, recipient_name AS recipientName,
      recipient_id AS recipientId, body, created_at AS createdAt FROM messages WHERE class_id = ? ORDER BY id`).all(cls.id);
    return { class: view(cls), attendance: report(cls.id), messages };
  });

  route('GET', '/api/classes/:id/attendance.csv', (ctx) => {
    const cls = requireOwner(ctx);
    // Quote every cell and neutralise spreadsheet formulas typed into a name field.
    const cell = (v) => `"${String(v).replace(/^[=+\-@\t\r]/, "'$&").replace(/"/g, '""')}"`;
    const iso = (t) => (t ? new Date(t).toISOString() : '');
    const lines = [['Name', 'First joined (UTC)', 'Last left (UTC)', 'Minutes', 'Times joined']]
      .concat(report(cls.id).map((p) => [p.name, iso(p.firstJoined), iso(p.lastLeft), (p.totalMs / 60000).toFixed(1), p.sessions]));
    ctx.res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="attendance-${cls.id}.csv"`,
    });
    ctx.res.end(`﻿${lines.map((l) => l.map(cell).join(',')).join('\r\n')}\r\n`);
  });

  // ---------- live classroom ----------
  route('GET', '/api/classes/:id/events', (ctx) => {
    const user = requireUser(ctx);
    const cls = getClass(ctx.params.id);
    const { res, req } = ctx;
    // EventSource cannot read an HTTP error body, so refusals are sent as events.
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    res.write('retry: 2000\n\n');
    const refuse = (reason) => { res.end(`event: refused\ndata: ${JSON.stringify({ reason })}\n\n`); };
    let name = user.name;
    if (user.role === 'host') {
      if (cls.host_id !== user.id) return refuse('This class belongs to another teacher.');
    } else {
      const m = membership(cls.id, user.id);
      if (m?.removed) return refuse('The teacher removed you from this class.');
      if (user.is_guest && !cls.allow_guests) return refuse('This class requires a student account.');
    }
    if (cls.status === 'ended') return refuse('This class has ended.');
    if (cls.status !== 'live') return refuse('This class has not started yet.');
    if (user.role === 'student') {
      const r = rooms.get(cls.id);
      if (!r?.students.has(user.id) && rooms.count(cls.id) >= config.maxStudents) return refuse('This class is full.');
      name = clean(ctx.query.get('name'), 60) || user.name;
      enroll(cls.id, user.id);
    }
    const conn = rooms.connect(cls.id, user, name, res);
    req.on('close', () => rooms.disconnect(cls.id, user.id, conn));
  });

  // WebRTC signaling. Only teacher <-> student is relayed; students cannot reach each other.
  route('POST', '/api/classes/:id/signal', (ctx) => {
    const from = requireParticipant(ctx);
    const to = rooms.byConn(ctx.params.id, ctx.body.to);
    if (!to || !to.res) return { ok: false };
    if ((from.role === 'host') === (to.role === 'host')) fail(403, 'Signaling is only allowed between teacher and student.');
    rooms.send(to, 'signal', { from: from.conn, data: ctx.body.data });
    return { ok: true };
  });

  route('POST', '/api/classes/:id/chat', (ctx) => {
    const from = requireParticipant(ctx);
    rateLimit(`chat:${from.userId}`, 20, 10000);
    const body = clean(ctx.body.text, 1000);
    if (!body) fail(400, 'Message is empty.');
    const classId = ctx.params.id;
    const r = rooms.get(classId);
    let recipient = null;
    if (from.role === 'student') {
      const cls = getClass(classId);
      recipient = { id: cls.host_id, name: cls.host_name };
    } else if (ctx.body.to) {
      const row = db.prepare('SELECT name FROM attendance WHERE class_id = ? AND user_id = ? ORDER BY id DESC')
        .get(classId, Number(ctx.body.to)) || fail(404, 'That student has not attended this class.');
      recipient = { id: Number(ctx.body.to), name: row.name };
    }
    const message = {
      senderId: from.userId, senderName: from.name,
      recipientId: recipient?.id ?? null, recipientName: recipient?.name ?? null,
      body, createdAt: Date.now(),
    };
    message.id = Number(db.prepare(`INSERT INTO messages (class_id, sender_id, sender_name, recipient_id, recipient_name, body, created_at)
      VALUES (?,?,?,?,?,?,?)`).run(classId, message.senderId, message.senderName, message.recipientId,
      message.recipientName, body, message.createdAt).lastInsertRowid);
    // Teacher's messages go to everyone or to one student; a student's go only to the teacher.
    rooms.send(r.host, 'chat', message);
    if (from.role === 'student') rooms.send(from, 'chat', message);
    else if (recipient) rooms.send(r.students.get(recipient.id), 'chat', message);
    else for (const s of r.students.values()) rooms.send(s, 'chat', message);
    return { ok: true };
  });

  route('POST', '/api/classes/:id/camera', (ctx) => {
    const p = requireParticipant(ctx);
    if (p.role !== 'student') fail(403, 'Only students report camera state.');
    const on = ctx.body.on === true;
    if (on && (p.cameraBlocked || !getClass(ctx.params.id).cameras_allowed)) fail(403, 'The teacher has turned student cameras off.');
    p.camera = on;
    rooms.broadcastState(ctx.params.id);
    return { ok: true };
  });

  // Every classroom permission change goes through here, and only the owning teacher may call it.
  route('POST', '/api/classes/:id/control', (ctx) => {
    const cls = requireOwner(ctx);
    if (cls.status !== 'live') fail(409, 'This class is not live.');
    const { action, studentId } = ctx.body;
    const value = ctx.body.value === true;
    const r = rooms.get(cls.id);
    const student = () => r?.students.get(Number(studentId)) || fail(404, 'That student is no longer in the class.');
    if (action === 'mic') {
      student().mic = value;
    } else if (action === 'micAll') {
      for (const s of r?.students.values() ?? []) s.mic = value;
    } else if (action === 'cameras') {
      db.prepare('UPDATE classes SET cameras_allowed = ? WHERE id = ?').run(value ? 1 : 0, cls.id);
      if (!value) for (const s of r?.students.values() ?? []) s.camera = false;
    } else if (action === 'cameraAllow') {
      const s = student();
      s.cameraBlocked = !value;
      if (!value) s.camera = false;
      db.prepare('UPDATE members SET camera_blocked = ? WHERE class_id = ? AND user_id = ?')
        .run(value ? 0 : 1, cls.id, s.userId);
    } else if (action === 'remove') {
      rooms.remove(cls.id, student().userId);
    } else {
      fail(400, 'Unknown action.');
    }
    rooms.broadcastState(cls.id);
    return { ok: true };
  });

  route('POST', '/api/classes/:id/leave', (ctx) => {
    const p = requireParticipant(ctx);
    if (p.role === 'student') {
      const res = p.res;
      p.res = null;
      res.end();
      rooms.drop(ctx.params.id, p.userId, Date.now(), 'left');
    }
    return { ok: true };
  });

  // ---------- HTTP plumbing ----------
  function readBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > 100000) { reject(new HttpError(413, 'Request is too large.')); req.destroy(); return; }
        chunks.push(c);
      });
      req.on('end', () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString() || '{}');
          resolve(parsed && typeof parsed === 'object' ? parsed : {});
        } catch { reject(new HttpError(400, 'Invalid request.')); }
      });
      req.on('error', reject);
    });
  }

  function serveStatic(res, pathname) {
    let file = path.join(PUBLIC, path.normalize(pathname));
    if (!file.startsWith(PUBLIC + path.sep) || !path.extname(file)) file = path.join(PUBLIC, 'index.html');
    fs.readFile(file, (err, data) => {
      if (err) { res.writeHead(404); res.end('Not found'); return; }
      res.writeHead(200, { 'Content-Type': `${TYPES[path.extname(file)] || 'application/octet-stream'}; charset=utf-8`, 'Cache-Control': 'no-cache' });
      res.end(data);
    });
  }

  async function handle(req, res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    try {
      const url = new URL(req.url, 'http://localhost');
      if (!url.pathname.startsWith('/api/')) return serveStatic(res, url.pathname);
      for (const r of routes) {
        const m = r.method === req.method && url.pathname.match(r.re);
        if (!m) continue;
        const ctx = { req, res, query: url.searchParams, params: {}, body: {} };
        r.keys.forEach((k, i) => { ctx.params[k] = m[i + 1]; });
        if (req.method === 'POST') {
          // JSON-only plus an Origin check blocks cross-site form posts (CSRF).
          if (!String(req.headers['content-type']).startsWith('application/json')) fail(415, 'JSON required.');
          const { origin } = req.headers;
          if (origin && URL.parse(origin)?.host !== req.headers.host) fail(403, 'Cross-site request blocked.');
          ctx.body = await readBody(req);
        }
        ctx.user = auth.currentUser(db, req);
        const result = await r.handler(ctx);
        if (!res.headersSent) {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify(result));
        }
        return;
      }
      fail(404, 'Not found.');
    } catch (e) {
      const status = e.status || 500;
      if (status === 500) console.error(e);
      if (res.headersSent) return res.end();
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: status === 500 ? 'Something went wrong on the server.' : e.message }));
    }
  }

  const tls = process.env.TLS_CERT && process.env.TLS_KEY;
  const server = tls
    ? https.createServer({ cert: fs.readFileSync(process.env.TLS_CERT), key: fs.readFileSync(process.env.TLS_KEY) }, handle)
    : http.createServer(handle);
  const heartbeat = setInterval(() => rooms.heartbeat(), 15000);
  heartbeat.unref();

  return {
    server,
    tls: !!tls,
    close: () => new Promise((resolve) => {
      clearInterval(heartbeat);
      rooms.closeAll();
      server.closeAllConnections();
      server.close(() => { db.close(); resolve(); });
    }),
  };
}

module.exports = { createApp };

if (require.main === module) {
  const app = createApp();
  const port = Number(process.env.PORT || 3000);
  app.server.listen(port, () => console.log(`Online Classroom running at ${app.tls ? 'https' : 'http'}://localhost:${port}`));
}

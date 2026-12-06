'use strict';
// Live classroom state: who is connected, microphone permissions, cameras, attendance.
// The database keeps history; this module keeps what is true right now.
const crypto = require('node:crypto');

function createRooms(db, { graceMs }) {
  const rooms = new Map(); // classId -> { host, students: Map<userId, participant> }

  function room(classId) {
    if (!rooms.has(classId)) rooms.set(classId, { host: null, students: new Map() });
    return rooms.get(classId);
  }

  const getClass = (id) => db.prepare('SELECT * FROM classes WHERE id = ?').get(id);

  function send(p, event, data) {
    if (p && p.res) p.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  const publicStudent = (p) => ({
    userId: p.userId, name: p.name, conn: p.conn, connected: !!p.res,
    mic: p.mic, camera: p.camera, cameraBlocked: p.cameraBlocked, joinedAt: p.joinedAt,
  });

  // The host sees the full roster. Students see only counts and their own permissions.
  function broadcastState(classId) {
    const r = rooms.get(classId);
    const cls = getClass(classId);
    if (!r || !cls) return;
    const students = [...r.students.values()];
    const common = {
      count: students.length,
      camerasAllowed: !!cls.cameras_allowed,
      hostConn: r.host && r.host.res ? r.host.conn : null,
      startedAt: cls.started_at,
    };
    send(r.host, 'state', { ...common, students: students.map(publicStudent) });
    for (const s of students) {
      send(s, 'state', { ...common, you: { mic: s.mic, camera: s.camera, cameraBlocked: s.cameraBlocked } });
    }
  }

  function messagesFor(classId, user) {
    const base = `SELECT id, sender_id AS senderId, sender_name AS senderName, recipient_id AS recipientId,
      recipient_name AS recipientName, body, created_at AS createdAt FROM messages WHERE class_id = ?`;
    if (user.role === 'host') return db.prepare(`${base} ORDER BY id`).all(classId);
    return db.prepare(`${base} AND (recipient_id IS NULL OR recipient_id = ? OR sender_id = ?) ORDER BY id`)
      .all(classId, user.id, user.id);
  }

  function closeAttendance(classId, userId, at) {
    db.prepare('UPDATE attendance SET left_at = ? WHERE class_id = ? AND user_id = ? AND left_at IS NULL')
      .run(at, classId, userId);
  }

  function notifyHost(classId, text) {
    send(rooms.get(classId)?.host, 'activity', { text, at: Date.now() });
  }

  function endStream(p, event, data) {
    if (!p || !p.res) return;
    send(p, event, data);
    const res = p.res;
    p.res = null;
    res.end();
  }

  // Attach a Server-Sent Events stream. Replaces any earlier tab belonging to the same user.
  function connect(classId, user, name, res) {
    const r = room(classId);
    const conn = crypto.randomBytes(9).toString('base64url');
    let p;
    if (user.role === 'host') {
      endStream(r.host, 'replaced', {});
      p = r.host = { userId: user.id, name: user.name, conn, res, role: 'host' };
    } else {
      const old = r.students.get(user.id);
      if (old) {
        clearTimeout(old.timer);
        endStream(old, 'replaced', {});
      }
      const member = db.prepare('SELECT camera_blocked FROM members WHERE class_id = ? AND user_id = ?')
        .get(classId, user.id);
      p = {
        userId: user.id, name, conn, res, role: 'student',
        mic: false, // every new connection starts muted
        camera: false,
        cameraBlocked: !!member?.camera_blocked,
        joinedAt: old ? old.joinedAt : Date.now(),
      };
      r.students.set(user.id, p);
      if (!old) {
        db.prepare('INSERT INTO attendance (class_id, user_id, name, joined_at) VALUES (?,?,?,?)')
          .run(classId, user.id, name, p.joinedAt);
        notifyHost(classId, `${name} joined`);
      }
    }
    send(p, 'welcome', { conn, messages: messagesFor(classId, user) });
    broadcastState(classId);
    return conn;
  }

  // The stream dropped. Students get a grace period to reconnect before they count as gone.
  function disconnect(classId, userId, conn) {
    const r = rooms.get(classId);
    if (!r) return;
    if (r.host?.conn === conn) {
      r.host.res = null;
      broadcastState(classId);
      return;
    }
    const p = r.students.get(userId);
    if (!p || p.conn !== conn || !p.res) return;
    p.res = null;
    p.camera = false;
    const droppedAt = Date.now();
    p.timer = setTimeout(() => drop(classId, userId, droppedAt, 'left'), graceMs);
    p.timer.unref?.();
    broadcastState(classId);
  }

  function drop(classId, userId, at, verb) {
    const r = rooms.get(classId);
    const p = r?.students.get(userId);
    if (!p) return;
    clearTimeout(p.timer);
    r.students.delete(userId);
    closeAttendance(classId, userId, at);
    notifyHost(classId, `${p.name} ${verb}`);
    broadcastState(classId);
  }

  // Returns the caller's live participant record, or null if `conn` is not theirs.
  function participant(classId, userId, conn) {
    const r = rooms.get(classId);
    if (!r) return null;
    if (r.host && r.host.userId === userId && r.host.conn === conn && r.host.res) return r.host;
    const s = r.students.get(userId);
    return s && s.conn === conn && s.res ? s : null;
  }

  function byConn(classId, conn) {
    const r = rooms.get(classId);
    if (!r) return null;
    if (r.host?.conn === conn) return r.host;
    return [...r.students.values()].find((s) => s.conn === conn) || null;
  }

  function end(classId) {
    const now = Date.now();
    db.prepare("UPDATE classes SET status = 'ended', ended_at = ? WHERE id = ?").run(now, classId);
    db.prepare('UPDATE attendance SET left_at = ? WHERE class_id = ? AND left_at IS NULL').run(now, classId);
    const r = rooms.get(classId);
    if (!r) return;
    for (const s of r.students.values()) {
      clearTimeout(s.timer);
      endStream(s, 'ended', {});
    }
    endStream(r.host, 'ended', {});
    rooms.delete(classId);
  }

  function remove(classId, userId) {
    const p = rooms.get(classId)?.students.get(userId);
    db.prepare(`INSERT INTO members (class_id, user_id, removed) VALUES (?,?,1)
      ON CONFLICT(class_id, user_id) DO UPDATE SET removed = 1`).run(classId, userId);
    if (!p) return;
    endStream(p, 'removed', {});
    drop(classId, userId, Date.now(), 'was removed');
  }

  return {
    connect, disconnect, drop, participant, byConn, broadcastState, send, end, remove,
    get: (classId) => rooms.get(classId),
    count: (classId) => rooms.get(classId)?.students.size || 0,
    heartbeat() {
      for (const r of rooms.values()) {
        for (const p of [r.host, ...r.students.values()]) if (p?.res) p.res.write(': ping\n\n');
      }
    },
    closeAll() {
      for (const r of rooms.values()) {
        for (const p of [r.host, ...r.students.values()]) {
          if (!p) continue;
          clearTimeout(p.timer);
          const res = p.res;
          p.res = null;
          res?.end();
        }
      }
      rooms.clear();
    },
  };
}

module.exports = { createRooms };

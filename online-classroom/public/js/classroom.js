import { h, icon, api, toast, fmtTime, joinLink, copyText } from './ui.js';
import { hostRtc, studentRtc } from './rtc.js';

export function classroom(root, { id, cls, user, config, name, go }) {
  const isHost = user.role === 'host';
  const base = `/api/classes/${id}`;
  let conn = null;
  let state = null;
  let source = null;
  let closed = false;
  let rtc = null;
  let unread = 0;
  let tab = isHost ? 'students' : 'chat';
  const messages = new Map();
  const tiles = new Map(); // student userId -> video tile

  const post = (path, body = {}) => api(`${base}/${path}`, { conn, ...body }).catch((e) => toast(e.message, 'bad'));

  // Signals are sent one at a time so an offer can never be overtaken by its ICE candidates.
  let outbox = Promise.resolve();
  const signal = (to, data) => (outbox = outbox.then(() => api(`${base}/signal`, { conn, to, data }).catch(() => {})));

  // ---------- layout ----------
  const status = h('span', { class: 'pill' }, 'Connecting…');
  const countEl = h('strong', {}, '0');
  const timerEl = h('span', { class: 'muted' });
  const banner = h('div', { class: 'banner', hidden: true });
  const stage = h('div', { class: 'stage' });
  const controls = h('div', { class: 'controls' });
  const chatList = h('div', { class: 'messages', role: 'log' });
  const chatTo = h('select', { 'aria-label': 'Send to' });
  const chatInput = h('input', { type: 'text', maxLength: 1000, placeholder: isHost ? 'Type a message' : 'Message your teacher', 'aria-label': 'Message', autocomplete: 'off' });
  const chatPanel = h('section', { class: 'chat' },
    chatList,
    h('form', {
      class: 'composer',
      onsubmit: async (e) => {
        e.preventDefault();
        const text = chatInput.value.trim();
        if (!text) return;
        chatInput.value = '';
        try { await api(`${base}/chat`, { conn, text, to: isHost && chatTo.value ? Number(chatTo.value) : null }); }
        catch (err) { chatInput.value = text; toast(err.message, 'bad'); }
      },
    }, isHost ? chatTo : h('p', { class: 'muted' }, 'Only your teacher sees your messages.'),
    h('div', { class: 'row nowrap' }, chatInput, h('button', { class: 'btn primary', type: 'submit' }, 'Send'))));

  const roster = h('section', { class: 'roster' });
  const rosterList = h('ul');
  const activity = h('ul', { class: 'activity' });
  const cameraSwitch = h('input', { type: 'checkbox', checked: true, onchange: (e) => post('control', { action: 'cameras', value: e.target.checked }) });
  if (isHost) {
    roster.append(
      h('div', { class: 'row' },
        h('button', { class: 'btn', onclick: () => post('control', { action: 'micAll', value: false }) }, icon('micOff'), 'Mute all'),
        h('button', { class: 'btn', onclick: () => confirm('Turn on the microphone of every student?') && post('control', { action: 'micAll', value: true }) }, icon('mic'), 'Unmute all')),
      h('label', { class: 'choice' }, cameraSwitch, 'Students may use their cameras'),
      rosterList, h('h4', {}, 'Joins and leaves'), activity);
  }

  const badge = h('span', { class: 'badge', hidden: true });
  const tabButtons = {};
  const tabButton = (key, label, extra) => (tabButtons[key] = h('button', { type: 'button', onclick: () => showTab(key) }, label, extra));
  const side = h('aside', { class: 'side' },
    h('div', { class: 'tabs' }, isHost && tabButton('students', 'Students'), tabButton('chat', 'Chat', badge)),
    isHost && roster, chatPanel);

  function showTab(key) {
    tab = key;
    for (const [k, b] of Object.entries(tabButtons)) b.classList.toggle('active', k === key);
    roster.hidden = key !== 'students';
    chatPanel.hidden = key !== 'chat';
    if (key === 'chat') { unread = 0; badge.hidden = true; chatList.scrollTop = chatList.scrollHeight; }
  }

  root.replaceChildren(h('div', { class: 'room' },
    h('header', { class: 'room-head' },
      h('div', {}, h('h1', {}, cls.title), h('span', { class: 'muted' }, `${cls.hostName} · `, timerEl)),
      h('div', { class: 'row' }, status,
        h('span', { class: 'count', title: 'Students in class' }, icon('users'), countEl, ' students'),
        isHost && h('button', { class: 'btn', onclick: () => copyText(joinLink(id)) }, icon('link'), 'Copy join link'))),
    banner,
    h('div', { class: 'room-body' }, h('div', { class: 'main-col' }, stage, controls), side)));
  showTab(tab);

  function setStatus(text, kind) {
    status.textContent = text;
    status.className = `pill ${kind || ''}`;
  }

  function showBanner(text, action, label) {
    banner.replaceChildren(h('span', {}, text), action ? h('button', { class: 'btn', onclick: () => { banner.hidden = true; action(); } }, label) : '');
    banner.hidden = false;
  }

  const video = (muted) => h('video', { autoplay: true, playsInline: true, muted });
  const tile = (label, media, cls2 = '') => {
    const caption = h('span', { class: 'caption' }, label);
    const off = h('span', { class: 'off' }, 'Camera off');
    const el = h('figure', { class: `tile ${cls2}` }, media, off, caption);
    return { el, caption, media, setOn(on) { el.classList.toggle('is-off', !on); } };
  };

  const control = (label, iconName, onclick, cls2 = '') => {
    const el = h('button', { class: `ctl ${cls2}`, type: 'button', onclick });
    const set = (text, ic, off) => { el.replaceChildren(icon(ic), h('span', {}, text)); el.classList.toggle('off', !!off); };
    set(label, iconName);
    return { el, set };
  };

  function noMediaMessage(kind) {
    if (!navigator.mediaDevices?.getUserMedia) return `Your browser only allows the ${kind} over HTTPS (or on localhost).`;
    return `Could not use your ${kind}. Allow access in your browser settings and make sure no other app is using it.`;
  }
  const getTrack = async (constraints) => (await navigator.mediaDevices.getUserMedia(constraints)).getTracks()[0];

  // ---------- teacher ----------
  function setupHost() {
    const self = video(true);
    const selfTile = tile('You (teacher)', self, 'main mirror');
    const gallery = h('div', { class: 'gallery' });
    stage.append(selfTile.el, gallery);
    selfTile.setOn(false);
    rtc = hostRtc({
      iceServers: config.iceServers, signal,
      onChange: (why) => { if (why === 'blocked') showBanner('Your browser paused student audio.', () => rtc.resumeAudio(), 'Enable sound'); },
    });
    const local = new MediaStream();
    const on = { mic: true, camera: true };
    const micBtn = control('Mic on', 'mic', () => toggle('mic', 'audio'));
    const camBtn = control('Camera on', 'cam', () => toggle('camera', 'video'));

    function paint() {
      const hasMic = local.getAudioTracks().length > 0;
      const hasCam = local.getVideoTracks().length > 0;
      micBtn.set(hasMic && on.mic ? 'Mic on' : 'Mic off', hasMic && on.mic ? 'mic' : 'micOff', !(hasMic && on.mic));
      camBtn.set(hasCam && on.camera ? 'Camera on' : 'Camera off', hasCam && on.camera ? 'cam' : 'camOff', !(hasCam && on.camera));
      selfTile.setOn(hasCam && on.camera);
      rtc.setHostMedia({ mic: hasMic && on.mic, camera: hasCam && on.camera });
    }

    async function toggle(key, kind) {
      let [track] = local.getTracks().filter((t) => t.kind === kind);
      if (!track) { await acquire(kind); on[key] = true; return paint(); }
      on[key] = !on[key];
      track.enabled = on[key];
      paint();
    }

    async function acquire(kind) {
      try {
        const track = await getTrack(kind === 'audio'
          ? { audio: { echoCancellation: true, noiseSuppression: true } }
          : { video: { width: { ideal: 960 }, height: { ideal: 540 } } });
        if (closed) return track.stop();
        local.addTrack(track);
        self.srcObject = local;
        rtc.setLocal(local);
      } catch { toast(noMediaMessage(kind === 'audio' ? 'microphone' : 'camera'), 'bad'); }
    }

    const ready = (async () => { await acquire('audio'); await acquire('video'); paint(); })();

    controls.append(micBtn.el, camBtn.el,
      control('Mute all', 'micOff', () => post('control', { action: 'micAll', value: false })).el,
      control('Dashboard', 'leave', () => go('/dashboard')).el,
      control('End class', 'x', async () => {
        if (confirm('End the class for everyone?')) await api(`${base}/end`, {}).catch((e) => toast(e.message, 'bad'));
      }, 'danger').el);

    return {
      ready,
      onSignal: (from, data) => rtc.onSignal(from, data),
      onState() {
        rtc.sync(state.students);
        cameraSwitch.checked = state.camerasAllowed;
        renderRoster();
        renderGallery(gallery);
        renderRecipients();
      },
      close() { local.getTracks().forEach((t) => t.stop()); rtc.close(); },
    };
  }

  function renderRoster() {
    if (!state.students.length) {
      rosterList.replaceChildren(h('li', { class: 'empty' }, 'No students yet. Share the join link.'));
      return;
    }
    rosterList.replaceChildren(...[...state.students].sort((a, b) => a.name.localeCompare(b.name)).map((s) => {
      const camAllowed = state.camerasAllowed && !s.cameraBlocked;
      return h('li', { 'data-student': s.name },
        h('div', {}, h('strong', {}, s.name),
          h('small', { class: 'muted' }, !s.connected ? 'Reconnecting…' : `Joined ${fmtTime(s.joinedAt)}${s.camera ? ' · camera on' : ''}`)),
        h('div', { class: 'row nowrap' },
          h('button', {
            class: `btn small ${s.mic ? 'primary' : ''}`, title: s.mic ? 'Mute this student' : 'Allow this student to speak',
            onclick: () => post('control', { action: 'mic', studentId: s.userId, value: !s.mic }),
          }, icon(s.mic ? 'mic' : 'micOff'), s.mic ? 'Mute' : 'Unmute'),
          h('button', {
            class: 'btn small', disabled: !state.camerasAllowed, title: camAllowed ? 'Block this camera' : 'Allow this camera',
            onclick: () => post('control', { action: 'cameraAllow', studentId: s.userId, value: s.cameraBlocked }),
          }, icon(camAllowed ? 'cam' : 'camOff'), s.cameraBlocked ? 'Allow' : 'Block'),
          h('button', {
            class: 'btn small', title: 'Send a private message', 'aria-label': `Message ${s.name}`,
            onclick: () => { chatTo.value = String(s.userId); showTab('chat'); chatInput.focus(); },
          }, icon('chat')),
          h('button', {
            class: 'btn small danger', title: 'Remove from class', 'aria-label': `Remove ${s.name}`,
            onclick: () => confirm(`Remove ${s.name} from the class?`) && post('control', { action: 'remove', studentId: s.userId }),
          }, icon('x'))));
    }));
  }

  // Students with a camera on get a video tile. Tiles are reused so video does not flicker.
  function renderGallery(gallery) {
    const show = new Set();
    for (const s of state.students) {
      const peer = rtc.peers.get(s.conn);
      if (!peer || !s.camera || !state.camerasAllowed || s.cameraBlocked) continue;
      show.add(s.userId);
      let t = tiles.get(s.userId);
      if (!t) { t = tile(s.name, video(true)); tiles.set(s.userId, t); gallery.append(t.el); }
      if (t.media.srcObject !== peer.video) t.media.srcObject = peer.video;
    }
    for (const [uid, t] of tiles) if (!show.has(uid)) { t.el.remove(); tiles.delete(uid); }
  }

  function renderRecipients() {
    const keep = chatTo.value;
    const people = new Map(state.students.map((s) => [String(s.userId), s.name]));
    for (const m of messages.values()) if (m.senderId !== user.id) people.set(String(m.senderId), m.senderName);
    chatTo.replaceChildren(h('option', { value: '' }, 'Everyone (announcement)'),
      ...[...people].map(([value, n]) => h('option', { value }, `Private: ${n}`)));
    chatTo.value = people.has(keep) ? keep : '';
    // Never silently turn a private reply into an announcement.
    if (keep && chatTo.value !== keep) toast('That student left. Check who your message is going to.');
  }

  // ---------- student ----------
  function setupStudent() {
    const teacher = video(false);
    const teacherTile = tile(cls.hostName, teacher, 'main');
    const self = video(true);
    const selfTile = tile('You', self, 'self mirror');
    teacherTile.setOn(false);
    selfTile.setOn(false);
    stage.append(teacherTile.el, selfTile.el);
    const micState = h('div', { class: 'mic-state', role: 'status' });
    let camTrack = null;
    let micTrack = null;
    let micWanted = false;
    let busy = false;

    rtc = studentRtc({
      iceServers: config.iceServers, signal,
      onRemote(stream) {
        teacher.srcObject = stream;
        teacher.play().catch(() => showBanner('Tap to hear your teacher.', () => teacher.play(), 'Turn on sound'));
      },
      onStatus(s) { if (s === 'failed' || s === 'disconnected') setStatus('Reconnecting video…', 'warn'); if (s === 'connected') setStatus('Connected', 'ok'); },
    });

    function paintMic(text, on) {
      micState.replaceChildren(icon(on ? 'mic' : 'micOff'), h('span', {}, text));
      micState.classList.toggle('on', on);
    }
    paintMic('You are muted. Only your teacher can turn on your microphone.', false);

    // There is deliberately no microphone button: this follows the teacher's permission only.
    async function setMic(allowed) {
      if (allowed === micWanted) return;
      micWanted = allowed;
      if (!allowed) {
        micTrack?.stop();
        micTrack = null;
        rtc.setTrack('audio', null);
        paintMic('You are muted. Only your teacher can turn on your microphone.', false);
        return;
      }
      paintMic('Your teacher is turning on your microphone. Allow access if your browser asks.', false);
      try {
        const track = await getTrack({ audio: { echoCancellation: true, noiseSuppression: true } });
        if (!micWanted || closed || micTrack) return track.stop(); // muted again while we waited
        micTrack = track;
        rtc.setTrack('audio', track);
        paintMic('Your microphone is ON. Everyone in class can hear you.', true);
        toast('Your teacher turned your microphone on');
      } catch { if (micWanted) { paintMic(noMediaMessage('microphone'), false); toast(noMediaMessage('microphone'), 'bad'); } }
    }

    const camBtn = control('Camera off', 'camOff', async () => {
      if (busy) return;
      busy = true;
      if (camTrack) await stopCamera(true);
      else {
        try {
          const track = await getTrack({ video: { width: { ideal: 320 }, height: { ideal: 240 }, frameRate: { ideal: 15 } } });
          // Ask the server first; no video is sent unless it agrees.
          await api(`${base}/camera`, { conn, on: true }).catch((e) => { track.stop(); throw e; });
          if (closed) track.stop();
          else {
            camTrack = track;
            self.srcObject = new MediaStream([track]);
            rtc.setTrack('video', track);
            paintCam();
          }
        } catch (e) { toast(e.status ? e.message : noMediaMessage('camera'), 'bad'); }
      }
      busy = false;
    });

    function paintCam() {
      const blocked = state && (!state.camerasAllowed || state.you.cameraBlocked);
      camBtn.set(blocked ? 'Camera disabled by teacher' : camTrack ? 'Camera on' : 'Camera off', camTrack ? 'cam' : 'camOff', !camTrack);
      camBtn.el.disabled = !!blocked;
      selfTile.setOn(!!camTrack);
    }

    async function stopCamera(report) {
      if (!camTrack) return;
      camTrack.stop();
      camTrack = null;
      self.srcObject = null;
      rtc.setTrack('video', null);
      paintCam();
      if (report) await post('camera', { on: false });
    }

    controls.append(micState, camBtn.el,
      control('Leave class', 'leave', async () => {
        await api(`${base}/leave`, { conn }).catch(() => {});
        finish('You left the class', 'You can rejoin while the class is still live.', true);
      }, 'danger').el);

    return {
      ready: Promise.resolve(),
      onSignal(from, data) {
        if (data.type === 'hostMedia') teacherTile.setOn(data.camera);
        else rtc.onSignal(from, data);
      },
      onWelcome() { if (camTrack) post('camera', { on: true }); },
      onState() {
        rtc.hostIs(state.hostConn);
        if (!state.hostConn) { teacherTile.setOn(false); setStatus('Waiting for teacher…', 'warn'); }
        else setStatus('Connected', 'ok');
        setMic(state.you.mic);
        if (!state.camerasAllowed || state.you.cameraBlocked) stopCamera(false);
        paintCam();
      },
      close() { micWanted = false; micTrack?.stop(); camTrack?.stop(); rtc.close(); },
    };
  }

  // ---------- chat ----------
  function addMessage(m, live) {
    if (messages.has(m.id)) return;
    messages.set(m.id, m);
    const mine = m.senderId === user.id;
    const announcement = !m.recipientId;
    const who = announcement ? `${mine ? 'You' : m.senderName} → Everyone`
      : mine ? `You → ${isHost ? m.recipientName : 'Teacher'} (private)` : `${m.senderName} → You (private)`;
    const stick = chatList.scrollHeight - chatList.scrollTop - chatList.clientHeight < 60;
    chatList.append(h('div', { class: `msg ${mine ? 'mine' : ''} ${announcement ? 'announce' : ''}` },
      h('div', { class: 'meta' }, h('strong', {}, who), h('time', {}, fmtTime(m.createdAt))),
      h('p', {}, m.body),
      isHost && !mine && h('button', { class: 'reply', onclick: () => { chatTo.value = String(m.senderId); chatInput.focus(); } }, 'Reply')));
    if (stick || mine) chatList.scrollTop = chatList.scrollHeight;
    if (live && !mine) {
      if (tab !== 'chat') { unread += 1; badge.textContent = String(unread); badge.hidden = false; }
      if (!isHost && announcement) toast(`Announcement: ${m.body.slice(0, 120)}`);
    }
  }

  const role = isHost ? setupHost() : setupStudent();

  // ---------- connection ----------
  function finish(title, detail, canRejoin) {
    shutdown();
    root.replaceChildren(h('main', { class: 'page' }, h('section', { class: 'card narrow center' },
      h('h1', {}, title), h('p', {}, detail),
      h('div', { class: 'row center' },
        canRejoin && h('button', { class: 'btn primary', onclick: () => go(`/join/${id}`) }, 'Rejoin'),
        h('button', { class: 'btn', onclick: () => go(isHost ? '/history' : '/dashboard') }, isHost ? 'View class history' : 'Go to my classes')))));
  }

  function connect() {
    if (closed) return;
    source = new EventSource(`${base}/events?name=${encodeURIComponent(name)}`);
    const on = (event, fn) => source.addEventListener(event, (e) => { if (!closed) fn(JSON.parse(e.data)); });
    on('welcome', (d) => {
      // A fresh connection: rebuild media links from the roster that follows.
      conn = d.conn;
      if (isHost) rtc.reset();
      setStatus('Connected', 'ok');
      d.messages.forEach((m) => addMessage(m, false));
      role.onWelcome?.();
    });
    on('state', (d) => {
      state = d;
      countEl.textContent = String(d.count);
      role.onState();
    });
    on('signal', (d) => role.onSignal(d.from, d.data));
    on('chat', (m) => { addMessage(m, true); if (isHost && state) renderRecipients(); });
    on('activity', (a) => {
      activity.prepend(h('li', {}, `${fmtTime(a.at)} · ${a.text}`));
      while (activity.children.length > 30) activity.lastChild.remove();
    });
    on('ended', () => finish('Class ended', isHost ? 'Attendance and chat are saved in your history.' : 'Your teacher ended the class.'));
    on('removed', () => finish('Removed from class', 'The teacher removed you from this class.'));
    on('replaced', () => finish('Opened elsewhere', 'You joined this class from another tab or device.', !isHost));
    on('refused', (d) => finish('Cannot join', d.reason, !isHost));
    source.onerror = () => {
      if (closed) return;
      setStatus('Reconnecting…', 'warn');
      // EventSource retries by itself unless the server answered with an error.
      if (source.readyState === EventSource.CLOSED) setTimeout(connect, 3000);
    };
  }

  // Teacher media is requested first so the first offer already carries it, without blocking on a slow prompt.
  Promise.race([role.ready, new Promise((r) => setTimeout(r, 4000))]).then(connect);

  const clock = setInterval(() => {
    if (!state?.startedAt) return;
    const s = Math.max(0, Math.floor((Date.now() - state.startedAt) / 1000));
    timerEl.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }, 1000);
  const wake = () => { if (isHost) rtc.resumeAudio(); };
  document.addEventListener('click', wake);

  function shutdown() {
    if (closed) return;
    closed = true;
    source?.close();
    clearInterval(clock);
    document.removeEventListener('click', wake);
    role.close();
  }

  return () => {
    if (!closed && !isHost && conn) api(`${base}/leave`, { conn }).catch(() => {});
    shutdown();
  };
}

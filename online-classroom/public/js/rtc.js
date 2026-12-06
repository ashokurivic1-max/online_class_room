// WebRTC. Star layout: every student connects only to the teacher, and the teacher always makes the offer.
// That is what makes microphone control enforceable: a student's audio can only reach the teacher's
// browser, which plays and relays it only while the server says that student is allowed to speak.

// Wraps one RTCPeerConnection and handles signals strictly in order.
function link(iceServers, send, pcId) {
  const pc = new RTCPeerConnection({ iceServers });
  const queued = [];
  let chain = Promise.resolve();
  pc.onicecandidate = (e) => { if (e.candidate) send({ type: 'ice', pc: pcId, candidate: e.candidate }); };
  return {
    pc, pcId,
    run(fn) { chain = chain.then(fn).catch((e) => console.warn('rtc', e)); return chain; },
    async setRemote(sdp) {
      await pc.setRemoteDescription(sdp);
      for (const c of queued.splice(0)) await pc.addIceCandidate(c).catch(() => {});
    },
    async addIce(c) {
      if (pc.remoteDescription) await pc.addIceCandidate(c).catch(() => {});
      else queued.push(c);
    },
    close() { pc.onicecandidate = pc.onconnectionstatechange = null; pc.close(); },
  };
}

async function limit(sender, maxBitrate) {
  try {
    const p = sender.getParameters();
    if (!p.encodings?.length) return;
    p.encodings[0].maxBitrate = maxBitrate;
    await sender.setParameters(p);
  } catch { /* not supported: keep browser default */ }
}

export function hostRtc({ iceServers, signal, onChange }) {
  const peers = new Map(); // student conn -> peer
  let local = { audio: null, video: null };
  let audio = null; // AudioContext, only needed once a student is allowed to speak
  let hostMedia = { mic: true, camera: true };

  const bitrate = () => (peers.size <= 5 ? 700000 : peers.size <= 15 ? 300000 : 150000);
  const speakers = () => [...peers.values()].filter((p) => p.allowed && p.inAudio);

  // Each student hears the teacher plus every OTHER student who is allowed to speak (never themselves).
  function remix() {
    const talking = speakers();
    for (const p of peers.values()) {
      p.mix?.nodes.forEach((n) => n.disconnect());
      if (p.mix) p.mix.nodes = [];
      const others = talking.filter((s) => s !== p);
      let track = local.audio;
      if (others.length) {
        audio ||= new AudioContext();
        audio.resume().catch(() => {});
        p.mix ||= { out: audio.createMediaStreamDestination(), nodes: [] };
        const inputs = [local.audio, ...others.map((s) => s.inAudio)].filter(Boolean);
        for (const t of inputs) {
          const node = audio.createMediaStreamSource(new MediaStream([t]));
          node.connect(p.mix.out);
          p.mix.nodes.push(node);
        }
        track = p.mix.out.stream.getAudioTracks()[0];
      }
      p.audioSender?.replaceTrack(track).catch(() => {});
    }
  }

  function gate(p) {
    if (p.inAudio) p.inAudio.enabled = p.allowed;
    p.player.muted = !p.allowed;
    if (p.allowed) p.player.play().catch(() => onChange('blocked'));
  }

  function create(student) {
    const pcId = Math.random().toString(36).slice(2);
    const l = link(iceServers, (data) => signal(student.conn, data), pcId);
    const p = { ...l, userId: student.userId, conn: student.conn, allowed: student.mic, player: new Audio(), video: null, inAudio: null, mix: null, retries: 0 };
    peers.set(student.conn, p);
    const a = l.pc.addTransceiver('audio', { direction: 'sendrecv' });
    const v = l.pc.addTransceiver('video', { direction: 'sendrecv' });
    p.audioSender = a.sender;
    p.videoSender = v.sender;
    p.inAudio = a.receiver.track;
    p.inAudio.enabled = p.allowed;
    p.player.srcObject = new MediaStream([p.inAudio]);
    p.video = new MediaStream([v.receiver.track]);
    l.pc.onconnectionstatechange = () => {
      onChange();
      const state = l.pc.connectionState;
      if (state === 'failed') rebuild(p);
      if (state === 'disconnected') setTimeout(() => { if (l.pc.connectionState === 'disconnected') rebuild(p); }, 6000);
    };
    p.run(async () => {
      await a.sender.replaceTrack(local.audio);
      await v.sender.replaceTrack(local.video);
      await l.pc.setLocalDescription(await l.pc.createOffer());
      await signal(student.conn, { type: 'offer', pc: pcId, sdp: l.pc.localDescription });
      await signal(student.conn, { type: 'hostMedia', ...hostMedia });
    });
    gate(p);
    return p;
  }

  function drop(p) {
    p.close();
    p.mix?.nodes.forEach((n) => n.disconnect());
    p.player.srcObject = null;
    peers.delete(p.conn);
  }

  function rebuild(p) {
    if (peers.get(p.conn) !== p || p.retries >= 5) return;
    drop(p);
    create({ userId: p.userId, conn: p.conn, mic: p.allowed }).retries = p.retries + 1;
    remix();
  }

  return {
    peers,
    // Bring connections in line with the server's roster.
    sync(students) {
      const wanted = new Map(students.filter((s) => s.connected).map((s) => [s.conn, s]));
      let changed = false;
      for (const p of [...peers.values()]) if (!wanted.has(p.conn)) { drop(p); changed = true; }
      for (const s of wanted.values()) {
        const p = peers.get(s.conn);
        if (!p) { create(s); changed = true; } else if (p.allowed !== s.mic) { p.allowed = s.mic; gate(p); changed = true; }
      }
      if (changed) {
        remix();
        for (const p of peers.values()) limit(p.videoSender, bitrate());
      }
    },
    onSignal(from, data) {
      const p = peers.get(from);
      if (!p) return;
      if (data.type === 'restart') { if (data.pc === p.pcId) rebuild(p); return; }
      if (data.pc !== p.pcId) return;
      p.run(async () => {
        if (data.type === 'answer') { await p.setRemote(data.sdp); await limit(p.videoSender, bitrate()); }
        if (data.type === 'ice') await p.addIce(data.candidate);
      });
    },
    setLocal(stream) {
      local = { audio: stream.getAudioTracks()[0] || null, video: stream.getVideoTracks()[0] || null };
      for (const p of peers.values()) p.videoSender.replaceTrack(local.video).catch(() => {});
      remix();
    },
    setHostMedia(next) {
      hostMedia = next;
      for (const p of peers.values()) signal(p.conn, { type: 'hostMedia', ...next });
    },
    resumeAudio() {
      audio?.resume().catch(() => {});
      for (const p of peers.values()) if (p.allowed) p.player.play().catch(() => {});
    },
    reset() { for (const p of [...peers.values()]) drop(p); },
    close() { this.reset(); audio?.close(); audio = null; },
  };
}

export function studentRtc({ iceServers, signal, onRemote, onStatus }) {
  let current = null;
  let tracks = { audio: null, video: null };

  const apply = () => {
    current?.audioSender?.replaceTrack(tracks.audio).catch(() => {});
    current?.videoSender?.replaceTrack(tracks.video).catch(() => {});
  };

  function close() {
    current?.close();
    current = null;
  }

  return {
    onSignal(from, data) {
      if (data.type === 'offer') {
        close();
        const l = link(iceServers, (d) => signal(from, d), data.pc);
        current = { ...l, host: from };
        const mine = current;
        l.pc.onconnectionstatechange = () => {
          onStatus(l.pc.connectionState);
          if (l.pc.connectionState === 'failed') signal(from, { type: 'restart', pc: data.pc });
        };
        l.run(async () => {
          await l.setRemote(data.sdp);
          const [a, v] = l.pc.getTransceivers();
          a.direction = v.direction = 'sendrecv';
          mine.audioSender = a.sender;
          mine.videoSender = v.sender;
          await a.sender.replaceTrack(tracks.audio);
          await v.sender.replaceTrack(tracks.video);
          await l.pc.setLocalDescription(await l.pc.createAnswer());
          await signal(from, { type: 'answer', pc: data.pc, sdp: l.pc.localDescription });
          await limit(v.sender, 200000);
          onRemote(new MediaStream([a.receiver.track, v.receiver.track]));
        });
      } else if (data.type === 'ice' && current?.pcId === data.pc) {
        const c = current;
        c.run(() => c.addIce(data.candidate));
      }
    },
    setTrack(kind, track) { tracks[kind] = track; apply(); },
    hostIs(conn) { if (current && conn && current.host !== conn) close(); },
    connection: () => current?.pc || null,
    close,
  };
}

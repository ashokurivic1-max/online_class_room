# Online Classroom

A live teaching app: teacher and student dashboards, live video, teacher-controlled microphones,
attendance, and private chat. No packages to install: it uses only what ships with Node.js.

## Run it on your computer

1. Install **Node.js 22.13 or newer** (24 LTS is fine) from nodejs.org.
2. In this folder run `npm start` (or `node server.js`).
3. Open http://localhost:3000, register as **Teacher**, create a class and start it.
4. Open the join link in a **private window** (so you are not also signed in as the teacher) and type a name.

An "ExperimentalWarning: SQLite" line on some Node versions is harmless.

## Using it with real students: HTTPS is required

Browsers only allow camera and microphone on `https://` (or `localhost`). A link like
`http://192.168.1.5:3000` will load but video and audio capture will not work.

**On a server (recommended).** Get a small Linux server and a domain name, run the app, and put
[Caddy](https://caddyserver.com) in front of it. Caddy obtains the certificate itself:

```
caddy reverse-proxy --from class.example.com --to localhost:3000
```

Start the app with `TRUST_PROXY=1 HOST_SIGNUP_CODE=choose-a-secret npm start`, and keep it running
with a service manager such as systemd or pm2. Copy the join link from the public address.

**Quick trial on your own Wi-Fi.** Create a self-signed certificate (browsers will show a warning):

```
openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj "/CN=classroom" -keyout key.pem -out cert.pem
TLS_CERT=cert.pem TLS_KEY=key.pem npm start
```

## Settings (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | 3000 | Port to listen on |
| `HOST_SIGNUP_CODE` | none | If set, required to register as a teacher. **Set this on a public server**, otherwise anyone can create a teacher account |
| `ICE_SERVERS` | Google public STUN | JSON list of STUN/TURN servers |
| `MAX_STUDENTS` | 30 | Per-class cap (a safety limit, not a tested capacity) |
| `TRUST_PROXY` | off | Set to `1` behind Caddy/nginx so rate limits see real addresses |
| `DB_FILE` | data/classroom.db | Database file. Back this up |
| `GRACE_MS` | 15000 | How long a disconnected student still counts as present |
| `TLS_CERT`, `TLS_KEY` | none | Serve HTTPS directly |

### TURN server

Some school, office and mobile networks block direct connections. Those students will see chat and
the participant count but **no video or audio** until you add a TURN server (self-hosted `coturn`
or a paid TURN service):

```
ICE_SERVERS='[{"urls":"stun:stun.l.google.com:19302"},{"urls":"turn:turn.example.com:3478","username":"u","credential":"p"}]'
```

These credentials are sent to browsers, so use a dedicated, limited account.

## Class size

Video goes directly between browsers, so the **teacher's computer sends a separate copy to every
student**. Plan on roughly 10 to 15 students on a good connection, and trial it with your own
network before relying on it. For larger classes the video layer (`public/js/rtc.js`) should be
replaced with a media server (SFU) such as LiveKit or mediasoup.

## How microphone control works

- Students have no microphone button. Every join and reconnect starts muted.
- Only the class's own teacher can change permissions (checked by the server).
- Student audio travels only to the teacher's browser, which plays and relays it only while that
  student is allowed. A tampered student page therefore cannot make itself heard.
- When the teacher unmutes a student, the student's browser may ask for microphone access. The
  student can refuse. Their screen always shows when their microphone is on.

## Behaviour worth knowing

- "Allow cameras" lets students turn their own camera on. A teacher can never switch it on for them.
- Students message only the teacher. The teacher messages one student or everyone.
- Removing a student blocks that account from the class. A guest could return under a new guest
  identity; untick "join with just their name" when creating a class to require accounts.
- If the teacher closes the tab, the class stays live until **End class** is pressed.
- Guests keep their history only in the same browser.
- Not included: password reset, email verification, screen sharing, recording.

## Tests

`npm test` runs the server tests (permissions, chat privacy, attendance, reconnects, 20 simultaneous joins).

## Layout

```
server.js            HTTP API, sign-in checks, WebRTC signaling
src/db.js            SQLite tables
src/auth.js          Password hashing and sessions
src/rooms.js         Live roster, permissions, real-time events (Server-Sent Events)
public/js/app.js     Login, dashboards, create, join, history pages
public/js/classroom.js  Live classroom and chat panel
public/js/rtc.js     Video and audio (WebRTC)
test/api.test.js     Server tests
```

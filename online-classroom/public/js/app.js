import { h, icon, api, toast, fmtDate, fmtTime, fmtDuration, joinLink, copyText, parseClassId, store } from './ui.js';
import { classroom } from './classroom.js';

const root = document.getElementById('app');
let user = null;
let config = null;
let cleanup = null;
let visit = 0;

export function go(path, replace = false) {
  history[replace ? 'replaceState' : 'pushState']({}, '', path);
  render();
}

const link = (href, text, cls = '') => h('a', {
  href, class: cls,
  onclick: (e) => { if (e.metaKey || e.ctrlKey) return; e.preventDefault(); go(href); },
}, text);

function shell(...content) {
  const nav = user && !user.isGuest
    ? [link('/dashboard', 'Dashboard'), user.role === 'host' ? link('/create', 'Create class') : link('/join', 'Join class'), link('/history', 'History')]
    : user ? [link('/dashboard', 'My classes'), link('/join', 'Join class')] : [link('/join', 'Join class')];
  for (const a of nav) if (a.getAttribute('href') === location.pathname) a.classList.add('active');
  return [
    h('header', { class: 'topbar' },
      link('/', 'Online Classroom', 'brand'),
      h('nav', {}, nav),
      h('div', { class: 'who' }, user
        ? [h('span', { class: 'who-name' }, `${user.name} · ${user.role === 'host' ? 'Teacher' : user.isGuest ? 'Guest' : 'Student'}`),
          h('button', { class: 'btn ghost', onclick: signOut }, 'Sign out')]
        : link('/login', 'Sign in', 'btn ghost'))),
    h('main', { class: 'page' }, content),
  ];
}

async function signOut() {
  await api('/api/logout', {}).catch(() => {});
  user = null;
  go('/login');
}

// Runs a form submission with the button disabled and errors shown inline.
function form(fields, submitText, onSubmit, extra) {
  const error = h('p', { class: 'error', role: 'alert' });
  const button = h('button', { class: 'btn primary wide', type: 'submit' }, submitText);
  return h('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      error.textContent = '';
      button.disabled = true;
      try { await onSubmit(Object.fromEntries(new FormData(e.target))); } catch (err) { error.textContent = err.message; }
      button.disabled = false;
    },
  }, fields, error, button, extra);
}

const field = (label, props) => h('label', { class: 'field' }, h('span', {}, label), h('input', props));

// ---------- Login and registration ----------
function authPage(mode) {
  const registering = mode === 'register';
  const next = new URLSearchParams(location.search).get('next');
  const target = next && next.startsWith('/') && !next.startsWith('//') ? next : '/dashboard';
  const hostCode = field('Teacher sign-up code', { name: 'hostCode', autocomplete: 'off' });
  hostCode.hidden = true;
  const role = (value, title, checked) => h('label', { class: 'choice' },
    h('input', { type: 'radio', name: 'role', value, checked, onchange: () => { hostCode.hidden = !(config.hostCodeRequired && value === 'host'); } }), title);

  return shell(h('section', { class: 'card narrow' },
    h('h1', {}, registering ? 'Create your account' : 'Sign in'),
    h('div', { class: 'tabs' },
      link(`/login${location.search}`, 'Sign in', registering ? '' : 'active'),
      link(`/register${location.search}`, 'Register', registering ? 'active' : '')),
    form([
      registering && field('Full name', { name: 'name', required: true, maxLength: 60, autocomplete: 'name' }),
      field('Email', { name: 'email', type: 'email', required: true, autocomplete: 'email' }),
      field('Password', { name: 'password', type: 'password', required: true, minLength: registering ? 8 : 1, autocomplete: registering ? 'new-password' : 'current-password' }),
      registering && h('fieldset', { class: 'roles' }, h('legend', {}, 'I am a'),
        role('student', 'Student', true), role('host', 'Teacher (host)', false)),
      registering && hostCode,
    ], registering ? 'Create account' : 'Sign in', async (data) => {
      ({ user } = await api(registering ? '/api/register' : '/api/login', data));
      go(target, true);
    }),
    h('p', { class: 'muted center' }, 'Have a class link? ', link('/join', 'Join without an account'))));
}

// ---------- Dashboards ----------
function classCard(c, refresh) {
  const isHost = user.role === 'host';
  const live = c.status === 'live';
  const act = async (fn) => { try { await fn(); await refresh(); } catch (e) { toast(e.message, 'bad'); } };
  return h('article', { class: 'card class-card' },
    h('div', { class: 'row between' }, h('h3', {}, c.title),
      h('span', { class: `pill ${live ? 'live' : ''}` }, live ? 'Live now' : 'Upcoming')),
    c.description && h('p', {}, c.description),
    h('p', { class: 'muted' }, isHost ? '' : `${c.hostName} · `,
      live ? `Started ${fmtTime(c.startedAt)}` : c.scheduledAt ? fmtDate(c.scheduledAt) : 'No time set',
      ' · ID ', h('code', {}, c.id)),
    live && h('p', { class: 'count' }, icon('users'), ` ${c.count} student${c.count === 1 ? '' : 's'} attending`),
    h('div', { class: 'row' },
      isHost ? [
        h('button', {
          class: 'btn primary',
          onclick: async () => {
            try { await api(`/api/classes/${c.id}/start`, {}); go(`/class/${c.id}`); } catch (e) { toast(e.message, 'bad'); }
          },
        }, live ? 'Open classroom' : 'Start class'),
        h('button', { class: 'btn', onclick: () => copyText(joinLink(c.id)) }, icon('link'), 'Copy join link'),
        live
          ? h('button', { class: 'btn danger', onclick: () => confirm('End this class for everyone?') && act(() => api(`/api/classes/${c.id}/end`, {})) }, 'End class')
          : h('button', { class: 'btn ghost', onclick: () => confirm('Delete this class?') && act(() => api(`/api/classes/${c.id}/delete`, {})) }, 'Delete'),
      ] : link(`/join/${c.id}`, live ? 'Join now' : 'Open', `btn ${live ? 'primary' : ''}`)));
}

function dashboardPage() {
  const isHost = user.role === 'host';
  const stats = h('div', { class: 'stats' });
  const lists = h('div');
  let last = '';

  async function refresh() {
    let classes;
    try { ({ classes } = await api('/api/classes')); } catch (e) {
      if (e.status === 401) { user = null; go('/login'); }
      return;
    }
    const snapshot = JSON.stringify(classes);
    if (snapshot === last) return;
    last = snapshot;
    const live = classes.filter((c) => c.status === 'live');
    const upcoming = classes.filter((c) => c.status === 'scheduled');
    const section = (title, items, empty) => h('section', {}, h('h2', {}, title),
      items.length ? h('div', { class: 'grid' }, items.map((c) => classCard(c, refresh))) : h('p', { class: 'empty' }, empty));
    if (isHost) {
      const stat = (n, label) => h('div', { class: 'card stat' }, h('strong', {}, String(n)), h('span', {}, label));
      stats.replaceChildren(stat(live.reduce((n, c) => n + c.count, 0), 'Students attending now'),
        stat(live.length, 'Live classes'), stat(upcoming.length, 'Upcoming classes'));
    }
    lists.replaceChildren(
      section('Active classes', live, 'No class is live right now.'),
      section('Upcoming classes', upcoming, isHost ? 'Nothing scheduled. Create a class to get a join link.' : 'Nothing yet. Open a class link and it will appear here.'));
  }

  refresh();
  const timer = setInterval(refresh, 4000);
  cleanup = () => clearInterval(timer);
  return shell(
    h('div', { class: 'row between' }, h('h1', {}, isHost ? 'Teacher dashboard' : 'Student dashboard'),
      isHost ? link('/create', 'Create new class', 'btn primary') : null),
    isHost ? stats : h('div', { class: 'card' }, joinForm()),
    lists);
}

function joinForm() {
  return form(field('Class link or class ID', { name: 'target', required: true, placeholder: 'abc-defg-hij', autocomplete: 'off' }),
    'Continue', async ({ target }) => {
      const id = parseClassId(target);
      if (!id) throw new Error('That does not look like a class link or ID.');
      await api(`/api/classes/${id}`);
      go(`/join/${id}`);
    });
}

// ---------- Create class ----------
function createPage() {
  return shell(h('section', { class: 'card narrow' },
    h('h1', {}, 'Create a class'),
    form([
      field('Class title', { name: 'title', required: true, maxLength: 100, placeholder: 'Algebra: linear equations' }),
      h('label', { class: 'field' }, h('span', {}, 'Description (optional)'), h('textarea', { name: 'description', rows: 3, maxLength: 500 })),
      field('Date and time (optional)', { name: 'when', type: 'datetime-local' }),
      h('label', { class: 'choice' }, h('input', { type: 'checkbox', name: 'guests', checked: true }), 'Let students join with just their name (no account)'),
    ], 'Create class', async (d) => {
      const { class: c } = await api('/api/classes', {
        title: d.title, description: d.description, allowGuests: d.guests === 'on',
        scheduledAt: d.when ? new Date(d.when).getTime() : null,
      });
      root.querySelector('main').replaceChildren(h('section', { class: 'card narrow' },
        h('h1', {}, 'Class created'),
        h('p', {}, 'Share this link with your students:'),
        h('p', { class: 'linkbox' }, joinLink(c.id)),
        h('p', { class: 'muted' }, 'Class ID: ', h('code', {}, c.id)),
        h('div', { class: 'row' },
          h('button', { class: 'btn', onclick: () => copyText(joinLink(c.id)) }, icon('link'), 'Copy link'),
          h('button', { class: 'btn primary', onclick: async () => { await api(`/api/classes/${c.id}/start`, {}); go(`/class/${c.id}`); } }, 'Start class now'),
          link('/dashboard', 'Back to dashboard', 'btn ghost'))));
    })));
}

// ---------- Join class ----------
async function joinPage(id) {
  if (!id) return shell(h('section', { class: 'card narrow' }, h('h1', {}, 'Join a class'), joinForm()));
  let cls;
  try { ({ class: cls } = await api(`/api/classes/${id}`)); } catch (e) {
    return shell(h('section', { class: 'card narrow' }, h('h1', {}, 'Class not found'), h('p', {}, e.message), link('/join', 'Try another ID', 'btn')));
  }
  const head = [h('h1', {}, cls.title), h('p', { class: 'muted' }, `Teacher: ${cls.hostName}`, cls.scheduledAt ? ` · ${fmtDate(cls.scheduledAt)}` : '')];
  const box = (...c) => shell(h('section', { class: 'card narrow' }, head, c));

  if (cls.status === 'ended') return box(h('p', {}, 'This class has ended.'), link('/dashboard', 'Go to dashboard', 'btn'));
  if (user?.role === 'host') {
    return box(h('p', {}, cls.isOwner ? 'This is your own class.' : 'You are signed in as a teacher. To join as a student, use a private window or sign out.'),
      cls.isOwner ? link('/dashboard', 'Open it from your dashboard', 'btn primary') : h('button', { class: 'btn', onclick: signOut }, 'Sign out'));
  }
  if (!user && !cls.allowGuests) {
    return box(h('p', {}, 'The teacher requires a student account for this class.'),
      link(`/login?next=/join/${id}`, 'Sign in or register', 'btn primary'));
  }
  if (user) api(`/api/classes/${id}/save`, {}).catch(() => {});

  const waiting = (name) => {
    const timer = setInterval(async () => {
      const { class: now } = await api(`/api/classes/${id}`).catch(() => ({ class: null }));
      if (now?.status === 'live') enter(name);
      if (now?.status === 'ended') render();
    }, 3000);
    cleanup = () => clearInterval(timer);
    root.querySelector('main').replaceChildren(h('section', { class: 'card narrow' }, head,
      h('p', { class: 'notice' }, 'The class has not started yet. Keep this page open and you will join automatically.'),
      link('/dashboard', 'Go to my classes', 'btn')));
  };
  const enter = (name) => { store.set(`name:${id}`, name); go(`/class/${id}`); };

  return box(
    cls.status === 'live' ? h('p', {}, h('span', { class: 'pill live' }, 'Live now')) : h('p', { class: 'notice' }, 'Not started yet.'),
    form(field('Your name', { name: 'name', required: true, maxLength: 60, value: user?.name || '', autocomplete: 'name' }),
      cls.status === 'live' ? 'Join class' : 'Wait for class to start', async ({ name }) => {
        const clean = name.trim();
        if (!clean) throw new Error('Please enter your name.');
        if (!user) ({ user } = await api('/api/guest', { name: clean, classId: id }));
        const { class: now } = await api(`/api/classes/${id}`);
        if (now.status === 'live') enter(clean); else waiting(clean);
      }),
    h('p', { class: 'muted' }, 'You join muted. Your camera stays off until you turn it on. The teacher controls when your microphone is on, and your screen will tell you when it is.'),
    !user && h('p', { class: 'muted' }, 'Have an account? ', link(`/login?next=/join/${id}`, 'Sign in')));
}

// ---------- History ----------
async function historyPage() {
  const { classes } = await api('/api/history');
  const isHost = user.role === 'host';
  return shell(h('h1', {}, 'Class history'),
    classes.length ? h('div', { class: 'card table-wrap' }, h('table', {},
      h('thead', {}, h('tr', {}, ['Class', isHost ? null : 'Teacher', 'Date', 'Length', isHost ? 'Attended' : 'Your time', isHost ? '' : null].filter((x) => x !== null).map((x) => h('th', {}, x)))),
      h('tbody', {}, classes.map((c) => h('tr', {},
        h('td', {}, c.title), !isHost && h('td', {}, c.hostName), h('td', {}, fmtDate(c.startedAt)),
        h('td', {}, fmtDuration(c.endedAt - c.startedAt)),
        h('td', {}, isHost ? String(c.attended) : fmtDuration(c.myMs)),
        isHost && h('td', {}, link(`/history/${c.id}`, 'View report', 'btn')))))))
      : h('p', { class: 'empty' }, 'Finished classes will appear here.'));
}

async function reportPage(id) {
  const { class: c, attendance, messages } = await api(`/api/classes/${id}/report`);
  return shell(
    h('p', {}, link('/history', '← Back to history')),
    h('div', { class: 'row between' }, h('h1', {}, c.title),
      h('a', { class: 'btn', href: `/api/classes/${id}/attendance.csv` }, 'Download attendance (CSV)')),
    h('p', { class: 'muted' }, c.startedAt ? fmtDate(c.startedAt) : '', ` · ${attendance.length} student(s)`),
    h('div', { class: 'card table-wrap' }, h('table', {},
      h('thead', {}, h('tr', {}, ['Student', 'First joined', 'Last left', 'Time in class', 'Joins'].map((x) => h('th', {}, x)))),
      h('tbody', {}, attendance.map((p) => h('tr', {}, h('td', {}, p.name), h('td', {}, fmtTime(p.firstJoined)),
        h('td', {}, p.present ? 'Still in class' : fmtTime(p.lastLeft)), h('td', {}, fmtDuration(p.totalMs)), h('td', {}, String(p.sessions))))))),
    h('h2', {}, 'Chat log'),
    h('div', { class: 'card' }, messages.length ? messages.map((m) => h('p', {},
      h('span', { class: 'muted' }, `${fmtTime(m.createdAt)} `),
      h('strong', {}, `${m.senderName} → ${m.recipientId ? m.recipientName : 'Everyone'}: `), m.body)) : h('p', { class: 'empty' }, 'No messages.')));
}

// ---------- Router ----------
async function render() {
  const mine = ++visit;
  cleanup?.();
  cleanup = null;
  const [, page = '', arg] = location.pathname.split('/');
  const needsUser = ['dashboard', 'create', 'history'].includes(page);
  if (page === '') return go(user ? '/dashboard' : '/login', true);
  if (needsUser && !user) return go(`/login?next=${location.pathname}`, true);
  if (page === 'create' && user.role !== 'host') return go('/dashboard', true);

  if (page === 'class' && arg) {
    if (!user) return go(`/join/${arg}`, true);
    try {
      const { class: cls } = await api(`/api/classes/${arg}`);
      if (mine !== visit) return;
      cleanup = classroom(root, { id: arg, cls, user, config, name: store.get(`name:${arg}`) || user.name, go });
    } catch (e) { toast(e.message, 'bad'); go('/dashboard', true); }
    return;
  }

  let view;
  try {
    if (page === 'login' || page === 'register') view = authPage(page);
    else if (page === 'dashboard') view = dashboardPage();
    else if (page === 'create') view = createPage();
    else if (page === 'join') view = await joinPage(arg && parseClassId(arg));
    else if (page === 'history') view = arg ? await reportPage(arg) : await historyPage();
    else view = shell(h('h1', {}, 'Page not found'), link('/', 'Go home', 'btn'));
  } catch (e) {
    view = shell(h('h1', {}, 'Could not load this page'), h('p', {}, e.message));
  }
  if (mine === visit) root.replaceChildren(...view);
}

window.addEventListener('popstate', render);
(async () => {
  try {
    [config, { user }] = await Promise.all([api('/api/config'), api('/api/me')]);
    render();
  } catch (e) {
    root.replaceChildren(h('p', { class: 'page' }, e.message));
  }
})();

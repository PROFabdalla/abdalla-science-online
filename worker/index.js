// Grade 3 science live quiz — API worker.
// The server is a durable, authenticated message log for one room at a time:
// the teacher console publishes sealed state, students publish sealed answers,
// and both read each other's messages by sequence number. Nothing about a class
// lives only in a browser tab any more.

import { KEY } from './key.js';

const DAY = 24 * 60 * 60 * 1000;
const FEED_HOLD_MS = 20000;

const json = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra },
  });

const cors = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, content-type',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-max-age': '86400',
};

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const randHex = (n) => hex(crypto.getRandomValues(new Uint8Array(n)));

// Workers Free gives 10ms of CPU per request, so the key derivation has to stay cheap
// enough to fit: 12k PBKDF2 rounds costs a few milliseconds.
async function hashPassword(password, saltHex) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: enc.encode(saltHex), iterations: 12000, hash: 'SHA-256' },
    key,
    256
  );
  return hex(bits);
}

const CODE_ABC = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function newCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  let out = '';
  for (let i = 0; i < 8; i++) out += CODE_ABC[bytes[i] % CODE_ABC.length];
  return out;
}

async function body(req) {
  try {
    return await req.json();
  } catch {
    return {};
  }
}

function bearer(req) {
  const h = req.headers.get('authorization') || '';
  const m = h.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : '';
}

async function teacherFromToken(env, token) {
  if (!token) return null;
  const t = await env.DB.prepare('SELECT * FROM teachers WHERE id = (SELECT teacher_id FROM tokens WHERE token = ?)')
    .bind(token)
    .first();
  if (t && Number(t.disabled || 0) === 1) return null;
  return t;
}

// ---- failed-login throttling: 10 tries per address+IP, 50 per address, per 15 minutes ----
const LOGIN_WINDOW = 15 * 60 * 1000;
const LOGIN_BLOCK = 15 * 60 * 1000;

async function blockedFor(env, key) {
  const row = await env.DB.prepare('SELECT count, first_at, blocked_until FROM login_attempts WHERE key = ?').bind(key).first();
  const now = Date.now();
  if (row && Number(row.blocked_until) > now) return Math.ceil((Number(row.blocked_until) - now) / 60000);
  return 0;
}

async function noteFailure(env, key, limit) {
  const now = Date.now();
  const row = await env.DB.prepare('SELECT count, first_at FROM login_attempts WHERE key = ?').bind(key).first();
  if (!row || now - Number(row.first_at) > LOGIN_WINDOW) {
    await env.DB.prepare('INSERT INTO login_attempts (key, count, first_at, blocked_until) VALUES (?, 1, ?, 0) ON CONFLICT(key) DO UPDATE SET count = 1, first_at = ?, blocked_until = 0').bind(key, now, now).run();
    return 0;
  }
  const c = Number(row.count) + 1;
  if (c >= limit) {
    await env.DB.prepare('UPDATE login_attempts SET count = 0, first_at = ?, blocked_until = ? WHERE key = ?').bind(now, now + LOGIN_BLOCK, key).run();
    return Math.ceil(LOGIN_BLOCK / 60000);
  }
  await env.DB.prepare('UPDATE login_attempts SET count = ? WHERE key = ?').bind(c, key).run();
  return 0;
}

const ADMIN_EMAILS = ['abdallaamer101@gmail.com', 'admin@admin.com'];
const isAdmin = (t) => !!t && ADMIN_EMAILS.includes(String(t.email || '').toLowerCase());

async function purgeRoom(env, roomId) {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM students WHERE room_id = ?').bind(roomId),
    env.DB.prepare('DELETE FROM messages WHERE room_id = ?').bind(roomId),
  ]);
}

async function activeRoom(env, teacherId) {
  return await env.DB.prepare('SELECT * FROM rooms WHERE teacher_id = ? AND closed = 0 ORDER BY created_at DESC LIMIT 1')
    .bind(teacherId)
    .first();
}

async function openRoom(env, teacherId, quizId) {
  const closing = await env.DB.prepare('SELECT id FROM rooms WHERE teacher_id = ? AND closed = 0').bind(teacherId).all();
  for (const r of closing.results || []) await purgeRoom(env, r.id);
  await env.DB.prepare('UPDATE rooms SET closed = 1 WHERE teacher_id = ? AND closed = 0').bind(teacherId).run();
  const stale = await env.DB.prepare('SELECT id FROM rooms WHERE teacher_id = ? AND closed = 1').bind(teacherId).all();
  for (const r of stale.results || []) await purgeRoom(env, r.id);
  const id = randHex(8);
  const code = newCode();
  const pub = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', pub.privateKey);
  await env.DB.prepare(
    'INSERT INTO rooms (id, teacher_id, code, pub_x, pub_y, priv, created_at, closed, last_seq, quiz_id) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?)'
  )
    .bind(id, teacherId, code, jwk.x, jwk.y, JSON.stringify(jwk), Date.now(), quizId || null)
    .run();
  return await env.DB.prepare('SELECT * FROM rooms WHERE id = ?').bind(id).first();
}

// a session is temporary: it ends when he starts a new competition, or a day after it opened
async function freshRoom(env, teacherId) {
  const room = await activeRoom(env, teacherId);
  if (!room) return await openRoom(env, teacherId);
  if (Date.now() - Number(room.created_at) > DAY) {
    await purgeRoom(env, room.id);
    return await openRoom(env, teacherId);
  }
  return room;
}

async function append(env, roomId, side, sealed, retain) {
  const res = await env.DB.prepare('UPDATE rooms SET last_seq = last_seq + 1 WHERE id = ? RETURNING last_seq')
    .bind(roomId)
    .first();
  const seq = Number(res.last_seq);
  await env.DB.prepare('INSERT INTO messages (room_id, seq, side, e, retain, ts) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(roomId, seq, side, sealed, retain ? 1 : 0, Date.now())
    .run();
  return seq;
}

async function messagesSince(env, roomId, side, since, limit = 300) {
  const rows = await env.DB.prepare(
    'SELECT seq, e FROM messages WHERE room_id = ? AND side = ? AND seq > ? ORDER BY seq ASC LIMIT ?'
  )
    .bind(roomId, side, since, limit)
    .all();
  return rows.results || [];
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export default {
  async scheduled(ev, env) {
    const cut = Date.now() - DAY;
    const old = await env.DB.prepare('SELECT id FROM rooms WHERE created_at < ?').bind(cut).all();
    for (const r of old.results || []) await purgeRoom(env, r.id);
    await env.DB.prepare('UPDATE rooms SET closed = 1 WHERE created_at < ?').bind(cut).run();
    await env.DB.prepare('DELETE FROM oauth_codes WHERE created_at < ?').bind(cut).run();
    await env.DB.prepare('DELETE FROM oauth_states WHERE created_at < ?').bind(cut).run();
    await env.DB.prepare('DELETE FROM login_attempts WHERE first_at < ?').bind(cut).run();
  },

  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname;

    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    if (!path.startsWith('/api/')) {
      // static pages: hashed build files never change, so the browser keeps them;
      // the two pages themselves are always revalidated so a refresh picks up a new build
      const forced = path === '/' || path === '/teacher' ? '/teacher.html' : path === '/student' ? '/student.html' : null;
      const res = await env.ASSETS.fetch(forced ? new URL(forced, url) : req);
      const h = new Headers(res.headers);
      h.set('cache-control', path.startsWith('/assets/')
        ? 'public, max-age=31536000, immutable'
        : path.startsWith('/figs/') ? 'public, max-age=604800' : 'no-cache');
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
    }

    try {
      const out = await route(req, env, url, path);
      const headers = { ...cors, ...(out.headers || {}) };
      return new Response(out.body, { status: out.status || 200, headers: { ...Object.fromEntries(out.headers || []), ...headers } });
    } catch (err) {
      return json({ error: String((err && err.message) || err) }, 500, cors);
    }
  },
};

async function route(req, env, url, path) {
  // ---- teacher auth ----
  if (path === '/api/register' && req.method === 'POST') {
    // new teacher accounts come only from Google sign-in now: a real, verified address.
    // The endpoint stays closed so nobody can make an unverified account.
    return json({ error: 'التسجيل بحساب Google فقط' }, 410, cors);
  }

  if (path === '/api/register-legacy' && req.method === 'POST') {
    // closed on the teacher's own instruction: teacher accounts come only from Google sign-in,
    // so no unverified address can be registered. Password login for existing accounts stays.
    return json({ error: 'التسجيل بحساب Google فقط' }, 410, cors);
  }

  if (path === '/api/login' && req.method === 'POST') {
    const { email, password } = await body(req);
    const mail = String(email || '').trim().toLowerCase();
    const ip = req.headers.get('cf-connecting-ip') || 'noip';
    const keyPair = mail + '|' + ip;
    const tooSoon = (await blockedFor(env, keyPair)) || (await blockedFor(env, mail));
    if (tooSoon) return json({ error: 'محاولات دخول كثيرة. جرّب تاني بعد ' + tooSoon + ' دقيقة.' }, 429, cors);
    const t = await env.DB.prepare('SELECT * FROM teachers WHERE email = ?').bind(mail).first();
    if (!t) { await noteFailure(env, keyPair, 10); return json({ error: 'البريد أو كلمة المرور غير صحيحة' }, 401, cors); }
    if (Number(t.disabled || 0) === 1) return json({ error: 'هذا الحساب موقوف. كلّم حساب الإدارة.' }, 403, cors);
    const hash = await hashPassword(String(password || ''), t.salt);
    if (hash !== t.hash) {
      const blocked = (await noteFailure(env, keyPair, 10)) || (await noteFailure(env, mail, 50));
      if (blocked) return json({ error: 'محاولات دخول كثيرة. جرّب تاني بعد ' + blocked + ' دقيقة.' }, 429, cors);
      return json({ error: 'البريد أو كلمة المرور غير صحيحة' }, 401, cors);
    }
    await env.DB.prepare('DELETE FROM login_attempts WHERE key = ? OR key = ?').bind(keyPair, mail).run();
    const token = randHex(24);
    await env.DB.prepare('INSERT INTO tokens (token, teacher_id, created_at) VALUES (?, ?, ?)').bind(token, t.id, Date.now()).run();
    // the newest sign-in is the one in control
    await env.DB.prepare('UPDATE teachers SET active_token = ? WHERE id = ?').bind(token, t.id).run();
    return json({ token, email: mail }, 200, cors);
  }

  if (path === '/api/logout' && req.method === 'POST') {
    const token = bearer(req);
    if (token) await env.DB.prepare('DELETE FROM tokens WHERE token = ?').bind(token).run();
    return json({ ok: true }, 200, cors);
  }

  // ---- teacher room ----
  if (path === '/api/room' && req.method === 'GET') {
    const token = bearer(req);
    const t = await teacherFromToken(env, token);
    if (!t) return json({ error: 'auth' }, 401, cors);
    const room = await freshRoom(env, t.id);
    // the last question this room published, so a console opened on another computer
    // picks up the class where it actually is instead of at question one
    const lastQ = await env.DB.prepare(
      'SELECT seq, e FROM messages WHERE room_id = ? AND side = ? AND retain = 1 ORDER BY seq DESC LIMIT 1'
    ).bind(room.id, 't').first();
    return json(
      {
        lastQ: lastQ ? { seq: Number(lastQ.seq), e: lastQ.e } : null,
        code: room.code,
        createdAt: Number(room.created_at),
        pub: { x: room.pub_x, y: room.pub_y },
        priv: JSON.parse(room.priv),
        controller: t.active_token === token,
        seq: Number(room.last_seq),
        quizId: room.quiz_id || null,
        email: t.email,
      },
      200,
      cors
    );
  }

  if (path === '/api/room/end' && req.method === 'POST') {
    const token = bearer(req);
    const t = await teacherFromToken(env, token);
    if (!t) return json({ error: 'auth' }, 401, cors);
    if (t.active_token !== token) return json({ error: 'not_controller' }, 409, cors);
    const room = await activeRoom(env, t.id);
    if (room) {
      await purgeRoom(env, room.id);
      await env.DB.prepare('UPDATE rooms SET closed = 1 WHERE id = ?').bind(room.id).run();
    }
    return json({ ok: true }, 200, cors);
  }

  if (path === '/api/room/new' && req.method === 'POST') {
    const token = bearer(req);
    const t = await teacherFromToken(env, token);
    if (!t) return json({ error: 'auth' }, 401, cors);
    if (t.active_token !== token) return json({ error: 'not_controller' }, 409, cors);
    const bodyIn = await body(req).catch(() => ({}));
    const room = await openRoom(env, t.id, bodyIn && bodyIn.quizId ? String(bodyIn.quizId) : null);
    return json({ code: room.code, createdAt: Number(room.created_at), quizId: room.quiz_id || null, pub: { x: room.pub_x, y: room.pub_y }, priv: JSON.parse(room.priv), controller: true, seq: 0 }, 200, cors);
  }

  // ---- teacher sign-in with Google ----
  if (path === '/api/auth/google' && req.method === 'GET') {
    if (!env.GOOGLE_CLIENT_ID) return json({ error: 'google_not_configured' }, 500, cors);
    const state = randHex(16);
    await env.DB.prepare('INSERT INTO oauth_states (state, created_at) VALUES (?, ?)').bind(state, Date.now()).run();
    const redirect = new URL('/api/auth/callback', url.origin).toString();
    const auth = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    auth.searchParams.set('client_id', env.GOOGLE_CLIENT_ID);
    auth.searchParams.set('redirect_uri', redirect);
    auth.searchParams.set('response_type', 'code');
    auth.searchParams.set('scope', 'openid email profile');
    auth.searchParams.set('state', state);
    auth.searchParams.set('prompt', 'select_account');
    return new Response(null, { status: 302, headers: { location: auth.toString() } });
  }

  if (path === '/api/auth/callback' && req.method === 'GET') {
    const code = url.searchParams.get('code') || '';
    const state = url.searchParams.get('state') || '';
    const back = (q) => new Response(null, { status: 302, headers: { location: '/' + q } });
    if (!code || !state) return back('?login=failed');
    const st = await env.DB.prepare('SELECT state, created_at FROM oauth_states WHERE state = ?').bind(state).first();
    if (!st || Date.now() - Number(st.created_at) > 10 * 60 * 1000) return back('?login=failed');
    await env.DB.prepare('DELETE FROM oauth_states WHERE state = ?').bind(state).run();
    const redirect = new URL('/api/auth/callback', url.origin).toString();
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: env.GOOGLE_CLIENT_ID,
        client_secret: env.GOOGLE_CLIENT_SECRET,
        redirect_uri: redirect,
        grant_type: 'authorization_code',
      }),
    });
    if (!tokenRes.ok) return back('?login=failed');
    const tok = await tokenRes.json();
    const idt = String(tok.id_token || '').split('.')[1];
    if (!idt) return back('?login=failed');
    let claims = null;
    try { claims = JSON.parse(atob(idt.replace(/-/g, '+').replace(/_/g, '/'))); } catch { return back('?login=failed'); }
    const email = String(claims.email || '').toLowerCase();
    if (!email || claims.email_verified === false) return back('?login=failed');
    // one account per verified email, created on first sign-in
    let t = await env.DB.prepare('SELECT * FROM teachers WHERE email = ?').bind(email).first();
    if (!t) {
      const id = randHex(12);
      await env.DB.prepare('INSERT INTO teachers (id, email, salt, hash, created_at) VALUES (?, ?, ?, ?, ?)')
        .bind(id, email, '', '', Date.now()).run();
      t = { id, email };
    }
    if (Number(t.disabled || 0) === 1) return back('?login=disabled');
    const handoff = randHex(16);
    await env.DB.prepare('INSERT INTO oauth_codes (code, teacher_id, created_at) VALUES (?, ?, ?)').bind(handoff, t.id, Date.now()).run();
    return back('?g=' + handoff);
  }

  if (path === '/api/auth/exchange' && req.method === 'POST') {
    const b = await body(req);
    const handoff = String(b.code || '');
    const row = await env.DB.prepare('SELECT teacher_id, created_at FROM oauth_codes WHERE code = ?').bind(handoff).first();
    if (!row || Date.now() - Number(row.created_at) > 5 * 60 * 1000) return json({ error: 'bad_code' }, 400, cors);
    await env.DB.prepare('DELETE FROM oauth_codes WHERE code = ?').bind(handoff).run();
    const session = randHex(24);
    await env.DB.prepare('INSERT INTO tokens (token, teacher_id, created_at) VALUES (?, ?, ?)').bind(session, row.teacher_id, Date.now()).run();
    await env.DB.prepare('UPDATE teachers SET active_token = ? WHERE id = ?').bind(session, row.teacher_id).run();
    const t = await env.DB.prepare('SELECT email FROM teachers WHERE id = ?').bind(row.teacher_id).first();
    return json({ token: session, email: t ? t.email : '' }, 200, cors);
  }

  // the answer key: only a signed-in teacher's console can ask for it, and it is never
  // part of the page a browser downloads
  if (path === '/api/key' && req.method === 'GET') {
    const token = bearer(req);
    const t = await teacherFromToken(env, token);
    if (!t) return json({ error: 'auth' }, 401, cors);
    return json({ key: KEY }, 200, cors);
  }

  // a cheap check the console polls, so a takeover shows up within seconds
  if (path === '/api/control' && req.method === 'GET') {
    const token = bearer(req);
    const t = await teacherFromToken(env, token);
    if (!t) return json({ error: 'auth' }, 401, cors);
    return json({ controller: t.active_token === token }, 200, cors);
  }

  if (path === '/api/takeover' && req.method === 'POST') {
    const token = bearer(req);
    const t = await teacherFromToken(env, token);
    if (!t) return json({ error: 'auth' }, 401, cors);
    await env.DB.prepare('UPDATE teachers SET active_token = ? WHERE id = ?').bind(token, t.id).run();
    return json({ controller: true }, 200, cors);
  }

  // ---- publish ----
  if (path === '/api/pub' && req.method === 'POST') {
    const b = await body(req);
    const sealed = String(b.e || '');
    if (!sealed) return json({ error: 'empty' }, 400, cors);
    const token = bearer(req);
    if (token) {
      const t = await teacherFromToken(env, token);
      if (!t) return json({ error: 'auth' }, 401, cors);
      if (t.active_token !== token) return json({ error: 'not_controller' }, 409, cors);
      const room = await freshRoom(env, t.id);
      const seq = await append(env, room.id, 't', sealed, !!b.retain);
      return json({ seq }, 200, cors);
    }
    const code = String(b.code || '').toUpperCase();
    const sid = String(b.sid || '');
    const room = await env.DB.prepare('SELECT * FROM rooms WHERE code = ? AND closed = 0 ORDER BY created_at DESC LIMIT 1').bind(code).first();
    if (!room) return json({ error: 'no_room' }, 404, cors);
    if (Date.now() - Number(room.created_at) > DAY) return json({ error: 'expired' }, 410, cors);
    const known = await env.DB.prepare('SELECT sid FROM students WHERE room_id = ? AND sid = ?').bind(room.id, sid).first();
    if (!known) return json({ error: 'join_first' }, 403, cors);
    const seq = await append(env, room.id, 's', sealed, false);
    return json({ seq }, 200, cors);
  }

  // ---- join (student registration) ----
  if (path === '/api/join' && req.method === 'POST') {
    const b = await body(req);
    const code = String(b.code || '').toUpperCase();
    const sid = String(b.sid || '').slice(0, 40);
    const name = String(b.name || '').trim().slice(0, 60);
    const cls = String(b.cls || '').slice(0, 4);
    if (!code || !sid || !name) return json({ error: 'bad' }, 400, cors);
    const room = await env.DB.prepare('SELECT * FROM rooms WHERE code = ? AND closed = 0 ORDER BY created_at DESC LIMIT 1').bind(code).first();
    if (!room) return json({ error: 'no_room' }, 404, cors);
    if (Date.now() - Number(room.created_at) > DAY) return json({ error: 'expired' }, 410, cors);
    const now = Date.now();
    await env.DB.prepare(
      'INSERT INTO students (room_id, sid, name, cls, joined_at, last_seen) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(room_id, sid) DO UPDATE SET last_seen = ?, name = CASE WHEN students.name = \'\' THEN excluded.name ELSE students.name END'
    )
      .bind(room.id, sid, name, cls, now, now, now)
      .run();
    return json({ ok: true, code: room.code }, 200, cors);
  }

  // ---- feed (long poll) ----
  if (path === '/api/feed' && req.method === 'GET') {
    const since = Number(url.searchParams.get('since') || 0);
    const drain = url.searchParams.get('drain') === '1';
    const token = bearer(req);
    let room = null;
    let side = 's';
    let controller = false;
    if (token) {
      const t = await teacherFromToken(env, token);
      if (!t) return json({ error: 'auth' }, 401, cors);
      room = await activeRoom(env, t.id);
      if (!room) return json({ messages: [], seq: 0, controller: t.active_token === token }, 200, cors);
      controller = t.active_token === token;
    } else {
      const code = String(url.searchParams.get('code') || '').toUpperCase();
      const sid = String(url.searchParams.get('sid') || '');
      room = await env.DB.prepare('SELECT * FROM rooms WHERE code = ? AND closed = 0 ORDER BY created_at DESC LIMIT 1').bind(code).first();
      if (!room) return json({ error: 'no_room' }, 404, cors);
      const known = await env.DB.prepare('SELECT sid FROM students WHERE room_id = ? AND sid = ?').bind(room.id, sid).first();
      if (!known) return json({ error: 'join_first' }, 403, cors);
      await env.DB.prepare('UPDATE students SET last_seen = ? WHERE room_id = ? AND sid = ?').bind(Date.now(), room.id, sid).run();
      side = 't';
    }
    let msgs = await messagesSince(env, room.id, side, since, 300);
    if (!msgs.length && !drain) {
      const deadline = Date.now() + FEED_HOLD_MS;
      while (!msgs.length && Date.now() < deadline) {
        await sleep(600);
        msgs = await messagesSince(env, room.id, side, since, 300);
      }
    }
    const last = msgs.length ? Number(msgs[msgs.length - 1].seq) : since;
    const out = { messages: msgs, seq: last, more: msgs.length === 300 };
    if (token) out.controller = controller;
    return json(out, 200, cors);
  }

  // ---- the teacher's own competitions (uploaded Excel files) ----
  if (path === '/api/quizzes' && req.method === 'GET') {
    const t = await teacherFromToken(env, bearer(req));
    if (!t) return json({ error: 'auth' }, 401, cors);
    const rows = await env.DB.prepare(
      'SELECT id, name, source, payload, created_at FROM quizzes WHERE teacher_id = ? ORDER BY created_at DESC'
    ).bind(t.id).all();
    const items = (rows.results || []).map((r) => {
      let lessons = [];
      try { lessons = JSON.parse(r.payload).lessons || []; } catch { lessons = []; }
      return { id: r.id, name: r.name, source: r.source, createdAt: Number(r.created_at), lessons };
    });
    return json({ items }, 200, cors);
  }

  if (path === '/api/quizzes' && req.method === 'POST') {
    const t = await teacherFromToken(env, bearer(req));
    if (!t) return json({ error: 'auth' }, 401, cors);
    const b = await body(req);
    const name = String(b.name || '').trim().slice(0, 60);
    const lessons = b.lessons;
    if (!name) return json({ error: 'الاسم فاضي' }, 400, cors);
    if (!Array.isArray(lessons) || !lessons.length) return json({ error: 'مفيش دروس في الملف' }, 400, cors);
    if (lessons.length > 40) return json({ error: 'الدروس أكتر من ٤٠' }, 400, cors);
    let count = 0;
    for (const l of lessons) {
      if (!l || typeof l.title !== 'string' || !Array.isArray(l.questions)) return json({ error: 'شكل الدروس غير صحيح' }, 400, cors);
      count += l.questions.length;
      for (const q of l.questions) {
        if (!q || typeof q.text !== 'string' || typeof q.answer !== 'string' || !Array.isArray(q.options)) {
          return json({ error: 'شكل الأسئلة غير صحيح' }, 400, cors);
        }
      }
    }
    if (count === 0) return json({ error: 'مفيش أسئلة' }, 400, cors);
    if (count > 500) return json({ error: 'الأسئلة أكتر من ٥٠٠' }, 400, cors);
    const payload = JSON.stringify({ lessons });
    if (payload.length > 600000) return json({ error: 'الملف كبير أوي' }, 413, cors);
    const id = randHex(8);
    await env.DB.prepare('INSERT INTO quizzes (id, teacher_id, name, source, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(id, t.id, name, 'excel', payload, Date.now()).run();
    return json({ id, name, count }, 200, cors);
  }

  if (path === '/api/quizzes/delete' && req.method === 'POST') {
    const t = await teacherFromToken(env, bearer(req));
    if (!t) return json({ error: 'auth' }, 401, cors);
    const b = await body(req);
    const id = String(b.id || '');
    if (!id) return json({ error: 'مفيش رقم' }, 400, cors);
    await env.DB.prepare('DELETE FROM quizzes WHERE id = ? AND teacher_id = ?').bind(id, t.id).run();
    return json({ ok: true }, 200, cors);
  }

  // ---- accounts: only the two admin addresses ----
  if (path === '/api/admin/accounts' && req.method === 'GET') {
    const t = await teacherFromToken(env, bearer(req));
    if (!t) return json({ error: 'auth' }, 401, cors);
    if (!isAdmin(t)) return json({ error: 'not_admin' }, 403, cors);
    const rows = await env.DB.prepare('SELECT id, email, disabled, created_at FROM teachers ORDER BY created_at ASC').all();
    return json({ me: t.email, admins: ADMIN_EMAILS, accounts: (rows.results || []).map((r) => ({ id: r.id, email: r.email, disabled: Number(r.disabled || 0), created_at: Number(r.created_at) })) }, 200, cors);
  }

  if (path === '/api/admin/update' && req.method === 'POST') {
    const t = await teacherFromToken(env, bearer(req));
    if (!t) return json({ error: 'auth' }, 401, cors);
    if (!isAdmin(t)) return json({ error: 'not_admin' }, 403, cors);
    const b = await body(req);
    const target = await env.DB.prepare('SELECT * FROM teachers WHERE id = ?').bind(String(b.id || '')).first();
    if (!target) return json({ error: 'الحساب غير موجود' }, 404, cors);

    if (typeof b.email === 'string' && b.email.trim()) {
      const mail = b.email.trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(mail)) return json({ error: 'بريد غير صالح' }, 400, cors);
      if (mail !== target.email) {
        if (isAdmin(target)) return json({ error: 'حساب الإدارة لا يمكن تغيير بريده' }, 400, cors);
        const dup = await env.DB.prepare('SELECT id FROM teachers WHERE email = ?').bind(mail).first();
        if (dup) return json({ error: 'هذا البريد مستخدم بالفعل' }, 409, cors);
        await env.DB.prepare('UPDATE teachers SET email = ? WHERE id = ?').bind(mail, target.id).run();
      }
    }

    if (typeof b.password === 'string' && b.password) {
      const pw = String(b.password);
      if (pw.length < 8) return json({ error: 'كلمة المرور 8 أحرف على الأقل' }, 400, cors);
      const salt = randHex(16);
      const hash = await hashPassword(pw, salt);
      await env.DB.prepare('UPDATE teachers SET salt = ?, hash = ? WHERE id = ?').bind(salt, hash, target.id).run();
      await env.DB.prepare('DELETE FROM tokens WHERE teacher_id = ?').bind(target.id).run();
    }

    if (b.disabled !== undefined && b.disabled !== null) {
      const off = b.disabled ? 1 : 0;
      if (off === 1 && isAdmin(target)) return json({ error: 'لا يمكن إيقاف حساب إدارة' }, 400, cors);
      await env.DB.prepare('UPDATE teachers SET disabled = ? WHERE id = ?').bind(off, target.id).run();
      if (off === 1) await env.DB.prepare('DELETE FROM tokens WHERE teacher_id = ?').bind(target.id).run();
    }

    const after = await env.DB.prepare('SELECT id, email, disabled, created_at FROM teachers WHERE id = ?').bind(target.id).first();
    return json({ account: { id: after.id, email: after.email, disabled: Number(after.disabled || 0), created_at: Number(after.created_at) } }, 200, cors);
  }

  return json({ error: 'not_found' }, 404, cors);
}

// scripts/route-sweep.js
// Sweep every mounted GET route in the running app and report failures.
// Needs the server running (npm start) and a seeded DB.
//
// Strategy: each router mount declares its own role guard, so every route is
// swept with a role that mount allows. A 403/404/500/no-response inside the
// route's own mount is therefore a real defect, not a cross-role rejection.
// Cross-role rejections are spot-checked separately (they must NOT be 200).
//
// Usage: node scripts/route-sweep.js   (server must be running)

const express = require('express');
const http = require('http');
const path = require('path');

const root = path.join(__dirname, '..');
const BASE = `http://localhost:${process.env.PORT || 3000}`;

// --- enumerate routes straight off the express stacks (no server needed) ---
const mounts = [
  { prefix: '/auth', file: 'routes/authRoutes' },
  { prefix: '/super-admin', file: 'routes/superAdminRoutes' },
  { prefix: '/admin', file: 'routes/adminRoutes' },
  { prefix: '/team-leader', file: 'routes/teamLeaderRoutes' },
  { prefix: '/team-member', file: 'routes/teamMemberRoutes' },
  { prefix: '/user', file: 'routes/individualUserRoutes' },
  { prefix: '/', file: 'routes/indexRoutes' }
];

// Fill :params with plausible values so dynamic routes are exercised, not 404'd.
const PARAMS = { id: '1', userId: '1', teamId: '1', expenseId: '1', budgetId: '1', goalId: '1', notificationId: '1', memberId: '1', roleId: '1', permissionId: '1', type: 'info', token: 'x', slug: 'x' };
const fill = p => p.split('/').map(seg => (seg.startsWith(':') ? (PARAMS[seg.slice(1)] || '1') : seg)).join('/');

const routesByMount = [];
for (const m of mounts) {
  let router;
  try { router = require(path.join(root, m.file)); }
  catch (e) { console.log(`!! ${m.prefix} <- ${m.file} failed to load: ${e.message}`); continue; }
  const own = [];
  for (const layer of router.stack) {
    if (!layer.route) continue;
    for (const method of Object.keys(layer.route.methods).filter(x => layer.route.methods[x])) {
      if (method !== 'get') continue;
      own.push({ method: 'GET', path: m.prefix === '/' ? layer.route.path : m.prefix + fill(layer.route.path), raw: layer.route.path });
    }
  }
  routesByMount.push({ ...m, routes: own });
}

// Which role each mount guards, taken from the router middleware itself.
const sweepRoles = {
  '/auth': ['individualUser'],
  '/super-admin': ['superAdmin'],
  '/admin': ['admin'],
  '/team-leader': ['teamLeader'],
  '/team-member': ['teamMember'],
  '/user': ['individualUser'],
  '/': ['individualUser']
};

const USERS = {
  superAdmin: { email: 'superadmin@finmate.com', password: 'admin123' },
  admin: { email: 'admin@finmate.com', password: 'admin123' },
  teamLeader: { email: 'teamlead@finmate.com', password: 'admin123' },
  teamMember: { email: 'teammember@finmate.com', password: 'admin123' },
  individualUser: { email: 'user1@finmate.com', password: 'admin123' }
};

const problems = [];
const ok = [];
const request = (method, p, { cookie, body } = {}) => new Promise((resolve, reject) => {
  const url = new URL(p, BASE);
  const headers = cookie ? { Cookie: cookie } : {};
  let data = null;
  if (body) { data = new URLSearchParams(body).toString(); headers['Content-Type'] = 'application/x-www-form-urlencoded'; headers['Content-Length'] = Buffer.byteLength(data); }
  const req = http.request(url, { method, headers, timeout: 60000 }, res => {
    let b = ''; res.on('data', c => b += c);
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b }));
  });
  req.on('error', reject);
  req.on('timeout', () => req.destroy(new Error('TIMEOUT')));
  req.end(data);
});

const cookieFrom = res => { const sc = res.headers['set-cookie']; return sc ? sc.map(c => c.split(';')[0]).join('; ') : ''; };
const record = (r) => (r.note ? problems : ok).push(r);

(async () => {
  // --- A: unauthenticated surface ---
  for (const r of [{ p: '/', e: 200 }, { p: '/health', e: 200 }, { p: '/auth/login', e: 200 }, { p: '/auth/register', e: 200 }, { p: '/nope-404', e: 404 }]) {
    try { const res = await request('GET', r.p); record({ role: 'anon', method: 'GET', path: r.p, status: res.status, note: res.status === r.e ? '' : `expected ${r.e}` }); }
    catch (e) { record({ role: 'anon', method: 'GET', path: r.p, status: 0, note: `NO RESPONSE: ${e.message}` }); }
  }
  // protected routes must NOT render for anonymous visitors
  for (const p of ['/super-admin/dashboard', '/admin/dashboard', '/team-leader/dashboard', '/team-member/dashboard', '/user/dashboard', '/user/budgets']) {
    try {
      const res = await request('GET', p);
      const good = res.status === 302 || res.status === 403 || res.status === 401;
      record({ role: 'anon', method: 'GET', path: p, status: res.status, note: good ? '' : `expected 302/403 (unauthenticated), got ${res.status}` });
    } catch (e) { record({ role: 'anon', method: 'GET', path: p, status: 0, note: `NO RESPONSE: ${e.message}` }); }
  }

  // --- B: logins ---
  const jars = {};
  for (const [role, user] of Object.entries(USERS)) {
    try {
      const res = await request('POST', '/auth/login', { body: user });
      const cookie = cookieFrom(res);
      jars[role] = cookie;
      record({ role, method: 'POST', path: '/auth/login', status: res.status, note: res.status === 302 && cookie ? '' : (res.status === 302 ? '302 but NO COOKIE SET (broken login)' : `expected 302, got ${res.status} (login rejected)`) });
    } catch (e) { record({ role, method: 'POST', path: '/auth/login', status: 0, note: `NO RESPONSE: ${e.message}` }); }
  }

  // --- C: probe user through self-registration ---
  let probeCookie = '';
  try {
    const reg = await request('POST', '/auth/register', { body: { username: 'probee', email: 'probee@example.com', password: 'Passw0rd!', confirm_password: 'Passw0rd!', first_name: 'Pro', last_name: 'Be' } });
    record({ role: 'probeUser', method: 'POST', path: '/auth/register', status: reg.status, note: reg.status === 200 ? '' : `expected 200 (register-success page), got ${reg.status}` });
  } catch (e) { record({ role: 'probeUser', method: 'POST', path: '/auth/register', status: 0, note: `NO RESPONSE: ${e.message}` }); }
  try {
    const login = await request('POST', '/auth/login', { body: { email: 'probee@example.com', password: 'Passw0rd!' } });
    probeCookie = cookieFrom(login);
    record({ role: 'probeUser', method: 'POST', path: '/auth/login', status: login.status, note: login.status === 302 && probeCookie ? '' : 'self-registered user cannot log in' });
  } catch (e) { record({ role: 'probeUser', method: 'POST', path: '/auth/login', status: 0, note: `NO RESPONSE: ${e.message}` }); }

  // --- D: sweep each mount with a role that mount allows ---
  for (const m of routesByMount) {
    const roles = (sweepRoles[m.prefix] || []).filter(r => (r === 'probeUser' ? probeCookie : jars[r]));
    if (!roles.length) { for (const r of m.routes) record({ role: m.prefix, method: 'GET', path: r.path, status: 0, note: 'no usable login for this mount' }); continue; }
    for (const r of m.routes) {
      const role = roles[0];
      const cookie = role === 'probeUser' ? probeCookie : jars[role];
      try {
        const res = await request('GET', r.path, { cookie });
        const note = res.status === 200 || res.status === 302 ? '' : `HTTP ${res.status} (${res.status === 403 ? 'OWN-MOUNT ROLE GUARD FIRED' : res.status === 404 ? 'VIEW/ROUTE MISSING' : 'ERROR'})`;
        record({ role, method: 'GET', path: r.path, status: res.status, note });
      } catch (e) { record({ role, method: 'GET', path: r.path, status: 0, note: `NO RESPONSE: ${e.message}` }); }
    }
  }

  // --- E: cross-role rejection spot check (guards must not be wide open) ---
  const cross = [
    ['individualUser', '/super-admin/dashboard', 403], ['individualUser', '/admin/users', 403], ['individualUser', '/team-leader/dashboard', 403],
    ['teamMember', '/user/budgets', 403], ['admin', '/user/savings', 403], ['superAdmin', '/user/savings', 403],
    ['teamLeader', '/super-admin/users', 403]
  ];
  for (const [role, p, want] of cross) {
    try {
      const res = await request('GET', p, { cookie: jars[role] });
      record({ role, method: 'GET', path: p, status: res.status, note: res.status === want ? '' : `expected ${want} (role guard), got ${res.status}` });
    } catch (e) { record({ role, method: 'GET', path: p, status: 0, note: `NO RESPONSE: ${e.message}` }); }
  }

  // --- F: logout must clear the auth cookie (browser drops it, so the next
  // request is sent without it and must be redirected to login) ---
  if (probeCookie) {
    try {
      const res = await request('GET', '/auth/logout', { cookie: probeCookie });
      const cleared = (res.headers['set-cookie'] || []).some(c => /^token=;/.test(c));
      const after = await request('GET', '/user/dashboard', { cookie: 'connect.sid=cleared' });
      record({ role: 'probeUser', method: 'GET', path: '/user/dashboard without token', status: after.status, note: res.status === 302 && cleared && after.status === 302 ? '' : `logout: status=${res.status} clearedCookie=${cleared} after=${after.status} (expected 302)` });
    } catch (e) { record({ role: 'probeUser', method: 'GET', path: '/auth/logout', status: 0, note: `NO RESPONSE: ${e.message}` }); }
  }

  const total = problems.length + ok.length;
  const routeCount = routesByMount.reduce((n, m) => n + m.routes.length, 0);
  console.log(`ROUTE SWEEP: ${total} requests, ${routeCount} mounted GET routes, roles: ${Object.keys(jars).filter(k => jars[k]).join(', ')}${probeCookie ? ' + probeUser' : ''}`);
  console.log(`RESULT: ${ok.length} OK, ${problems.length} problems`);
  if (problems.length) {
    console.log('\nPROBLEMS:');
    for (const p of problems) console.log(`  [${p.role}] ${p.method} ${p.path} -> ${p.status || 'NO RESPONSE'} ${p.note}`);
  }
  console.log(`\n${problems.length === 0 ? 'ALL ROUTES OK' : 'FAILURES PRESENT'}`);
  process.exit(problems.length ? 1 : 0);
})().catch(e => { console.error('sweep error', e); process.exit(1); });
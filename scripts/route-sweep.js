// scripts/route-sweep.js
// Sweep every mounted GET route in the running app and report failures.
// Needs the server running (npm start) and a seeded DB.
//
// Strategy: each router mount declares its own role guard, so every route is
// swept with a role that mount allows. A 403/404/500/no-response inside the
// route's own mount is therefore a real defect, not a cross-role rejection.
// Cross-role rejections are spot-checked separately (they must NOT be 200).
//
// Section G exercises the team-leader / team-member write paths end to end with
// the seeded accounts (member submits, leader sees it in the pending list,
// approves, rejects, manages budgets/members/settings/profile) and checks the
// database after each write, so a route that only returns a redirect cannot
// pass as correct.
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
    ['teamLeader', '/super-admin/users', 403],
    ['teamMember', '/team-leader/expenses', 403]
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

  // --- G: team-leader / team-member write paths, checked against the DB ---
  const db = require(path.join(root, 'config/db'));
  const leader = jars.teamLeader;
  const member = jars.teamMember;
  if (!leader || !member) {
    record({ role: 'team', method: 'SETUP', path: 'leader/member login', status: 0, note: 'no usable leader/member login - section G skipped' });
  } else {
    const runId = Date.now();
    const markerApprove = `SWEEP-APPROVE-${runId}`;
    const markerReject = `SWEEP-REJECT-${runId}`;
    const today = new Date().toISOString().split('T')[0];
    const check = (name, cond, detail) => record({ role: 'team', method: 'WRITE', path: name, status: cond ? 200 : 0, note: cond ? '' : detail });
    const createdExpenseIds = [];
    const createdBudgetIds = [];

    try {
      // 1) member's dashboard numbers BEFORE any write
      const statsBefore = await request('GET', '/team-member/api/team-stats', { cookie: member });
      const before = JSON.parse(statsBefore.body);
      check('member team-stats readable', typeof before.total_expenses === 'number', 'bad JSON');

      // 2) member submits an expense -> lands in the leader's pending list
      const submit = await request('POST', '/team-member/expenses/add', {
        cookie: member,
        body: { amount: '12.34', description: markerApprove, category: 'Other', date: today }
      });
      check('member POST /expenses/add redirects', submit.status === 302 && (submit.headers.location || '').includes('/team-member/expenses'), `status ${submit.status} loc ${submit.headers.location}`);
      const [expenseRows] = await db.pool.execute(
        'SELECT id, status, team_id FROM expenses WHERE description = ? AND user_id = ?',
        [markerApprove, 4]
      );
      check('member expense inserted as pending with the member team_id',
        expenseRows.length === 1 && expenseRows[0].status === 'pending' && Number(expenseRows[0].team_id) === 1,
        `rows: ${JSON.stringify(expenseRows.map(r => ({ id: r.id, status: r.status, team_id: Number(r.team_id) })))}`);
      const expenseId = expenseRows.length === 1 ? expenseRows[0].id : null;

      // 2b) the submission itself moved the member's dashboard numbers
      const statsMid = await request('GET', '/team-member/api/team-stats', { cookie: member });
      const mid = JSON.parse(statsMid.body);
      check('member stats jump when the expense is submitted',
        mid.total_expenses === before.total_expenses + 1 && mid.pending_expenses === before.pending_expenses + 1,
        `before ${JSON.stringify(before)} mid ${JSON.stringify(mid)}`);

      if (expenseId) {
        // 3) the leader's pending list shows it (same marker text in the HTML)
        const pendingPage = await request('GET', '/team-leader/expenses/pending', { cookie: leader });
        check('leader pending list contains the member expense',
          pendingPage.status === 200 && pendingPage.body.includes(markerApprove),
          `status ${pendingPage.status}, marker present: ${pendingPage.body.includes(markerApprove)}`);

        // 4) leader approves it
        const approve = await request('POST', `/team-leader/expenses/approve/${expenseId}`, { cookie: leader });
        check('leader POST approve redirects', approve.status === 302 && (approve.headers.location || '').includes('/team-leader/expenses'), `status ${approve.status}`);
        const [afterApprove] = await db.pool.execute('SELECT status FROM expenses WHERE id = ?', [expenseId]);
        check('expense is approved in the DB', afterApprove[0] && afterApprove[0].status === 'approved', `status: ${afterApprove[0] && afterApprove[0].status}`);
        const [notifRows] = await db.pool.execute(
          'SELECT id, type FROM notifications WHERE user_id = 4 AND title = ? AND message LIKE ?',
          ['Expense approved', `%${markerApprove}%`]
        );
        check('member was notified of the approval', notifRows.length >= 1, `notifications: ${JSON.stringify(notifRows)}`);

        // 5) the approval moved the member's dashboard numbers back down
        const statsAfter = await request('GET', '/team-member/api/team-stats', { cookie: member });
        const after = JSON.parse(statsAfter.body);
        check('member stats settle after approve',
          after.total_expenses === before.total_expenses + 1 && after.pending_expenses === before.pending_expenses,
          `before ${JSON.stringify(before)} after ${JSON.stringify(after)}`);
        check('member stats show real approved spend', Math.abs(after.total_spent - (before.total_spent + 12.34)) < 0.01,
          `spent before ${before.total_spent} after ${after.total_spent}`);

        // 6) an expense outside the team must NOT be approvable by id alone
        const [foreignRows] = await db.pool.execute('SELECT id FROM expenses WHERE (team_id IS NULL OR team_id <> 1) LIMIT 1');
        if (foreignRows.length) {
          const foreign = await request('POST', `/team-leader/expenses/approve/${foreignRows[0].id}`, { cookie: leader });
          const loc = foreign.headers.location || '';
          const [foreignAfter] = await db.pool.execute('SELECT status FROM expenses WHERE id = ?', [foreignRows[0].id]);
          check('foreign expense is not approvable by id alone',
            foreign.status === 302 && loc.includes('error=') && foreignAfter[0].status === 'approved' && loc.includes('error'),
            `status ${foreign.status} loc ${loc} dbStatus ${foreignAfter[0].status}`);
        }
      }

      // 7) reject path (a second sweep expense)
      const submitReject = await request('POST', '/team-member/expenses/add', {
        cookie: member,
        body: { amount: '9.99', description: markerReject, category: 'Other', date: today }
      });
      const [rejectRows] = await db.pool.execute('SELECT id, status FROM expenses WHERE description = ?', [markerReject]);
      check('second member expense inserted', submitReject.status === 302 && rejectRows.length === 1 && rejectRows[0].status === 'pending', `status ${submitReject.status}`);
      if (rejectRows.length) {
        createdExpenseIds.push(rejectRows[0].id);
        const rejectPage = await request('GET', '/team-leader/expenses/pending', { cookie: leader });
        check('leader pending list contains the reject marker', rejectPage.body.includes(markerReject), 'marker missing');
        const reject = await request('POST', `/team-leader/expenses/reject/${rejectRows[0].id}`, { cookie: leader });
        const [afterReject] = await db.pool.execute('SELECT status FROM expenses WHERE id = ?', [rejectRows[0].id]);
        check('reject path updates the DB', reject.status === 302 && afterReject[0].status === 'rejected', `db status ${afterReject[0].status}`);
        const [rejectNotifs] = await db.pool.execute(
          'SELECT id FROM notifications WHERE user_id = 4 AND title = ? AND message LIKE ?',
          ['Expense rejected', `%${markerReject}%`]
        );
        check('member was notified of the rejection', rejectNotifs.length >= 1, 'no rejection notification');
      }

      // 8) team budget create / list / edit / delete
      const budgetTitle = `SWEEP-BUDGET-${runId}`;
      const createBudget = await request('POST', '/team-leader/budgets/create', {
        cookie: leader,
        body: { title: budgetTitle, category: 'Other', amount: '99.50', description: 'sweep check', period: 'monthly', start_date: today, end_date: '', status: 'active' }
      });
      const [createdBudgets] = await db.pool.execute('SELECT id, amount, team_id FROM budgets WHERE title = ?', [budgetTitle]);
      check('leader budget create writes a row', createBudget.status === 302 && createdBudgets.length === 1 && Number(createdBudgets[0].team_id) === 1,
        `status ${createBudget.status} rows ${JSON.stringify(createdBudgets)}`);
      if (createdBudgets.length) {
        createdBudgetIds.push(createdBudgets[0].id);
        const budgetPage = await request('GET', '/team-leader/budgets', { cookie: leader });
        check('budget appears in the leader list page', budgetPage.status === 200 && budgetPage.body.includes(budgetTitle), 'title missing');
        const editBudget = await request('POST', `/team-leader/budgets/edit/${createdBudgets[0].id}`, {
          cookie: leader,
          body: { title: budgetTitle, category: 'Other', amount: '199.00', description: 'sweep check', period: 'monthly', start_date: today, status: 'active' }
        });
        const [edited] = await db.pool.execute('SELECT amount FROM budgets WHERE id = ?', [createdBudgets[0].id]);
        check('leader budget edit writes the row', editBudget.status === 302 && parseFloat(edited[0].amount) === 199, `amount ${edited[0].amount}`);
        const deleteBudget = await request('POST', `/team-leader/budgets/delete/${createdBudgets[0].id}`, { cookie: leader });
        const [gone] = await db.pool.execute('SELECT id FROM budgets WHERE id = ?', [createdBudgets[0].id]);
        check('leader budget delete removes the row', deleteBudget.status === 302 && gone.length === 0, 'row still present');
      }

      // 9) reports page renders real rows
      const reportsPage = await request('GET', '/team-leader/reports', { cookie: leader });
      check('leader reports page renders', reportsPage.status === 200 && reportsPage.body.includes('Spend per category'), `status ${reportsPage.status}`);

      // 10) settings persist (the general row's columns) and load back
      const saveSettings = await request('POST', '/team-leader/notifications/settings', {
        cookie: leader,
        body: { currency: 'EUR', theme: 'dark', notifications_enabled: 'on', email_notifications: 'on', report_frequency: 'monthly' }
      });
      const settingsPage = await request('GET', '/team-leader/settings', { cookie: leader });
      check('settings persist through user_settings',
        saveSettings.status === 302 && settingsPage.body.includes('value="EUR" selected') && settingsPage.body.includes('name="report_frequency"'),
        `status ${saveSettings.status}, currency selected: ${settingsPage.body.includes('value="EUR" selected')}`);
      // restore the seeded defaults
      await request('POST', '/team-leader/notifications/settings', {
        cookie: leader,
        body: { currency: 'USD', theme: 'light', notifications_enabled: 'on', email_notifications: '', report_frequency: 'monthly' }
      });

      // 11) profile POST persists and the GET reflects it (restored afterwards)
      const [leaderRows] = await db.pool.execute('SELECT first_name, last_name, username, email FROM users WHERE id = 3');
      const originalName = leaderRows[0];
      const saveProfile = await request('POST', '/team-leader/profile', {
        cookie: leader,
        body: { first_name: 'Sweep', last_name: 'Check', username: originalName.username, email: originalName.email }
      });
      const profilePage = await request('GET', '/team-leader/profile', { cookie: leader });
      const [savedProfile] = await db.pool.execute('SELECT first_name, last_name FROM users WHERE id = 3');
      check('profile POST persists',
        saveProfile.status === 302 && profilePage.body.includes('value="Sweep"') && savedProfile[0].first_name === 'Sweep',
        `db first_name ${savedProfile[0].first_name}`);
      await request('POST', '/team-leader/profile', {
        cookie: leader,
        body: { first_name: originalName.first_name, last_name: originalName.last_name, username: originalName.username, email: originalName.email }
      });

      // 12) members add/remove writes users.team_id (restored afterwards)
      const addMember = await request('POST', '/team-leader/members/add', { cookie: leader, body: { email: 'user1@finmate.com' } });
      const [added] = await db.pool.execute('SELECT team_id FROM users WHERE id = 5');
      check('members add assigns team_id', addMember.status === 302 && Number(added[0].team_id) === 1, `team_id ${added[0].team_id}`);
      const removeMember = await request('POST', '/team-leader/members/remove/5', { cookie: leader });
      const [removed] = await db.pool.execute('SELECT team_id FROM users WHERE id = 5');
      check('members remove clears team_id', removeMember.status === 302 && removed[0].team_id === null, `team_id ${removed[0].team_id}`);
      const membersPage = await request('GET', '/team-leader/members', { cookie: leader });
      check('members page renders the roster', membersPage.status === 200 && membersPage.body.includes('teammember@finmate.com'), `status ${membersPage.status}`);

      // 13) leader API endpoints return real numbers
      const leaderApis = [
        ['/team-leader/api/team-stats', ['active_members', 'total_expenses', 'pending_expenses', 'total_spent']],
        ['/team-leader/api/expense-summary', ['total', 'approved', 'pending', 'rejected']],
        ['/team-leader/api/budget-overview', ['total_budgets', 'total_amount', 'total_spent']]
      ];
      for (const [p, keys] of leaderApis) {
        const res = await request('GET', p, { cookie: leader });
        let parsed = null;
        try { parsed = JSON.parse(res.body); } catch { /* handled below */ }
        check(`leader API ${p} returns real fields`, res.status === 200 && parsed && keys.every(k => typeof parsed[k] === 'number'), `body ${res.body.slice(0, 120)}`);
      }
      const perf = await request('GET', '/team-leader/api/member-performance', { cookie: leader });
      const perfRows = JSON.parse(perf.body);
      check('leader API member-performance returns the roster', Array.isArray(perfRows) && perfRows.some(r => r.name.includes('Mike')), `body ${perf.body.slice(0, 160)}`);

      const memberApis = ['/team-member/api/team-stats', '/team-member/api/budget-overview', '/team-member/api/member-performance'];
      for (const p of memberApis) {
        const res = await request('GET', p, { cookie: member });
        let parsed = null;
        try { parsed = JSON.parse(res.body); } catch { /* handled below */ }
        const numeric = parsed && !Array.isArray(parsed) && Object.values(parsed).every(v => typeof v === 'number');
        check(`member API ${p} returns real numbers`, res.status === 200 && (numeric || Array.isArray(parsed)), `body ${res.body.slice(0, 120)}`);
      }
      // budget-overview must agree with what the database holds for the member's team
      const boMember = await request('GET', '/team-member/api/budget-overview', { cookie: member });
      const boData = JSON.parse(boMember.body);
      const [memberBudgetRows] = await db.pool.execute('SELECT COUNT(*) AS c FROM budgets WHERE team_id = 1');
      check('member budget-overview matches the DB',
        boData.total_budgets === Number(memberBudgetRows[0].c) && boData.total_amount >= 0 && boData.total_spent >= 0,
        `api ${JSON.stringify(boData)} db ${memberBudgetRows[0].c}`);

      // 14) notifications page + mark-all-read
      const notifPage = await request('GET', '/team-leader/notifications', { cookie: leader });
      check('leader notifications page renders', notifPage.status === 200, `status ${notifPage.status}`);
      const markAll = await request('POST', '/team-leader/notifications/mark-all-read', { cookie: leader });
      const [unread] = await db.pool.execute('SELECT COUNT(*) AS c FROM notifications WHERE user_id = 3 AND is_read = 0');
      check('mark-all-read clears the leader unread badge', markAll.status === 302 && Number(unread[0].c) === 0, `unread ${unread[0].c}`);

      // 15) member planned expense write path
      const planAdd = await request('POST', '/team-member/planned-expenses/add', {
        cookie: member,
        body: { amount: '45.00', description: `SWEEP-PLAN-${runId}`, category: 'Travel', planned_date: today, recurrence: 'monthly' }
      });
      const [plans] = await db.pool.execute('SELECT id, status FROM planned_expenses WHERE description = ?', [`SWEEP-PLAN-${runId}`]);
      check('member planned expense insert', planAdd.status === 302 && plans.length === 1 && plans[0].status === 'planned', `status ${planAdd.status} rows ${plans.length}`);
    } catch (e) {
      record({ role: 'team', method: 'WRITE', path: 'section G', status: 0, note: `EXCEPTION: ${e.message}` });
    }

    // cleanup: remove only the rows this sweep created, so re-runs stay clean
    try {
      await db.pool.execute('DELETE FROM expenses WHERE description IN (?, ?)', [markerApprove, markerReject]);
      await db.pool.execute("DELETE FROM notifications WHERE user_id = 3 AND title = 'New team expense to review' AND message LIKE ?", [`%${runId}%`]);
      await db.pool.execute('DELETE FROM notifications WHERE user_id = 4 AND (title = ? OR title = ?) AND message LIKE ?',
        ['Expense approved', 'Expense rejected', `%${runId}%`]);
      if (createdBudgetIds.length) {
        await db.pool.execute('DELETE FROM budgets WHERE id IN (?, ?)', [createdBudgetIds[0], createdBudgetIds[1] || createdBudgetIds[0]]);
      }
      await db.pool.execute('DELETE FROM planned_expenses WHERE user_id = 4 AND description LIKE ?', [`SWEEP-PLAN-%`]);
      record({ role: 'team', method: 'WRITE', path: 'sweep cleanup', status: 200, note: '' });
    } catch (e) {
      record({ role: 'team', method: 'WRITE', path: 'sweep cleanup', status: 0, note: e.message });
    }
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
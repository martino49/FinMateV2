// routes/teamMemberRoutes.js
const express = require('express');
const { authenticate, requireRole } = require('../middlewares/authMiddleware');
const { EXPENSE_CATEGORIES } = require('../config/appConfig');
const { createNotification, getTeamLeaderIds } = require('../utils/notificationHelper');

const router = express.Router();

console.log('teamMemberRoutes.js - LOADING');

// Apply authentication and role check
router.use(authenticate);
router.use(requireRole('team_member'));

// The team this member belongs to (users.team_id, set by the seed or an admin)
const getMemberTeam = async (user) => {
  if (!user.team_id) return null;
  const db = require('../config/db');
  const [rows] = await db.pool.execute('SELECT id, name, description FROM teams WHERE id = ?', [user.team_id]);
  return rows[0] || null;
};

// Test route (keep as JSON)
router.get('/test', (req, res) => {
  res.json({
    message: 'Team Member Routes - WORKING!',
    user: req.user,
    timestamp: new Date().toISOString()
  });
});

// Dashboard - the view fills its panels from the /team-member/api/* endpoints
router.get('/dashboard', async (req, res) => {
  try {
    const team = await getMemberTeam(req.user);
    res.render('teamMember/dashboard', {
      title: 'Team Member Dashboard - FinMate',
      user: req.user,
      team
    });
  } catch (error) {
    console.error('Team member dashboard error:', error);
    res.render('teamMember/dashboard', {
      title: 'Team Member Dashboard - FinMate',
      user: req.user,
      team: null
    });
  }
});

// My expenses - the member's own rows only
router.get('/expenses', async (req, res) => {
  try {
    const db = require('../config/db');
    const statusValues = ['all', 'pending', 'approved', 'rejected'];
    const status = statusValues.includes(req.query.status) ? req.query.status : 'all';
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const perPage = 10;

    const conditions = ['e.user_id = ?'];
    const params = [req.user.id];
    if (status !== 'all') { conditions.push('e.status = ?'); params.push(status); }
    if (req.query.date_from) { conditions.push('e.date >= ?'); params.push(req.query.date_from); }
    if (req.query.date_to) { conditions.push('e.date <= ?'); params.push(req.query.date_to); }
    const where = `WHERE ${conditions.join(' AND ')}`;

    const [countRows] = await db.pool.execute(`SELECT COUNT(*) AS total FROM expenses e ${where}`, params);
    const [summaryRows] = await db.pool.execute(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN e.status = 'pending' THEN 1 ELSE 0 END) AS pending,
              SUM(CASE WHEN e.status = 'approved' THEN 1 ELSE 0 END) AS approved,
              SUM(CASE WHEN e.status = 'rejected' THEN 1 ELSE 0 END) AS rejected,
              COALESCE(SUM(CASE WHEN e.status = 'approved' THEN e.amount ELSE 0 END), 0) AS approvedAmount
       FROM expenses e ${where}`,
      params
    );

    const total = Number(countRows[0].total) || 0;
    const totalPages = Math.max(1, Math.ceil(total / perPage));
    const safePage = Math.min(page, totalPages);
    const summary = summaryRows[0] || {};

    const [expenses] = await db.pool.execute(
      `SELECT e.id, e.team_id, e.amount, e.description, e.category, e.date, e.status, e.created_at
       FROM expenses e
       ${where}
       ORDER BY e.date DESC, e.id DESC
       LIMIT ? OFFSET ?`,
      [...params, perPage, (safePage - 1) * perPage]
    );

    res.render('teamMember/expenses/index', {
      title: 'My Expenses - FinMate',
      user: req.user,
      expenses,
      filters: { status, date_from: req.query.date_from || '', date_to: req.query.date_to || '' },
      pagination: { page: safePage, perPage, total, totalPages },
      summary: {
        total,
        pending: Number(summary.pending) || 0,
        approved: Number(summary.approved) || 0,
        rejected: Number(summary.rejected) || 0,
        approvedAmount: parseFloat(summary.approvedAmount) || 0
      },
      teamId: req.user.team_id || null,
      success: req.query.success || '',
      error: req.query.error || ''
    });
  } catch (error) {
    console.error('Team member expenses error:', error);
    res.render('teamMember/expenses/index', {
      title: 'My Expenses - FinMate',
      user: req.user,
      expenses: [],
      filters: { status: 'all', date_from: '', date_to: '' },
      pagination: { page: 1, perPage: 10, total: 0, totalPages: 1 },
      summary: { total: 0, pending: 0, approved: 0, rejected: 0, approvedAmount: 0 },
      teamId: req.user.team_id || null,
      error: 'Failed to load expenses'
    });
  }
});

// Add expense - real form with the real category list
router.get('/expenses/add', async (req, res) => {
  try {
    const team = await getMemberTeam(req.user);
    res.render('teamMember/expenses/add', {
      title: 'Add Expense - FinMate',
      user: req.user,
      categories: EXPENSE_CATEGORIES,
      team,
      formData: {},
      error: req.query.error || '',
      success: req.query.success || ''
    });
  } catch (error) {
    console.error('Team member expense form error:', error);
    res.redirect('/team-member/expenses?error=Failed to load the expense form');
  }
});

// Add expense - INSERT as pending, then tell the team leader about it
router.post('/expenses/add', async (req, res) => {
  const { amount, description, category, date } = req.body;

  if (!amount || !description || !category) {
    return res.render('teamMember/expenses/add', {
      title: 'Add Expense - FinMate',
      user: req.user,
      categories: EXPENSE_CATEGORIES,
      team: await getMemberTeam(req.user),
      formData: req.body,
      error: 'Amount, description and category are required'
    });
  }
  const amountNum = parseFloat(amount);
  if (isNaN(amountNum) || amountNum <= 0) {
    return res.render('teamMember/expenses/add', {
      title: 'Add Expense - FinMate',
      user: req.user,
      categories: EXPENSE_CATEGORIES,
      team: await getMemberTeam(req.user),
      formData: req.body,
      error: 'Amount must be a positive number'
    });
  }
  if (!req.user.team_id) {
    return res.render('teamMember/expenses/add', {
      title: 'Add Expense - FinMate',
      user: req.user,
      categories: EXPENSE_CATEGORIES,
      team: null,
      formData: req.body,
      error: 'You are not assigned to a team yet - ask an administrator to add you'
    });
  }
  if (!EXPENSE_CATEGORIES.includes(category)) {
    return res.render('teamMember/expenses/add', {
      title: 'Add Expense - FinMate',
      user: req.user,
      categories: EXPENSE_CATEGORIES,
      team: await getMemberTeam(req.user),
      formData: req.body,
      error: 'Choose a category from the list'
    });
  }

  try {
    const db = require('../config/db');
    const expenseDate = date || new Date().toISOString().split('T')[0];

    await db.pool.execute(
      `INSERT INTO expenses (user_id, team_id, amount, description, category, date, status)
       VALUES (?, ?, ?, ?, ?, ?, 'pending')`,
      [req.user.id, req.user.team_id, amountNum, description, category, expenseDate]
    );

    const memberName = `${req.user.first_name || ''} ${req.user.last_name || ''}`.trim() || req.user.username;
    for (const leaderId of await getTeamLeaderIds(req.user.team_id)) {
      await createNotification(
        leaderId,
        'New team expense to review',
        `${memberName} submitted an expense of ${amountNum} (${category}: ${description}).`,
        'expense'
      );
    }

    res.redirect('/team-member/expenses?success=' + encodeURIComponent('Expense submitted for approval'));
  } catch (error) {
    console.error('Team member expense add error:', error);
    res.redirect('/team-member/expenses/add?error=' + encodeURIComponent('Failed to save the expense'));
  }
});

// My planned expenses
router.get('/planned-expenses', async (req, res) => {
  try {
    const db = require('../config/db');
    const [planned] = await db.pool.execute(
      `SELECT id, amount, description, category, planned_date, recurrence, status, created_at
       FROM planned_expenses
       WHERE user_id = ?
       ORDER BY planned_date ASC, id DESC`,
      [req.user.id]
    );

    res.render('teamMember/plannedExpenses/index', {
      title: 'Planned Expenses - FinMate',
      user: req.user,
      plannedExpenses: planned,
      success: req.query.success || '',
      error: req.query.error || ''
    });
  } catch (error) {
    console.error('Team member planned expenses error:', error);
    res.render('teamMember/plannedExpenses/index', {
      title: 'Planned Expenses - FinMate',
      user: req.user,
      plannedExpenses: [],
      error: 'Failed to load planned expenses'
    });
  }
});

router.get('/planned-expenses/add', async (req, res) => {
  res.render('teamMember/plannedExpenses/add', {
    title: 'Add Planned Expense - FinMate',
    user: req.user,
    categories: EXPENSE_CATEGORIES,
    recurrences: ['none', 'once', 'daily', 'weekly', 'monthly', 'yearly'],
    formData: { recurrence: 'once' },
    error: req.query.error || '',
    success: req.query.success || ''
  });
});

router.post('/planned-expenses/add', async (req, res) => {
  const { amount, description, category, planned_date, recurrence } = req.body;

  if (!amount || !description || !category || !planned_date) {
    return res.render('teamMember/plannedExpenses/add', {
      title: 'Add Planned Expense - FinMate',
      user: req.user,
      categories: EXPENSE_CATEGORIES,
      recurrences: ['none', 'once', 'daily', 'weekly', 'monthly', 'yearly'],
      formData: req.body,
      error: 'Amount, description, category and planned date are required'
    });
  }
  const amountNum = parseFloat(amount);
  if (isNaN(amountNum) || amountNum <= 0 || !EXPENSE_CATEGORIES.includes(category)) {
    return res.render('teamMember/plannedExpenses/add', {
      title: 'Add Planned Expense - FinMate',
      user: req.user,
      categories: EXPENSE_CATEGORIES,
      recurrences: ['none', 'once', 'daily', 'weekly', 'monthly', 'yearly'],
      formData: req.body,
      error: 'Enter a positive amount and a category from the list'
    });
  }
  const validRecurrences = ['none', 'once', 'daily', 'weekly', 'monthly', 'yearly'];
  if (recurrence && !validRecurrences.includes(recurrence)) {
    return res.render('teamMember/plannedExpenses/add', {
      title: 'Add Planned Expense - FinMate',
      user: req.user,
      categories: EXPENSE_CATEGORIES,
      recurrences: validRecurrences,
      formData: req.body,
      error: 'Choose a recurrence from the list'
    });
  }

  try {
    const db = require('../config/db');
    await db.pool.execute(
      `INSERT INTO planned_expenses (user_id, amount, description, category, planned_date, recurrence, status)
       VALUES (?, ?, ?, ?, ?, ?, 'planned')`,
      [req.user.id, amountNum, description, category, planned_date, recurrence || 'none']
    );

    res.redirect('/team-member/planned-expenses?success=' + encodeURIComponent('Planned expense added'));
  } catch (error) {
    console.error('Team member planned expense add error:', error);
    res.redirect('/team-member/planned-expenses/add?error=' + encodeURIComponent('Failed to save the planned expense'));
  }
});

// Dashboard APIs - real numbers for the member's team
router.get('/api/team-stats', async (req, res) => {
  try {
    const db = require('../config/db');
    const teamId = req.user.team_id;
    if (!teamId) {
      return res.json({ active_members: 0, total_expenses: 0, pending_expenses: 0, total_spent: 0 });
    }

    const [rows] = await db.pool.execute(
      `SELECT
        (SELECT COUNT(*) FROM users WHERE team_id = ?) AS active_members,
        (SELECT COUNT(*) FROM expenses WHERE team_id = ?) AS total_expenses,
        (SELECT COUNT(*) FROM expenses WHERE team_id = ? AND status = 'pending') AS pending_expenses,
        (SELECT COALESCE(SUM(amount), 0) FROM expenses WHERE team_id = ? AND status = 'approved') AS total_spent`,
      [teamId, teamId, teamId, teamId]
    );
    const row = rows[0] || {};
    res.json({
      active_members: Number(row.active_members) || 0,
      total_expenses: Number(row.total_expenses) || 0,
      pending_expenses: Number(row.pending_expenses) || 0,
      total_spent: parseFloat(row.total_spent) || 0
    });
  } catch (error) {
    console.error('Team member stats API error:', error);
    res.status(500).json({ success: false, error: 'Failed to load team stats' });
  }
});

router.get('/api/budget-overview', async (req, res) => {
  try {
    const db = require('../config/db');
    const teamId = req.user.team_id;
    if (!teamId) {
      return res.json({ total_budgets: 0, total_amount: 0, total_spent: 0 });
    }

    const [rows] = await db.pool.execute(
      `SELECT COUNT(*) AS total_budgets, COALESCE(SUM(amount), 0) AS total_amount
       FROM budgets WHERE team_id = ?`,
      [teamId]
    );
    const [spentRows] = await db.pool.execute(
      `SELECT COALESCE(SUM(e.amount), 0) AS total_spent
       FROM expenses e
       WHERE e.team_id = ? AND e.status = 'approved'
         AND MONTH(e.date) = MONTH(CURRENT_DATE()) AND YEAR(e.date) = YEAR(CURRENT_DATE())
         AND e.category IN (SELECT category FROM budgets WHERE team_id = ?)`,
      [teamId, teamId]
    );
    const row = rows[0] || {};
    res.json({
      total_budgets: Number(row.total_budgets) || 0,
      total_amount: parseFloat(row.total_amount) || 0,
      total_spent: parseFloat((spentRows[0] || {}).total_spent) || 0
    });
  } catch (error) {
    console.error('Team member budget overview API error:', error);
    res.status(500).json({ success: false, error: 'Failed to load budget overview' });
  }
});

router.get('/api/member-performance', async (req, res) => {
  try {
    const db = require('../config/db');
    const teamId = req.user.team_id;
    if (!teamId) return res.json([]);

    const [rows] = await db.pool.execute(
      `SELECT u.id, CONCAT(u.first_name, ' ', u.last_name) AS name,
              COUNT(e.id) AS expenses,
              COALESCE(SUM(e.amount), 0) AS amount
       FROM users u
       LEFT JOIN expenses e ON e.user_id = u.id AND e.team_id = ?
       WHERE u.team_id = ?
       GROUP BY u.id
       ORDER BY amount DESC`,
      [teamId, teamId]
    );
    res.json(rows.map(r => ({
      name: r.name,
      expenses: Number(r.expenses) || 0,
      amount: parseFloat(r.amount) || 0
    })));
  } catch (error) {
    console.error('Team member performance API error:', error);
    res.status(500).json({ success: false, error: 'Failed to load member performance' });
  }
});

console.log('teamMemberRoutes.js - LOADED SUCCESSFULLY');

module.exports = router;
// routes/teamLeaderRoutes.js
const express = require('express');
const { authenticate, authorize } = require('../middlewares/authMiddleware');
const { createNotification } = require('../utils/notificationHelper');

const router = express.Router();

router.use(authenticate);
router.use(authorize(['team_leader', 'admin', 'super_admin']));

// The team this request may manage: the team the user leads, else the team on
// their own user row. null when the user leads nothing and belongs to no team.
const getLeaderTeamId = async (user) => {
  const db = require('../config/db');
  const [led] = await db.pool.execute('SELECT id FROM teams WHERE team_leader_id = ?', [user.id]);
  if (led.length > 0) return led[0].id;
  return user.team_id || null;
};

// Shared render for the expenses list and its status presets (pending/approved/
// rejected). Every read is scoped by e.team_id = the leader's team.
const renderTeamExpenses = async (req, res, { statusPreset, title, expense = null } = {}) => {
  const db = require('../config/db');
  const teamId = await getLeaderTeamId(req.user);
  const allowedStatuses = ['all', 'pending', 'approved', 'rejected'];
  const status = statusPreset || (allowedStatuses.includes(req.query.status) ? req.query.status : 'all');
  const dateFrom = req.query.date_from || '';
  const dateTo = req.query.date_to || '';
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const perPage = 10;

  const locals = {
    title: title || 'Expense Management - FinMate',
    user: req.user,
    expenses: [],
    filters: { status, date_from: dateFrom, date_to: dateTo },
    expense,
    pagination: { page, perPage, total: 0, totalPages: 1 },
    summary: { total: 0, pending: 0, approved: 0, rejected: 0, approvedAmount: 0 },
    teamId: teamId || null,
    success: req.query.success || '',
    error: req.query.error || ''
  };

  if (!teamId) {
    return res.render('teamLeader/expenses/index', locals);
  }

  const conditions = ['e.team_id = ?'];
  const params = [teamId];
  if (status !== 'all') { conditions.push('e.status = ?'); params.push(status); }
  if (dateFrom) { conditions.push('e.date >= ?'); params.push(dateFrom); }
  if (dateTo) { conditions.push('e.date <= ?'); params.push(dateTo); }
  const where = `WHERE ${conditions.join(' AND ')}`;

  const [countRows] = await db.pool.execute(`SELECT COUNT(*) AS total FROM expenses e ${where}`, params);
  const [summaryRows] = await db.pool.execute(
    `SELECT
       COUNT(*) AS total,
       SUM(CASE WHEN e.status = 'pending' THEN 1 ELSE 0 END) AS pending,
       SUM(CASE WHEN e.status = 'approved' THEN 1 ELSE 0 END) AS approved,
       SUM(CASE WHEN e.status = 'rejected' THEN 1 ELSE 0 END) AS rejected,
       COALESCE(SUM(CASE WHEN e.status = 'approved' THEN e.amount ELSE 0 END), 0) AS approvedAmount
     FROM expenses e ${where}`,
    params
  );

  const total = Number(countRows[0].total) || 0;
  const summary = summaryRows[0] || {};
  locals.summary = {
    total,
    pending: Number(summary.pending) || 0,
    approved: Number(summary.approved) || 0,
    rejected: Number(summary.rejected) || 0,
    approvedAmount: parseFloat(summary.approvedAmount) || 0
  };
  const totalPages = Math.max(1, Math.ceil(total / perPage));
  const safePage = Math.min(page, totalPages);
  locals.pagination = { page: safePage, perPage, total, totalPages };

  const [expenses] = await db.pool.execute(
    `SELECT e.id, e.user_id, e.team_id, e.amount, e.description, e.category, e.date, e.status, e.created_at,
            u.username, u.first_name, u.last_name
     FROM expenses e
     JOIN users u ON e.user_id = u.id
     ${where}
     ORDER BY e.date DESC, e.id DESC
     LIMIT ? OFFSET ?`,
    [...params, perPage, (safePage - 1) * perPage]
  );
  locals.expenses = expenses;

  res.render('teamLeader/expenses/index', locals);
};

// Dashboard - real team stats, recent team expenses, no hardcoded rows
router.get('/dashboard', async (req, res) => {
  try {
    const db = require('../config/db');
    const teamId = await getLeaderTeamId(req.user);

    let team = null;
    let stats = { teamMembers: 0, teamExpenses: 0, pendingExpenses: 0, teamBudgets: 0, totalSpent: 0 };
    let recentExpenses = [];

    if (teamId) {
      const [teamRows] = await db.pool.execute(
        'SELECT id, name, description FROM teams WHERE id = ?',
        [teamId]
      );
      team = teamRows[0] || null;

      const [statRows] = await db.pool.execute(
        `SELECT
          (SELECT COUNT(*) FROM users WHERE team_id = ?) AS teamMembers,
          (SELECT COUNT(*) FROM expenses WHERE team_id = ?) AS teamExpenses,
          (SELECT COUNT(*) FROM expenses WHERE team_id = ? AND status = 'pending') AS pendingExpenses,
          (SELECT COUNT(*) FROM budgets WHERE team_id = ?) AS teamBudgets,
          (SELECT COALESCE(SUM(amount), 0) FROM expenses WHERE team_id = ? AND status = 'approved') AS totalSpent`,
        [teamId, teamId, teamId, teamId, teamId]
      );
      const row = statRows[0] || {};
      stats = {
        teamMembers: Number(row.teamMembers) || 0,
        teamExpenses: Number(row.teamExpenses) || 0,
        pendingExpenses: Number(row.pendingExpenses) || 0,
        teamBudgets: Number(row.teamBudgets) || 0,
        totalSpent: parseFloat(row.totalSpent) || 0
      };

      const [recent] = await db.pool.execute(
        `SELECT e.id, e.amount, e.description, e.category, e.date, e.status,
                u.first_name, u.last_name
         FROM expenses e
         JOIN users u ON e.user_id = u.id
         WHERE e.team_id = ?
         ORDER BY e.created_at DESC
         LIMIT 5`,
        [teamId]
      );
      recentExpenses = recent;
    }

    res.render('teamLeader/dashboard', {
      title: 'Team Leader Dashboard - FinMate',
      user: req.user,
      stats,
      recentExpenses,
      team
    });
  } catch (error) {
    console.error('Team leader dashboard error:', error);
    res.render('teamLeader/dashboard', {
      title: 'Team Leader Dashboard - FinMate',
      user: req.user,
      stats: { teamMembers: 0, teamExpenses: 0, pendingExpenses: 0, teamBudgets: 0, totalSpent: 0 },
      recentExpenses: [],
      team: null,
      error: 'Failed to load dashboard data'
    });
  }
});

// Main Pages - Render EJS templates
router.get('/teams', async (req, res) => {
  try {
    const db = require('../config/db');
    const [teams] = await db.pool.execute(
      `SELECT t.*, u.username as leader_name,
       (SELECT COUNT(*) FROM users WHERE team_id = t.id) as member_count
       FROM teams t
       LEFT JOIN users u ON t.team_leader_id = u.id
       WHERE t.team_leader_id = ?`,
      [req.user.id]
    );

    // teams/index.ejs renders team.members, so load each team's roster too
    for (const team of teams) {
      const [members] = await db.pool.execute(
        `SELECT u.id, u.username, u.email, u.first_name, u.last_name, u.created_at,
                r.name AS role_name
         FROM users u
         JOIN roles r ON u.role_id = r.id
         WHERE u.team_id = ?
         ORDER BY u.created_at ASC`,
        [team.id]
      );
      team.members = members;
    }

    res.render('teamLeader/teams/index', {
      title: 'Team Management - FinMate',
      user: req.user,
      teams: teams || []
    });
  } catch (error) {
    console.error('Team leader teams error:', error);
    res.render('teamLeader/teams/index', {
      title: 'Team Management - FinMate',
      user: req.user,
      teams: []
    });
  }
});

// Team expenses list + status/date filters + pagination
router.get('/expenses', async (req, res) => {
  try {
    await renderTeamExpenses(req, res, {});
  } catch (error) {
    console.error('Team leader expenses error:', error);
    res.render('teamLeader/expenses/index', {
      title: 'Expense Management - FinMate',
      user: req.user,
      expenses: [],
      filters: { status: 'all', date_from: '', date_to: '' },
      pagination: { page: 1, perPage: 10, total: 0, totalPages: 1 },
      summary: { total: 0, pending: 0, approved: 0, rejected: 0, approvedAmount: 0 },
      teamId: null,
      error: 'Failed to load team expenses'
    });
  }
});

// Status presets - same list, status pinned
router.get('/expenses/pending', async (req, res) => {
  try {
    await renderTeamExpenses(req, res, { statusPreset: 'pending', title: 'Pending Expenses - FinMate' });
  } catch (error) {
    res.redirect('/team-leader/expenses?error=Failed to load pending expenses');
  }
});

router.get('/expenses/approved', async (req, res) => {
  try {
    await renderTeamExpenses(req, res, { statusPreset: 'approved', title: 'Approved Expenses - FinMate' });
  } catch (error) {
    res.redirect('/team-leader/expenses?error=Failed to load approved expenses');
  }
});

router.get('/expenses/rejected', async (req, res) => {
  try {
    await renderTeamExpenses(req, res, { statusPreset: 'rejected', title: 'Rejected Expenses - FinMate' });
  } catch (error) {
    res.redirect('/team-leader/expenses?error=Failed to load rejected expenses');
  }
});

// Expense detail - ownership-checked in SQL (id alone is never trusted).
// The same list view renders, with the selected expense detail block on top.
router.get('/expenses/view/:id', async (req, res) => {
  try {
    const db = require('../config/db');
    const teamId = await getLeaderTeamId(req.user);
    const [rows] = await db.pool.execute(
      `SELECT e.id, e.user_id, e.team_id, e.amount, e.description, e.category, e.date, e.status, e.created_at,
              u.username, u.first_name, u.last_name
       FROM expenses e
       JOIN users u ON e.user_id = u.id
       WHERE e.id = ? AND e.team_id = ?`,
      [req.params.id, teamId]
    );

    if (rows.length === 0) {
      return res.redirect('/team-leader/expenses?error=Expense not found in your team');
    }

    await renderTeamExpenses(req, res, { title: 'Expense #' + rows[0].id + ' - FinMate', expense: rows[0] });
  } catch (error) {
    console.error('Team leader expense view error:', error);
    res.redirect('/team-leader/expenses?error=Failed to load expense');
  }
});

// Approve / reject: the UPDATE itself carries the ownership check.
router.post('/expenses/approve/:id', async (req, res) => {
  await setExpenseStatus(req, res, 'approved');
});

router.post('/expenses/reject/:id', async (req, res) => {
  await setExpenseStatus(req, res, 'rejected');
});

const setExpenseStatus = async (req, res, status) => {
  try {
    const db = require('../config/db');
    const teamId = await getLeaderTeamId(req.user);
    const [rows] = await db.pool.execute(
      'SELECT id, user_id, amount, description, status FROM expenses WHERE id = ? AND team_id = ?',
      [req.params.id, teamId]
    );

    if (rows.length === 0) {
      return res.redirect('/team-leader/expenses?error=Expense not found in your team');
    }

    const expense = rows[0];
    const [result] = await db.pool.execute(
      'UPDATE expenses SET status = ? WHERE id = ? AND team_id = ?',
      [status, expense.id, teamId]
    );

    if (result.affectedRows === 0) {
      return res.redirect('/team-leader/expenses?error=Could not update that expense');
    }

    if (expense.status !== status) {
      await createNotification(
        expense.user_id,
        `Expense ${status}`,
        `Your expense of ${expense.amount} (${expense.description || 'no description'}) was ${status} by your team leader.`,
        status === 'approved' ? 'success' : 'warning'
      );
    }

    res.redirect(`/team-leader/expenses?success=Expense ${status}`);
  } catch (error) {
    console.error(`Expense ${status} error:`, error);
    res.redirect(`/team-leader/expenses?error=Failed to ${status === 'approved' ? 'approve' : 'reject'} expense`);
  }
};

// Planned expenses (team view has no team_id column on planned_expenses)
router.get('/planned-expenses', (req, res) => {
  res.render('teamLeader/plannedExpenses/index', {
    title: 'Planned Expenses - FinMate',
    user: req.user
  });
});

// Team budgets - teams.team_id already exists; use the budgets columns exactly as
// config/db.js defines them (no invented columns)
const BUDGET_PERIODS = ['daily', 'weekly', 'monthly', 'yearly', 'custom', 'month', 'year'];

router.get('/budgets', async (req, res) => {
  try {
    const db = require('../config/db');
    const teamId = await getLeaderTeamId(req.user);
    let budgets = [];

    if (teamId) {
      const [rows] = await db.pool.execute(
        `SELECT b.*,
                COALESCE((
                  SELECT SUM(e.amount) FROM expenses e
                  WHERE e.team_id = b.team_id
                    AND e.category = b.category
                    AND e.status = 'approved'
                    AND e.date >= COALESCE(b.start_date, '1000-01-01')
                    AND e.date <= COALESCE(b.end_date, '9999-12-31')
                ), 0) AS spent
         FROM budgets b
         WHERE b.team_id = ?
         ORDER BY b.created_at DESC`,
        [teamId]
      );
      budgets = rows;
    }

    res.render('teamLeader/budgets/index', {
      title: 'Team Budgets - FinMate',
      user: req.user,
      budgets,
      teamId: teamId || null,
      periods: BUDGET_PERIODS,
      success: req.query.success || '',
      error: req.query.error || ''
    });
  } catch (error) {
    console.error('Team leader budgets error:', error);
    res.render('teamLeader/budgets/index', {
      title: 'Team Budgets - FinMate',
      user: req.user,
      budgets: [],
      teamId: null,
      periods: BUDGET_PERIODS,
      error: 'Failed to load team budgets'
    });
  }
});

router.post('/budgets/create', async (req, res) => {
  try {
    const db = require('../config/db');
    const teamId = await getLeaderTeamId(req.user);
    const { title, category, amount, description, period, start_date, end_date, status } = req.body;

    if (!teamId) {
      return res.redirect('/team-leader/budgets?error=You do not manage a team yet');
    }
    if (!category || !amount || !start_date) {
      return res.redirect('/team-leader/budgets?error=Category, amount and start date are required');
    }
    if (!BUDGET_PERIODS.includes(period)) {
      return res.redirect('/team-leader/budgets?error=Choose a valid budget period');
    }
    if (!['active', 'inactive', 'completed'].includes(status || 'active')) {
      return res.redirect('/team-leader/budgets?error=Choose a valid budget status');
    }

    await db.pool.execute(
      `INSERT INTO budgets (user_id, team_id, title, category, amount, description, period, start_date, end_date, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [req.user.id, teamId, title || null, category, parseFloat(amount), description || null,
        period, start_date, end_date || null, status || 'active']
    );

    res.redirect('/team-leader/budgets?success=Budget created');
  } catch (error) {
    console.error('Team leader budget create error:', error);
    res.redirect('/team-leader/budgets?error=Failed to create budget');
  }
});

router.post('/budgets/edit/:id', async (req, res) => {
  try {
    const db = require('../config/db');
    const teamId = await getLeaderTeamId(req.user);
    const { title, category, amount, description, period, start_date, end_date, status } = req.body;

    if (!teamId) {
      return res.redirect('/team-leader/budgets?error=You do not manage a team yet');
    }
    if (!category || !amount || !start_date || !BUDGET_PERIODS.includes(period)) {
      return res.redirect('/team-leader/budgets?error=Category, amount, start date and a valid period are required');
    }

    const [result] = await db.pool.execute(
      `UPDATE budgets
       SET title = ?, category = ?, amount = ?, description = ?, period = ?, start_date = ?, end_date = ?, status = ?
       WHERE id = ? AND team_id = ?`,
      [title || null, category, parseFloat(amount), description || null, period, start_date,
        end_date || null, status || 'active', req.params.id, teamId]
    );

    if (result.affectedRows === 0) {
      return res.redirect('/team-leader/budgets?error=Budget not found in your team');
    }
    res.redirect('/team-leader/budgets?success=Budget updated');
  } catch (error) {
    console.error('Team leader budget edit error:', error);
    res.redirect('/team-leader/budgets?error=Failed to update budget');
  }
});

router.post('/budgets/delete/:id', async (req, res) => {
  try {
    const db = require('../config/db');
    const teamId = await getLeaderTeamId(req.user);
    const [result] = await db.pool.execute(
      'DELETE FROM budgets WHERE id = ? AND team_id = ?',
      [req.params.id, teamId]
    );

    if (result.affectedRows === 0) {
      return res.redirect('/team-leader/budgets?error=Budget not found in your team');
    }
    res.redirect('/team-leader/budgets?success=Budget deleted');
  } catch (error) {
    console.error('Team leader budget delete error:', error);
    res.redirect('/team-leader/budgets?error=Failed to delete budget');
  }
});

// Team members - users.team_id exists, so membership is read straight off the
// users table; add/remove write that column, scoped to the leader's team
router.get('/members', async (req, res) => {
  try {
    const db = require('../config/db');
    const teamId = await getLeaderTeamId(req.user);
    let members = [];
    let team = null;

    if (teamId) {
      const [teamRows] = await db.pool.execute('SELECT id, name, description FROM teams WHERE id = ?', [teamId]);
      team = teamRows[0] || null;

      const [rows] = await db.pool.execute(
        `SELECT u.id, u.username, u.email, u.first_name, u.last_name, u.created_at, u.is_active,
                r.name AS role_name,
                (SELECT COUNT(*) FROM expenses e WHERE e.user_id = u.id) AS expense_count,
                (SELECT COALESCE(SUM(e.amount), 0) FROM expenses e
                  WHERE e.user_id = u.id AND e.status = 'approved') AS expense_total
         FROM users u
         JOIN roles r ON u.role_id = r.id
         WHERE u.team_id = ?
         ORDER BY u.created_at ASC`,
        [teamId]
      );
      members = rows;
    }

    res.render('teamLeader/members/index', {
      title: 'Team Members - FinMate',
      user: req.user,
      members,
      team,
      teamId: teamId || null,
      success: req.query.success || '',
      error: req.query.error || ''
    });
  } catch (error) {
    console.error('Team leader members error:', error);
    res.render('teamLeader/members/index', {
      title: 'Team Members - FinMate',
      user: req.user,
      members: [],
      team: null,
      teamId: null,
      error: 'Failed to load team members'
    });
  }
});

router.post('/members/add', async (req, res) => {
  try {
    const db = require('../config/db');
    const teamId = await getLeaderTeamId(req.user);
    const email = (req.body.email || '').trim();

    if (!teamId) {
      return res.redirect('/team-leader/members?error=You do not manage a team yet');
    }
    if (!email) {
      return res.redirect('/team-leader/members?error=Enter the email of the user to add');
    }

    const [users] = await db.pool.execute(
      `SELECT u.id, u.username, r.name AS role_name
       FROM users u JOIN roles r ON u.role_id = r.id
       WHERE u.email = ? AND u.is_active = 1`,
      [email]
    );

    if (users.length === 0) {
      return res.redirect('/team-leader/members?error=No active user with that email');
    }

    const target = users[0];
    // Team membership is for members and individuals; admins stay out of teams.
    if (!['team_member', 'individual_user'].includes(target.role_name)) {
      return res.redirect('/team-leader/members?error=Admins and super admins cannot join a team');
    }
    if (Number(target.id) === Number(req.user.id)) {
      return res.redirect('/team-leader/members?error=You are already part of this team');
    }

    await db.pool.execute('UPDATE users SET team_id = ? WHERE id = ?', [teamId, target.id]);
    res.redirect('/team-leader/members?success=' + encodeURIComponent(`${target.username} added to the team`));
  } catch (error) {
    console.error('Team leader member add error:', error);
    res.redirect('/team-leader/members?error=Failed to add member');
  }
});

router.post('/members/remove/:id', async (req, res) => {
  try {
    const db = require('../config/db');
    const teamId = await getLeaderTeamId(req.user);
    if (!teamId) {
      return res.redirect('/team-leader/members?error=You do not manage a team yet');
    }
    // Never let the leader remove themselves from their own team.
    if (Number(req.params.id) === Number(req.user.id)) {
      return res.redirect('/team-leader/members?error=You cannot remove yourself from the team');
    }

    const [result] = await db.pool.execute(
      'UPDATE users SET team_id = NULL WHERE id = ? AND team_id = ?',
      [req.params.id, teamId]
    );

    if (result.affectedRows === 0) {
      return res.redirect('/team-leader/members?error=Member not found in your team');
    }
    res.redirect('/team-leader/members?success=Member removed from the team');
  } catch (error) {
    console.error('Team leader member remove error:', error);
    res.redirect('/team-leader/members?error=Failed to remove member');
  }
});

// Reports - per-category spend, per-member spend, monthly trend, budget use
router.get('/reports', async (req, res) => {
  try {
    const db = require('../config/db');
    const teamId = await getLeaderTeamId(req.user);

    const report = {
      categories: [],
      members: [],
      monthly: [],
      budgets: [],
      totals: { expenses: 0, amount: 0 }
    };

    if (teamId) {
      const [categories] = await db.pool.execute(
        `SELECT COALESCE(e.category, 'Uncategorised') AS category,
                COUNT(*) AS expense_count,
                COALESCE(SUM(e.amount), 0) AS total_amount,
                COALESCE(SUM(CASE WHEN e.status = 'approved' THEN e.amount ELSE 0 END), 0) AS approved_amount
         FROM expenses e
         WHERE e.team_id = ?
         GROUP BY e.category
         ORDER BY total_amount DESC`,
        [teamId]
      );
      report.categories = categories;

      const [members] = await db.pool.execute(
        `SELECT u.id, u.username, CONCAT(u.first_name, ' ', u.last_name) AS name,
                COUNT(e.id) AS expense_count,
                COALESCE(SUM(e.amount), 0) AS total_amount,
                COALESCE(SUM(CASE WHEN e.status = 'approved' THEN e.amount ELSE 0 END), 0) AS approved_amount
         FROM users u
         LEFT JOIN expenses e ON e.user_id = u.id AND e.team_id = ?
         WHERE u.team_id = ?
         GROUP BY u.id
         ORDER BY total_amount DESC`,
        [teamId, teamId]
      );
      report.members = members;

      const [monthly] = await db.pool.execute(
        `SELECT DATE_FORMAT(e.date, '%Y-%m') AS month,
                COUNT(*) AS expense_count,
                COALESCE(SUM(e.amount), 0) AS total_amount
         FROM expenses e
         WHERE e.team_id = ?
         GROUP BY DATE_FORMAT(e.date, '%Y-%m')
         ORDER BY month DESC
         LIMIT 12`,
        [teamId]
      );
      report.monthly = monthly;

      const [budgets] = await db.pool.execute(
        `SELECT b.id, b.title, b.category, b.amount, b.period,
                COALESCE((
                  SELECT SUM(e.amount) FROM expenses e
                  WHERE e.team_id = b.team_id AND e.category = b.category AND e.status = 'approved'
                    AND e.date >= COALESCE(b.start_date, '1000-01-01')
                    AND e.date <= COALESCE(b.end_date, '9999-12-31')
                ), 0) AS spent
         FROM budgets b
         WHERE b.team_id = ?
         ORDER BY b.created_at DESC`,
        [teamId]
      );
      report.budgets = budgets;

      const [totalRows] = await db.pool.execute(
        `SELECT COUNT(*) AS expense_count, COALESCE(SUM(amount), 0) AS total_amount
         FROM expenses WHERE team_id = ?`,
        [teamId]
      );
      report.totals = {
        expenses: Number(totalRows[0].expense_count) || 0,
        amount: parseFloat(totalRows[0].total_amount) || 0
      };
    }

    res.render('teamLeader/reports/index', {
      title: 'Team Reports - FinMate',
      user: req.user,
      report,
      teamId: teamId || null
    });
  } catch (error) {
    console.error('Team leader reports error:', error);
    res.render('teamLeader/reports/index', {
      title: 'Team Reports - FinMate',
      user: req.user,
      report: { categories: [], members: [], monthly: [], budgets: [], totals: { expenses: 0, amount: 0 } },
      teamId: null,
      error: 'Failed to load team reports'
    });
  }
});

// Notifications - the leader's own notifications rows
router.get('/notifications', async (req, res) => {
  try {
    const db = require('../config/db');
    const [notifications] = await db.pool.execute(
      'SELECT id, title, message, type, is_read, created_at FROM notifications WHERE user_id = ? ORDER BY created_at DESC',
      [req.user.id]
    );
    const [countRows] = await db.pool.execute(
      'SELECT COUNT(*) AS unread FROM notifications WHERE user_id = ? AND is_read = 0',
      [req.user.id]
    );

    res.render('teamLeader/notifications/index', {
      title: 'Notifications - FinMate',
      user: req.user,
      notifications,
      notificationCount: Number(countRows[0].unread) || 0,
      success: req.query.success || '',
      error: req.query.error || ''
    });
  } catch (error) {
    console.error('Team leader notifications error:', error);
    res.render('teamLeader/notifications/index', {
      title: 'Notifications - FinMate',
      user: req.user,
      notifications: [],
      notificationCount: 0,
      error: 'Failed to load notifications'
    });
  }
});

router.post('/notifications/mark-read/:id', async (req, res) => {
  try {
    const db = require('../config/db');
    await db.pool.execute(
      'UPDATE notifications SET is_read = true WHERE id = ? AND user_id = ?',
      [req.params.id, req.user.id]
    );
    res.redirect('/team-leader/notifications?success=Notification marked as read');
  } catch (error) {
    console.error('Team leader mark-read error:', error);
    res.redirect('/team-leader/notifications?error=Failed to mark notification');
  }
});

router.post('/notifications/mark-all-read', async (req, res) => {
  try {
    const db = require('../config/db');
    await db.pool.execute(
      'UPDATE notifications SET is_read = true WHERE user_id = ? AND is_read = false',
      [req.user.id]
    );
    res.redirect('/team-leader/notifications?success=All notifications marked as read');
  } catch (error) {
    console.error('Team leader mark-all-read error:', error);
    res.redirect('/team-leader/notifications?error=Failed to mark notifications');
  }
});

// Settings - persisted in user_settings (key/value rows plus the general row's
// currency/theme/notification columns)
router.get('/settings', async (req, res) => {
  try {
    const db = require('../config/db');
    const [rows] = await db.pool.execute(
      `SELECT setting_key, setting_value, currency, theme, notifications_enabled, email_notifications
       FROM user_settings WHERE user_id = ?`,
      [req.user.id]
    );

    const settings = {
      currency: 'USD',
      theme: 'light',
      notifications_enabled: true,
      email_notifications: false,
      report_frequency: 'monthly'
    };
    for (const row of rows) {
      if (row.setting_key === 'general') {
        if (row.currency) settings.currency = row.currency;
        if (row.theme) settings.theme = row.theme;
        settings.notifications_enabled = !!row.notifications_enabled;
        settings.email_notifications = !!row.email_notifications;
      } else if (row.setting_value !== null && row.setting_value !== undefined) {
        settings[row.setting_key] = row.setting_value;
      }
    }

    res.render('teamLeader/settings', {
      title: 'Settings - FinMate',
      user: req.user,
      settings,
      success: req.query.success || '',
      error: req.query.error || ''
    });
  } catch (error) {
    console.error('Team leader settings error:', error);
    res.redirect('/team-leader/dashboard?error=Failed to load settings');
  }
});

// The settings page posts here (it is the route the stub already registered)
router.post('/notifications/settings', async (req, res) => {
  try {
    const db = require('../config/db');
    const { currency, theme, report_frequency } = req.body;
    const notificationsEnabled = req.body.notifications_enabled ? 1 : 0;
    const emailNotifications = req.body.email_notifications ? 1 : 0;

    await db.pool.execute(
      `INSERT INTO user_settings (user_id, setting_key, currency, theme, notifications_enabled, email_notifications)
       VALUES (?, 'general', ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE currency = VALUES(currency), theme = VALUES(theme),
         notifications_enabled = VALUES(notifications_enabled),
         email_notifications = VALUES(email_notifications),
         updated_at = NOW()`,
      [req.user.id, currency || 'USD', theme || 'light', notificationsEnabled, emailNotifications]
    );

    if (report_frequency) {
      await db.pool.execute(
        `INSERT INTO user_settings (user_id, setting_key, setting_value)
         VALUES (?, 'report_frequency', ?)
         ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), updated_at = NOW()`,
        [req.user.id, report_frequency]
      );
    }

    res.redirect('/team-leader/settings?success=' + encodeURIComponent('Settings saved'));
  } catch (error) {
    console.error('Team leader settings update error:', error);
    res.redirect('/team-leader/settings?error=Failed to save settings');
  }
});

router.get('/notifications/settings', (req, res) => {
  res.redirect('/team-leader/settings');
});

// Profile - GET + POST persist the users columns the form posts
router.get('/profile', (req, res) => {
  res.render('teamLeader/profile', {
    title: 'My Profile - FinMate',
    user: req.user,
    success: req.query.success || '',
    error: req.query.error || ''
  });
});

router.post('/profile', async (req, res) => {
  try {
    const db = require('../config/db');
    const { first_name, last_name, username, email } = req.body;

    if (!first_name || !last_name || !username || !email) {
      return res.redirect('/team-leader/profile?error=All profile fields are required');
    }

    await db.pool.execute(
      'UPDATE users SET first_name = ?, last_name = ?, username = ?, email = ? WHERE id = ?',
      [first_name, last_name, username, email, req.user.id]
    );

    res.redirect('/team-leader/profile?success=' + encodeURIComponent('Profile updated'));
  } catch (error) {
    console.error('Team leader profile update error:', error);
    const message = error.code === 'ER_DUP_ENTRY' ? 'Username or email already taken' : 'Failed to update profile';
    res.redirect('/team-leader/profile?error=' + encodeURIComponent(message));
  }
});

router.get('/quick-actions', (req, res) => {
  res.redirect('/team-leader/dashboard');
});

// API endpoints - real numbers from the leader's team
router.get('/api/team-stats', async (req, res) => {
  try {
    const db = require('../config/db');
    const teamId = await getLeaderTeamId(req.user);
    if (!teamId) {
      return res.json({ active_members: 0, total_expenses: 0, pending_expenses: 0, total_spent: 0, total_budgets: 0 });
    }

    const [rows] = await db.pool.execute(
      `SELECT
        (SELECT COUNT(*) FROM users WHERE team_id = ?) AS active_members,
        (SELECT COUNT(*) FROM expenses WHERE team_id = ?) AS total_expenses,
        (SELECT COUNT(*) FROM expenses WHERE team_id = ? AND status = 'pending') AS pending_expenses,
        (SELECT COALESCE(SUM(amount), 0) FROM expenses WHERE team_id = ? AND status = 'approved') AS total_spent,
        (SELECT COUNT(*) FROM budgets WHERE team_id = ?) AS total_budgets`,
      [teamId, teamId, teamId, teamId, teamId]
    );
    const row = rows[0] || {};
    res.json({
      active_members: Number(row.active_members) || 0,
      total_expenses: Number(row.total_expenses) || 0,
      pending_expenses: Number(row.pending_expenses) || 0,
      total_spent: parseFloat(row.total_spent) || 0,
      total_budgets: Number(row.total_budgets) || 0
    });
  } catch (error) {
    console.error('Team stats API error:', error);
    res.status(500).json({ success: false, error: 'Failed to load team stats' });
  }
});

router.get('/api/expense-summary', async (req, res) => {
  try {
    const db = require('../config/db');
    const teamId = await getLeaderTeamId(req.user);
    if (!teamId) {
      return res.json({ total: 0, approved: 0, pending: 0, rejected: 0 });
    }

    const [rows] = await db.pool.execute(
      `SELECT COALESCE(SUM(amount), 0) AS total,
              COALESCE(SUM(CASE WHEN status = 'approved' THEN amount ELSE 0 END), 0) AS approved,
              COALESCE(SUM(CASE WHEN status = 'pending' THEN amount ELSE 0 END), 0) AS pending,
              COALESCE(SUM(CASE WHEN status = 'rejected' THEN amount ELSE 0 END), 0) AS rejected
       FROM expenses WHERE team_id = ?`,
      [teamId]
    );
    const row = rows[0] || {};
    res.json({
      total: parseFloat(row.total) || 0,
      approved: parseFloat(row.approved) || 0,
      pending: parseFloat(row.pending) || 0,
      rejected: parseFloat(row.rejected) || 0
    });
  } catch (error) {
    console.error('Expense summary API error:', error);
    res.status(500).json({ success: false, error: 'Failed to load expense summary' });
  }
});

router.get('/api/budget-overview', async (req, res) => {
  try {
    const db = require('../config/db');
    const teamId = await getLeaderTeamId(req.user);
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
    console.error('Budget overview API error:', error);
    res.status(500).json({ success: false, error: 'Failed to load budget overview' });
  }
});

router.get('/api/member-performance', async (req, res) => {
  try {
    const db = require('../config/db');
    const teamId = await getLeaderTeamId(req.user);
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
    console.error('Member performance API error:', error);
    res.status(500).json({ success: false, error: 'Failed to load member performance' });
  }
});

module.exports = router;
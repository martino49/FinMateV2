const db = require('../config/db');

// Write one notification row. Never throws: a failed alert must not roll back
// the write that triggered it.
const createNotification = async (userId, title, message, type = 'info') => {
  if (!userId) return null;
  try {
    const [result] = await db.pool.execute(
      'INSERT INTO notifications (user_id, title, message, type) VALUES (?, ?, ?, ?)',
      [userId, title, message, type]
    );
    return result;
  } catch (error) {
    console.error('createNotification error:', error.message);
    return null;
  }
};

// Everyone who leads a team: the team's own team_leader_id first, plus any user
// whose users.team_id is that team while holding the team_leader role.
const getTeamLeaderIds = async (teamId) => {
  if (!teamId) return [];
  const ids = new Set();
  try {
    const [teamRows] = await db.pool.execute('SELECT team_leader_id FROM teams WHERE id = ?', [teamId]);
    for (const row of teamRows) if (row.team_leader_id) ids.add(Number(row.team_leader_id));

    const [userRows] = await db.pool.execute(
      `SELECT u.id FROM users u
       JOIN roles r ON u.role_id = r.id
       WHERE u.team_id = ? AND r.name = 'team_leader'`,
      [teamId]
    );
    for (const row of userRows) ids.add(Number(row.id));
  } catch (error) {
    console.error('getTeamLeaderIds error:', error.message);
  }
  return [...ids];
};

module.exports = { createNotification, getTeamLeaderIds };
const mysql = require('mysql2/promise');
const fs = require('fs');
require('dotenv').config();

// Determine environment
const isProduction = process.env.NODE_ENV === 'production';

// Database configuration
const dbConfig = {
  host: process.env.DB_HOST || (isProduction ? '' : 'localhost'),
  user: process.env.DB_USER || (isProduction ? '' : 'root'),
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || (isProduction ? '' : 'finmate_local'),
  port: process.env.DB_PORT || 3306,
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  connectTimeout: 30000,
  // Only use SSL if CA path is provided or if explicitly requested
  ssl: (isProduction && process.env.DB_SSL === 'true') || (process.env.DB_CA_PATH && fs.existsSync(process.env.DB_CA_PATH))
    ? {
      ca: (process.env.DB_CA_PATH && fs.existsSync(process.env.DB_CA_PATH))
        ? fs.readFileSync(process.env.DB_CA_PATH).toString()
        : undefined,
      rejectUnauthorized: false
    }
    : false
};

// Log which environment is active
// console.log(`Database Configuration: ${isProduction ? 'Production (Aiven Cloud)' : 'Development (Local)'}`);
// console.log(`Database: ${dbConfig.database}`);

const pool = mysql.createPool(dbConfig);

// MySQL 8 rejects placeholders in LIMIT/OFFSET under the prepared protocol
// (ER_WRONG_ARGUMENTS). Those statements are sent as text protocol instead,
// where mysql2 escapes the parameters itself.
const preparedLimitUnsupported = (sql) => /\b(?:LIMIT|OFFSET)\s+\?/i.test(sql);
const poolExecute = pool.execute.bind(pool);
pool.execute = (sql, params) => (preparedLimitUnsupported(sql) ? pool.query(sql, params) : poolExecute(sql, params));

// Query helper
const query = async (sql, params = []) => {
  try {
    const [rows] = await pool.execute(sql, params);
    return rows;
  } catch (error) {
    console.error('Database query error:', error.message);
    throw error;
  }
};

// Execute helper
const execute = async (sql, params = []) => {
  try {
    const [result] = await pool.execute(sql, params);
    return result;
  } catch (error) {
    console.error('Database execute error:', error.message);
    throw error;
  }
};

// Test connection with retry
const testConnection = async (retries = 3) => {
  for (let i = 0; i < retries; i++) {
    try {
      const connection = await pool.getConnection();
      connection.release();
      return true;
    } catch (error) {
      console.error(`Database connection attempt ${i + 1}/${retries} failed:`, error.code || error.message || 'unknown');
      if (i < retries - 1) {
        await new Promise(r => setTimeout(r, 2000));
      }
    }
  }
  return false;
};

// Initialize database tables
const initDatabase = async () => {
  try {
    // console.log('Initializing database tables...');

    if (!isProduction) {
      // The pool is bound to dbConfig.database, so it cannot even connect when
      // that database does not exist yet; bootstrap it without selecting one.
      const bootstrap = await mysql.createConnection({
        host: dbConfig.host,
        user: dbConfig.user,
        password: dbConfig.password,
        port: dbConfig.port
      });
      await bootstrap.query(
        `CREATE DATABASE IF NOT EXISTS \`${dbConfig.database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
      );
      await bootstrap.end();
    }

    // === Tables Creation Section ===
    await execute(`CREATE TABLE IF NOT EXISTS roles (
      id INT AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(50) UNIQUE NOT NULL,
      description TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )`);

    await execute(`CREATE TABLE IF NOT EXISTS permissions (
      id INT AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(100) UNIQUE NOT NULL,
      description TEXT,
      category VARCHAR(100),
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`);

    await execute(`CREATE TABLE IF NOT EXISTS role_permissions (
      id INT AUTO_INCREMENT PRIMARY KEY,
      role_id INT NOT NULL,
      permission_id INT NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (role_id) REFERENCES roles(id) ON DELETE CASCADE,
      FOREIGN KEY (permission_id) REFERENCES permissions(id) ON DELETE CASCADE,
      UNIQUE KEY unique_role_permission (role_id, permission_id)
    )`);

    await execute(`CREATE TABLE IF NOT EXISTS users (
      id INT AUTO_INCREMENT PRIMARY KEY,
      username VARCHAR(50) UNIQUE NOT NULL,
      email VARCHAR(100) UNIQUE NOT NULL,
      password VARCHAR(255) NOT NULL,
      first_name VARCHAR(50),
      last_name VARCHAR(50),
      role_id INT NOT NULL,
      team_id INT NULL,
      is_active BOOLEAN DEFAULT TRUE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      FOREIGN KEY (role_id) REFERENCES roles(id)
    )`);

    await execute(`CREATE TABLE IF NOT EXISTS teams (
      id INT AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(100) NOT NULL,
      description TEXT,
      team_leader_id INT,
      created_by INT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      FOREIGN KEY (team_leader_id) REFERENCES users(id),
      FOREIGN KEY (created_by) REFERENCES users(id)
    )`);

    await execute(`CREATE TABLE IF NOT EXISTS expenses (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      team_id INT NULL,
      amount DECIMAL(10,2) NOT NULL,
      description TEXT,
      category VARCHAR(100),
      date DATE NOT NULL,
      status ENUM('pending','approved','rejected') DEFAULT 'pending',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id)
    )`);

    await execute(`CREATE TABLE IF NOT EXISTS savings_goals (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      name VARCHAR(255) NOT NULL,
      target_amount DECIMAL(10,2) NOT NULL,
      current_amount DECIMAL(10,2) DEFAULT 0,
      target_date DATE,
      status ENUM('active', 'completed', 'cancelled') DEFAULT 'active',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id)
    )`);

    await execute(`CREATE TABLE IF NOT EXISTS budgets (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      team_id INT NULL,
      title VARCHAR(255) NOT NULL,
      category VARCHAR(100),
      amount DECIMAL(10,2) NOT NULL,
      description TEXT,
      start_date DATE,
      end_date DATE,
      period ENUM('daily','weekly','monthly','yearly','custom','month','year') DEFAULT 'monthly',
      status ENUM('active','inactive','completed') DEFAULT 'active',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id)
    )`);

    await execute(`CREATE TABLE IF NOT EXISTS planned_expenses (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      amount DECIMAL(10,2) NOT NULL,
      description TEXT,
      category VARCHAR(100),
      planned_date DATE NOT NULL,
      recurrence ENUM('none','once','daily','weekly','monthly','yearly') DEFAULT 'none',
      status ENUM('planned','pending','in_progress','completed','cancelled','paid') DEFAULT 'planned',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id)
    )`);

    await execute(`CREATE TABLE IF NOT EXISTS notifications (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      title VARCHAR(255) NOT NULL,
      message TEXT NOT NULL,
      type VARCHAR(50) DEFAULT 'info',
      is_read BOOLEAN DEFAULT FALSE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )`);

    // Incomes table
    await execute(`CREATE TABLE IF NOT EXISTS incomes (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      title VARCHAR(255),
      amount DECIMAL(10,2) NOT NULL,
      description TEXT,
      category VARCHAR(100),
      source VARCHAR(100),
      received_date DATE,
      date DATE,
      status ENUM('cleared','pending','received','active','inactive') DEFAULT 'cleared',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id)
    )`);

    // Planned purchases table (per-user wish list; status is a done flag)
    await execute(`CREATE TABLE IF NOT EXISTS planned_purchases (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      name VARCHAR(255),
      title VARCHAR(255),
      amount DECIMAL(10,2),
      planned_amount DECIMAL(10,2),
      quantity INT DEFAULT 1,
      description TEXT,
      category VARCHAR(100),
      due_date DATE,
      period VARCHAR(50),
      status TINYINT(1) DEFAULT 0,
      priority ENUM('low','medium','high') DEFAULT 'medium',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id)
    )`);

    // User settings table (key/value rows, one row per setting per user)
    await execute(`CREATE TABLE IF NOT EXISTS user_settings (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      setting_key VARCHAR(100) NOT NULL DEFAULT 'general',
      setting_value TEXT,
      currency VARCHAR(10) DEFAULT 'USD',
      theme VARCHAR(20) DEFAULT 'light',
      notifications_enabled BOOLEAN DEFAULT TRUE,
      email_notifications BOOLEAN DEFAULT FALSE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uniq_user_setting (user_id, setting_key),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )`);

    // Audit logs table
    await execute(`CREATE TABLE IF NOT EXISTS audit_logs (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT,
      action VARCHAR(100) NOT NULL,
      description TEXT,
      entity_type VARCHAR(50),
      entity_id INT,
      old_values JSON,
      new_values JSON,
      ip_address VARCHAR(45),
      user_agent TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id)
    )`);

    // System logs table
    await execute(`CREATE TABLE IF NOT EXISTS system_logs (
      id INT AUTO_INCREMENT PRIMARY KEY,
      level ENUM('info','warn','error','debug') DEFAULT 'info',
      message TEXT NOT NULL,
      source VARCHAR(100),
      metadata JSON,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`);

    // System settings table
    await execute(`CREATE TABLE IF NOT EXISTS system_settings (
      id INT AUTO_INCREMENT PRIMARY KEY,
      setting_key VARCHAR(100) UNIQUE NOT NULL,
      setting_value TEXT,
      description TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )`);

    // === Bring older databases up to the shape the app queries ===
    const columnExists = async (table, column) => {
      const [rows] = await pool.execute(
        `SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
        [dbConfig.database, table, column]
      );
      return rows.length > 0;
    };

    const addColumn = async (table, column, definition) => {
      if (await columnExists(table, column)) return;
      // DDL cannot take placeholders for identifiers; the text protocol is used so
      // that statements such as SHOW COLUMNS ... LIKE ? work at all.
      await pool.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${definition}`);
    };

    const changeColumn = async (table, column, definition) => {
      if (await columnExists(table, column)) {
        await pool.query(`ALTER TABLE \`${table}\` MODIFY COLUMN \`${column}\` ${definition}`);
      }
    };

    await addColumn('expenses', 'status', "ENUM('pending','approved','rejected') DEFAULT 'pending' AFTER date");
    await addColumn('expenses', 'team_id', 'INT NULL AFTER user_id');
    await addColumn('budgets', 'team_id', 'INT NULL AFTER user_id');
    await changeColumn('budgets', 'period', "ENUM('daily','weekly','monthly','yearly','custom','month','year') DEFAULT 'monthly'");
    await changeColumn('budgets', 'title', 'VARCHAR(255) NULL');
    await addColumn('planned_expenses', 'planned_date', 'DATE AFTER category');
    await addColumn('planned_expenses', 'recurrence', "ENUM('none','once','daily','weekly','monthly','yearly') DEFAULT 'none' AFTER status");
    await changeColumn('planned_expenses', 'status', "ENUM('planned','pending','in_progress','completed','cancelled','paid') DEFAULT 'planned'");
    await addColumn('incomes', 'title', 'VARCHAR(255) AFTER user_id');
    await addColumn('incomes', 'received_date', 'DATE AFTER source');
    await changeColumn('incomes', 'status', "ENUM('cleared','pending','received','active','inactive') DEFAULT 'cleared'");
    await changeColumn('incomes', 'date', 'DATE NULL');
    await addColumn('planned_purchases', 'title', 'VARCHAR(255) AFTER user_id');
    await addColumn('planned_purchases', 'planned_amount', 'DECIMAL(10,2) AFTER amount');
    await addColumn('planned_purchases', 'quantity', 'INT DEFAULT 1 AFTER planned_amount');
    await addColumn('planned_purchases', 'period', 'VARCHAR(50) AFTER quantity');
    await changeColumn('planned_purchases', 'status', 'TINYINT(1) DEFAULT 0');
    await changeColumn('planned_purchases', 'name', 'VARCHAR(255) NULL');
    await addColumn('audit_logs', 'description', 'TEXT AFTER action');
    await addColumn('permissions', 'category', 'VARCHAR(100) AFTER description');
    await addColumn('user_settings', 'setting_key', "VARCHAR(100) NOT NULL DEFAULT 'general' AFTER user_id");
    await addColumn('user_settings', 'setting_value', 'TEXT AFTER setting_key');

    // user_settings must allow several settings per user: add the composite
    // unique key first (the foreign key can use it, being leftmost on user_id),
    // then drop the old single-column unique that overwrote each setting.
    const [userSettingKeys] = await pool.execute(
      `SELECT INDEX_NAME AS n, GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS cols
       FROM information_schema.STATISTICS
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'user_settings'
       GROUP BY INDEX_NAME`,
      [dbConfig.database]
    );
    const hasComposite = userSettingKeys.some(k => k.cols === 'user_id,setting_key');
    if (!hasComposite && (await columnExists('user_settings', 'setting_key'))) {
      await pool.query('ALTER TABLE user_settings ADD UNIQUE KEY uniq_user_setting (user_id, setting_key)');
    }
    for (const key of userSettingKeys.filter(k => k.cols === 'user_id' && k.n !== 'PRIMARY')) {
      if (key.n === 'uniq_user_setting') continue;
      await pool.query(`ALTER TABLE user_settings DROP INDEX \`${key.n}\``);
    }

    // === Default Data Section ===
    await execute(`INSERT IGNORE INTO roles (id,name,description) VALUES
      (1,'super_admin','Full system access'),
      (2,'admin','Administrative access'),
      (3,'team_leader','Team management access'),
      (4,'team_member','Team member access'),
      (5,'individual_user','Individual user access')`);

    await execute(`INSERT IGNORE INTO permissions (id,name,description) VALUES
      (1,'user_manage','Manage users'),
      (2,'team_manage','Manage teams'),
      (3,'budget_manage','Manage budgets'),
      (4,'expense_manage','Manage expenses'),
      (5,'savings_manage','Manage savings'),
      (6,'report_view','View reports'),
      (7,'system_manage','Manage system settings')`);

    await execute(`INSERT IGNORE INTO role_permissions (role_id,permission_id) VALUES
      (1,1),(1,2),(1,3),(1,4),(1,5),(1,6),(1,7),
      (2,1),(2,2),(2,3),(2,4),(2,5),(2,6),
      (3,2),(3,3),(3,4),(3,5),(3,6),
      (4,4),(4,5),(4,6),
      (5,3),(5,4),(5,5),(5,6)`);

    // console.log('Database tables initialized successfully');

  } catch (error) {
    console.error('Error initializing database:', error.message);
    throw error;
  }
};

module.exports = {
  pool,
  query,
  execute,
  getConnection: () => pool.getConnection(),
  testConnection,
  initDatabase
};

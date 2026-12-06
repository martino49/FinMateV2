// scripts/smoke-test.js
// Module-contract guard: asserts every module loads, the route files are all
// mounted, the roles the auth layer redirects to match appConfig, and that every
// res.render() / include() target actually exists on disk. No database needed.
// Run: node scripts/smoke-test.js
const path = require('path');
const fs = require('fs');
const assert = require('assert');

const root = path.join(__dirname, '..');
const failures = [];
let passed = 0;

function check(name, fn) {
  try {
    fn();
    passed += 1;
  } catch (err) {
    failures.push(`${name}: ${err.message}`);
  }
}

function ok(cond, msg) { assert.ok(cond, msg); }
function isType(value, type, msg) { assert.strictEqual(typeof value, type, msg); }

const walk = (dir, filter) => fs.readdirSync(dir, { withFileTypes: true })
  .flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return walk(p, filter);
    return filter(p) ? [p] : [];
  });

const jsFiles = (dir) => walk(dir, (f) => f.endsWith('.js'));

// --- config layer ---
check('config/db', () => {
  const db = require('../config/db');
  ok(db.pool, 'exports pool');
  isType(db.query, 'function', 'db.query must be a function');
  isType(db.execute, 'function', 'db.execute must be a function');
  isType(db.testConnection, 'function', 'db.testConnection must be a function');
  isType(db.initDatabase, 'function', 'db.initDatabase must be a function');
});

check('config/appConfig roles', () => {
  const { ROLES, PERMISSIONS } = require('../config/appConfig');
  const expected = ['SUPER_ADMIN', 'ADMIN', 'TEAM_LEADER', 'TEAM_MEMBER', 'INDIVIDUAL_USER'];
  for (const key of expected) ok(ROLES[key], `ROLES.${key} missing`);
  ok(Object.values(PERMISSIONS).length >= 15, 'PERMISSIONS looks empty');
});

check('config/jwt', () => {
  const { generateToken, verifyToken } = require('../config/jwt');
  isType(generateToken, 'function', 'generateToken must be a function');
  isType(verifyToken, 'function', 'verifyToken must be a function');
});

// --- middlewares ---
check('middlewares/authMiddleware', () => {
  const { authenticate, authorize, requireRole, requireAnyRole } = require('../middlewares/authMiddleware');
  for (const m of [authenticate, authorize, requireRole, requireAnyRole]) isType(m, 'function', 'must export a function');
});

check('middlewares/securityMiddleware', () => {
  const { apiLimiter, authLimiter, sanitizeInput, extraHeaders } = require('../middlewares/securityMiddleware');
  for (const m of [sanitizeInput, extraHeaders]) isType(m, 'function', 'must export a function');
  for (const m of [apiLimiter, authLimiter]) ok(m, 'rate limiter missing');
});

check('middlewares/validateMiddleware', () => {
  const { validate, validateExpense } = require('../middlewares/validateMiddleware');
  isType(validate, 'function', 'validate must be a function');
  isType(validateExpense, 'function', 'validateExpense must be a function');
});

// --- the modules a running server loads ---
check('controllers/authController', () => {
  const authController = require('../controllers/authController');
  for (const m of ['getLogin', 'postLogin', 'getRegister', 'postRegister', 'logout', 'getProfile', 'updateProfile', 'changePassword']) {
    isType(authController[m], 'function', `authController.${m} must exist (authRoutes mounts it)`);
  }
});

const mounted = {
  '/auth': 'authRoutes',
  '/super-admin': 'superAdminRoutes',
  '/admin': 'adminRoutes',
  '/team-leader': 'teamLeaderRoutes',
  '/team-member': 'teamMemberRoutes',
  '/user': 'individualUserRoutes',
  '/': 'indexRoutes'
};
for (const [mount, file] of Object.entries(mounted)) {
  check(`routes/${file} mounts at ${mount}`, () => {
    const router = require(`../routes/${file}`);
    ok(router && typeof router === 'function' && router.stack, `${file} must export an express router`);
    const serverSrc = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
    ok(serverSrc.includes(`require('./routes/${file}')`), `server.js does not mount ${file}`);
    ok(router.stack.some(l => l.route), `${file} registers no routes`);
  });
}

// --- role map in authController must cover every role in appConfig ---
check('login redirects cover every role', () => {
  const { ROLES } = require('../config/appConfig');
  const src = fs.readFileSync(path.join(root, 'controllers/authController.js'), 'utf8');
  for (const role of Object.values(ROLES)) {
    ok(src.includes(`'${role}':`), `redirectPaths has no entry for role '${role}' (role mapping gap)`);
  }
});

// --- views and includes referenced by the code must exist ---
check('every rendered view exists', () => {
  const missing = [];
  for (const f of jsFiles(path.join(root, 'routes'))) {
    const src = fs.readFileSync(f, 'utf8');
    const re = /res\.render\(\s*['"]([^'"]+)['"]/g;
    let m;
    while ((m = re.exec(src))) {
      if (!fs.existsSync(path.join(root, 'views', m[1] + '.ejs'))) missing.push(`${path.relative(root, f)} -> views/${m[1]}.ejs`);
    }
  }
  ok(missing.length === 0, `rendered views missing on disk: ${missing.join(', ')}`);
});

check('every included view exists', () => {
  const missing = [];
  for (const f of walk(path.join(root, 'views'), (p) => p.endsWith('.ejs'))) {
    const src = fs.readFileSync(f, 'utf8');
    const re = /include\(\s*['"]([^'"]+)['"]/g;
    let m;
    while ((m = re.exec(src))) {
      const target = path.resolve(path.dirname(f), m[1]);
      if (!fs.existsSync(target) && !fs.existsSync(target + '.ejs')) {
        missing.push(`${path.relative(root, f)} -> ${m[1]}`);
      }
    }
  }
  ok(missing.length === 0, `includes missing on disk: ${missing.join(', ')}`);
});

check('no empty source files', () => {
  const empty = walk(root, (f) => f.endsWith('.js') || f.endsWith('.ejs'))
    .filter(f => !f.includes(`${path.sep}node_modules${path.sep}`) && !f.includes(`${path.sep}.git${path.sep}`))
    .filter(f => fs.statSync(f).size === 0)
    .map(f => path.relative(root, f));
  ok(empty.length === 0, `empty files: ${empty.join(', ')}`);
});

// --- request-object contract: the auth layer puts id and role_name on req.user ---
check('no req.user.role / req.user.userId (use role_name / id)', () => {
  const bad = jsFiles(path.join(root, 'routes'))
    .concat(jsFiles(path.join(root, 'controllers')))
    .filter(f => /req\.user\.(role\b|userId\b)/.test(fs.readFileSync(f, 'utf8')))
    .map(f => path.relative(root, f));
  ok(bad.length === 0, `refers to fields the auth middleware never sets: ${bad.join(', ')}`);
});

// --- no dead requires: every required local file must resolve ---
check('all local requires resolve', () => {
  const broken = [];
  const ownFiles = jsFiles(root).filter(f => !f.includes(`${path.sep}node_modules${path.sep}`) && !f.includes('smoke-test.js'))
    .concat([path.join(root, 'server.js')]);
  for (const f of ownFiles) {
    const src = fs.readFileSync(f, 'utf8');
    const re = /require\(\s*['"](\.[^'"]+)['"]\s*\)/g;
    let m;
    while ((m = re.exec(src))) {
      const target = path.resolve(path.dirname(f), m[1]);
      const resolves = [target, target + '.js', path.join(target, 'index.js')].some(c => fs.existsSync(c) && fs.statSync(c).isFile());
      if (!resolves) broken.push(`${path.relative(root, f)} -> ${m[1]}`);
    }
  }
  ok(broken.length === 0, `unresolvable requires: ${broken.join(', ')}`);
});

// --- summary ---
console.log(`smoke-test: ${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.log('\nFAILURES:');
  failures.forEach((f) => console.log(` - ${f}`));
  process.exit(1);
}
console.log('ALL MODULE CONTRACTS OK');
process.exit(0);
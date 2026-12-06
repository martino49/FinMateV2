# FinMateV2 — Improvement & Feature Plan

Source: full feature audit (2026-12-05). 213 routes, 24 controllers, 68 views, 7 roles-mapped mount groups.

## How to read the status
- **IMPLEMENTED** — real DB work, real view
- **PARTIAL** — works but with a defect listed
- **STUB** — route exists, does nothing (redirect or fake-success POST)
- **BROKEN** — references a missing column/model/view, or would throw

## A. Needs improvement (fix what's broken)

### A1. Blocking bugs
| # | Problem | Where | Fix |
|---|---|---|---|
| 1 | Planned expenses create is unwritable: form posts `title/planned_amount/quantity/period`, handler reads `amount/planned_date/recurrence`; `planned_date` is NOT NULL and never posted | `individualUserRoutes.js:1403-1415`, `views/individualUser/planned-expenses/add.ejs:57-94` | Align field names with the columns (10 min) |
| 2 | Planned expenses edit + delete links 404 — neither route exists, `edit.ejs` is an orphan | `planned-expenses/list.ejs:82,85` | Add 2 routes (15 min) |
| 3 | Upcoming-expenses edit form posts to `/update/`, route is `/edit/` → every save 404s | `upcoming-expenses/edit.ejs:53` | 1 line |
| 4 | Notification badge always 0: destructures the first row then indexes `[0]` | `individualUserRoutes.js:633-639`, `:689-695` | 2 lines |
| 5 | `authLimiter` imported but never applied — README/docs claim 10 req/15 min on auth | `authRoutes.js:6,11-16` | 2 lines |
| 6 | `GET /` never redirects a logged-in user (no global authenticate) | `indexRoutes.js:5-24` | ~10 min |

### A2. Shipped but fake (the highest-value work)
| # | Problem | Where |
|---|---|---|
| 7 | **Team leader: 47 of 56 routes are no-ops** — all budget/member/report CRUD is a redirect or a POST reporting success with zero writes | `teamLeaderRoutes.js:95-312` |
| 8 | **Team leader dashboard passes hardcoded literals** (`activeMembers: 8`, `totalSpent: 2890.50`, 3 fake rows dated 2024) | `teamLeaderRoutes.js:11-52` |
| 9 | **Team member expenses/planned-expenses write nothing** (JSON stubs), dashboard fetches 3 nonexistent API routes → all panels 0 | `teamMemberRoutes.js:38-56`, `dashboard.ejs:211,230,252` |
| 10 | **Admin team create/edit/view**: 3 GET handlers redirect without rendering; no form posts to create → teams uncreatable in the UI | `adminRoutes.js:711-727`, `:867-882`, `:969-1015` |
| 11 | **Analytics dashboard is hardcoded mock**: the route computes 5 real SQL queries and passes the data, but `analytics/dashboard.ejs` (50KB) has zero bindings (`user@example.com`, 41 hardcoded `Ksh`) | `individualUserRoutes.js:1936-2253`, `views/individualUser/analytics/dashboard.ejs` |
| 12 | **audit_logs / system_logs / system_settings / system-settings pages are readers with no writers** — Super Admin pages render empty forever; backups fake success | `superAdminRoutes.js:184,1071,1126,1235`, `config/seed.js` |
| 13 | Super-admin dashboard queries 2 nonexistent tables (`payments`, `sessions`) → 2 cards hardwired 0 | `superAdminRoutes.js:65,87` |
| 14 | Budget period stats always 0: CASE compares `'Daily'` vs enum `daily` | `adminRoutes.js:1073-1076` |
| 15 | Settings POST ignores 4 of 5 collected fields (notifications, report frequency) | `individualUserRoutes.js:1790-1815` |
| 16 | Auth role checks read `req.user.role` (undefined) in places | `adminRoutes.js:1354,1368,1383` |

### A3. Dead code to remove (nothing requires them)
- `models/{Budget,Expense,Notification,User}.js` — zero callers
- `controllers/{admin,individualUser,teamLeader,teamMember,superAdmin}/*` **except** `authController` — several render views that don't exist
- `utils/emailSender.js` — never required, and calls a misspelled `nodemailer.createTransporter`

## B. Features you can add (ranked)

| # | Feature | Why it's cheap | Effort |
|---|---|---|---|
| **B1** | **Team-scoped expense approval workflow** | `expenses.team_id` + `status ENUM('pending','approved','rejected')` already exist; team-leader approve/reject shells already exist | M |
| B2 | **Notification engine** | Table has 2 writers today (password events); one 20-line helper + calls from limit check and approvals makes the promised "real-time alerts" real | S |
| B3 | **Audit trail** | `audit_logs` ships with JSON `old_values`/`new_values`/ip columns; list/export pages fully built — add one writeAuditLog call per mutation | S |
| B4 | **Budget-limit enforcement + alerts** | `daily_expense_limit` is stored, dashboard computes progress; only enforcement is missing | S |
| B5 | **Savings auto-completion & projections** | `status ENUM('active','completed')`, only 'active' written; one trigger on deposit | XS |
| B6 | **Planned-expense → expense conversion** (recurring bills) | `recurrence` + paid status never read; both tables exist per-user | S |
| B7 | **Persist the settings the schema stores** (`currency`, `theme`, notification toggles) | Columns exist, form collects them, handler drops them | S |
| B8 | Team-shared budgets/expenses readers | `team_id` written by admin only, no query reads it | S |
| B9 | Self-service teams + invite links | Full 9-task plan at `docs/2026-08-31-self-service-teams.md`; needs `invite_token` column | M |
| B10 | Permission-matrix enforcement | `role_permissions` CRUD works; no middleware reads it (auth is hardcoded role strings) | S |

## Recommended order
1. A1 (6 blocking bugs — under 1 hour total)
2. A2 items 7-10 (make team-leader and team-member real — the largest fake surface)
3. A3 cleanup
4. B1 → B3 (the three schema-ready features)
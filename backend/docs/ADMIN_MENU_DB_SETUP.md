# Admin Menu DB Setup

Checked against the current code in this repo and the live MySQL schemas on `2026-04-06`.

This document describes what the current backend actually does, not the intended future-state architecture.

## Runtime DB Layout

The current backend has one explicit cross-database runtime constant:

- `ADMIN_DB_NAME`
  Default: `admin`
  Used by the rate-limit settings service and the admin rate-limit update endpoint.

The main app connection still points to:

- `DB_NAME`
  Current live value: `livekiosk`
  Used for most app, admin, kiosk, loan, audit, and journey queries in the current code.

There is no active runtime constant named `MAIN_DB_NAME` or `KIOSK_DB_NAME` in this repo.

Code references:

- [server.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/server.js#L672)
- [db.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/db.js#L147)
- [rateLimitService.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/services/rateLimitService.js#L173)
- [adminRoutes.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/routes/adminRoutes.js#L776)

## What Is Actually Split Across Databases

### `admin` DB

Confirmed in live MySQL:

- `admin.admins`
- `admin.admin_audit_logs`
- `admin.admin_approval_requests`
- `admin.rate_limit_settings`

But in current backend code:

- `rate_limit_settings` is read and updated through `ADMIN_DB_NAME`
- `admins` is queried through the main `db` connection
- `admin_audit_logs` is written and queried through the main `db` connection
- `admin_approval_requests` is created and validated through the main `db` connection

So the current codebase is only partially using the `admin` database.

Code references:

- [rateLimitService.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/services/rateLimitService.js#L173)
- [adminRoutes.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/routes/adminRoutes.js#L41)
- [adminRoutes.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/routes/adminRoutes.js#L305)
- [server.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/server.js#L2733)
- [server.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/server.js#L7037)

### `kiosk` DB

Confirmed in live MySQL:

- `kiosk.kiosks`
- `kiosk.kiosk_heartbeats`
- `kiosk.kiosk_setup_users`
- `kiosk.user_login_events`

But in current backend code:

- kiosk setup and kiosk heartbeat routes use unqualified table names through the main `db` connection
- `/api/kiosk/setup` is disabled at the app level in this client build
- no current code path was found that inserts into `user_login_events`
- no current code path was found that uses `kiosk_setup_users`

Code references:

- [adminRoutes.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/routes/adminRoutes.js#L350)
- [adminRoutes.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/routes/adminRoutes.js#L378)
- [server.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/server.js#L7212)

## Main DB Tables Used By Current Admin And Loan Flows

The following tables are actively referenced on the main app connection:

- `admins`
- `admin_audit_logs`
- `admin_approval_requests`
- `kiosks`
- `kiosk_heartbeats`
- `loan_applications`
- `loan_journeys`
- `journey_step_events`
- `payment_transactions`
- `payment_allocations`
- `collection_cases`
- `offer_decision_audit_logs`

Code references:

- [adminRoutes.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/routes/adminRoutes.js#L41)
- [adminRoutes.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/routes/adminRoutes.js#L451)
- [loanRoutes.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/routes/loanRoutes.js#L79)
- [loanRoutes.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/routes/loanRoutes.js#L169)
- [loanRoutes.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/routes/loanRoutes.js#L218)
- [server.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/server.js#L5697)

## Tables Mentioned In Earlier Notes But Not Used By Current Backend

These table names were not found in active backend query/write paths in this repo:

- `underwriting_rules`
- `bre_rules`
- `disbursal_operations`
- `disbursals`

Related note:

- `offer_decision_audit_logs` does exist and is actively written
- `loan_journeys` exists and is actively used
- `payment_transactions` exists and is actively used

Code references:

- [server.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/server.js#L5697)
- [loanRoutes.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/routes/loanRoutes.js#L786)
- [server.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/server.js#L2638)

## Current Menu-Relevant Reality

This section lists what the current backend can actually support from database writes and reads.

### Admin Controls

Current backend expectation:

- Reads and writes `admins` on the main DB connection
- Not currently routed to `admin.admins`

Code references:

- [adminRoutes.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/routes/adminRoutes.js#L41)
- [adminRoutes.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/routes/adminRoutes.js#L93)
- [adminRoutes.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/routes/adminRoutes.js#L253)

### Audit Log

Current backend expectation:

- Reads and writes `admin_audit_logs` on the main DB connection
- Not currently routed to `admin.admin_audit_logs`

Code references:

- [server.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/server.js#L2733)
- [adminRoutes.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/routes/adminRoutes.js#L305)

### Rate Limit Controls

Current backend expectation:

- Uses `admin.rate_limit_settings`
- This is the one admin area that is consistently routed through `ADMIN_DB_NAME`

Code references:

- [rateLimitService.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/services/rateLimitService.js#L173)
- [adminRoutes.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/routes/adminRoutes.js#L776)

### Stations

Current backend expectation:

- Reads `kiosks` on the main DB connection
- Writes `kiosk_heartbeats` on the main DB connection
- `/api/kiosk/setup` is disabled in this build
- no backend write path was found for `user_login_events`

Code references:

- [adminRoutes.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/routes/adminRoutes.js#L350)
- [adminRoutes.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/routes/adminRoutes.js#L378)
- [server.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/server.js#L7212)

### Loans

Current backend expectation:

- Uses `loan_applications`
- inserts happen in `/api/apply-loan`

Code references:

- [loanRoutes.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/routes/loanRoutes.js#L636)
- [adminRoutes.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/routes/adminRoutes.js#L854)

### Journey Monitor

Current backend expectation:

- Uses `journey_step_events`
- writes already exist in current code

Code references:

- [loanRoutes.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/routes/loanRoutes.js#L79)
- [supportRoutes.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/routes/supportRoutes.js#L323)

### Repayment Operations

Current backend expectation:

- uses `payment_transactions`
- uses `payment_allocations`
- allocation rows are written after successful payment processing

Code references:

- [server.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/server.js#L2638)
- [loanRoutes.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/routes/loanRoutes.js#L103)
- [loanRoutes.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/routes/loanRoutes.js#L169)

### Collections

Current backend expectation:

- uses `collection_cases`
- rows are created or updated from loan repayment state refresh logic

Code references:

- [loanRoutes.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/routes/loanRoutes.js#L178)
- [loanRoutes.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/routes/loanRoutes.js#L218)

### Underwriting / BRE

Current backend expectation:

- current backend writes to `offer_decision_audit_logs`
- no active backend dependency was found on `underwriting_rules` or `bre_rules`

Code references:

- [server.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/server.js#L5697)

### Disbursal Operations

Current backend expectation:

- current backend loan flow uses `loan_journeys`
- no active backend dependency was found on `disbursal_operations` or `disbursals`

Code references:

- [loanRoutes.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/routes/loanRoutes.js#L786)
- [loanRoutes.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/routes/loanRoutes.js#L953)

## Live Reality Check

These counts were verified against live MySQL on `2026-04-06`.

```sql
SELECT COUNT(*) FROM `admin`.`admins`;                 -- 2
SELECT COUNT(*) FROM `admin`.`admin_audit_logs`;       -- 75
SELECT COUNT(*) FROM `kiosk`.`kiosks`;                 -- 1
SELECT COUNT(*) FROM `kiosk`.`user_login_events`;      -- 0
SELECT COUNT(*) FROM `livekiosk`.`loan_applications`;  -- 0
SELECT COUNT(*) FROM `livekiosk`.`journey_step_events`;-- 0
SELECT COUNT(*) FROM `livekiosk`.`payment_allocations`;-- 0
SELECT COUNT(*) FROM `livekiosk`.`collection_cases`;   -- 0
SELECT COUNT(*) FROM `livekiosk`.`offer_decision_audit_logs`; -- 706
SELECT COUNT(*) FROM `livekiosk`.`loan_journeys`;      -- 2
```

## What Is Missing Or Empty In Practice

These are the gaps that matter for current behavior:

- `loan_applications` exists in `livekiosk` but has no rows
- `journey_step_events` exists in `livekiosk` but has no rows
- `payment_allocations` exists in `livekiosk` but has no rows
- `collection_cases` exists in `livekiosk` but has no rows
- `kiosk.user_login_events` exists but has no rows
- `admins` and `admin_audit_logs` exist in both `admin` and `livekiosk`, but current code still uses the main connection for those tables

## Correct Setup Guidance For This Repo

If the goal is to make the current backend work without changing code, the practical setup is:

1. Keep `DB_NAME=livekiosk` populated with the tables the current routes already query directly.
2. Keep `ADMIN_DB_NAME=admin` populated for `rate_limit_settings`.
3. Do not rely on `admin.admins` or `admin.admin_audit_logs` alone unless the code is updated to query them via `executeOnDatabase` and `queryOnDatabase`.
4. Do not rely on `kiosk.kiosks` or `kiosk.user_login_events` alone unless the code is updated to use a dedicated kiosk DB connection.
5. Use the existing write paths that already exist for:
   - `loan_applications`
   - `journey_step_events`
   - `payment_transactions`
   - `payment_allocations`
   - `collection_cases`
   - `offer_decision_audit_logs`
   - `loan_journeys`

## Future-State Note

If you want a clean three-database architecture, the code still needs to be updated so that:

- admin routes query `admin.admins`, `admin.admin_audit_logs`, and `admin.admin_approval_requests`
- kiosk routes query `kiosk.kiosks`, `kiosk.kiosk_heartbeats`, and `kiosk.user_login_events`
- the app defines and consistently uses explicit runtime DB names for main, admin, and kiosk scopes

Until then, the safest description of the current system is:

- `rate_limit_settings` is truly split to `admin`
- most other admin and kiosk tables are still treated as main-DB tables by runtime code

## Migration Plan

This is the shortest practical path to make the three-database architecture real in this repo.

### 1. Add Explicit Runtime DB Names

In [server.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/server.js#L672), add:

- `MAIN_DB_NAME` defaulting to `process.env.DB_NAME || 'livekiosk'`
- `KIOSK_DB_NAME` defaulting to `process.env.KIOSK_DB_NAME || 'kiosk'`

Then add small helpers similar to the existing webhook helpers:

- `queryMainDb`
- `executeMainDb`
- `queryAdminDb`
- `executeAdminDb`
- `queryKioskDb`
- `executeKioskDb`

Use `db.queryOnDatabase(...)` and `db.executeOnDatabase(...)` for those helpers.

### 2. Move Admin Table Reads And Writes To `ADMIN_DB_NAME`

Update [adminRoutes.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/routes/adminRoutes.js#L38) so these routes stop using plain `db.query` and `db.execute` for admin tables:

- `/api/admin/login`
- `/api/admin/create`
- `/api/admin/update-profile`
- `/api/admin/toggle-status`
- `/api/admin/reset-password`
- `/api/admin/delete`
- `/api/admin/admins`
- `/api/admin/bulk`

Tables to move to `ADMIN_DB_NAME`:

- `admins`
- `admin_audit_logs`
- `admin_approval_requests`

That means replacing main-DB calls with `queryOnDatabase(ADMIN_DB_NAME, ...)` and `executeOnDatabase(ADMIN_DB_NAME, ...)`.

### 3. Move Audit And Approval Helpers To `ADMIN_DB_NAME`

Update these shared helpers in [server.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/server.js#L2735):

- `logAudit`
- approval request create/validate flow around [server.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/server.js#L7037)

Those helpers currently write and validate against unqualified tables on the main DB. They should be changed to use:

- `executeOnDatabase(ADMIN_DB_NAME, ...)`
- `queryOnDatabase(ADMIN_DB_NAME, ...)`

This step is important because even if route handlers are migrated, shared helpers will still leak data into `livekiosk` unless they are updated too.

### 4. Move Kiosk Table Reads And Writes To `KIOSK_DB_NAME`

Update kiosk-facing logic in [adminRoutes.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/routes/adminRoutes.js#L350) and [adminRoutes.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/routes/adminRoutes.js#L378):

- `/api/kiosk/setup`
- `/api/kiosk/heartbeat`
- kiosk list/report queries under `/api/admin/kiosks` and kiosk report sections

Tables to move to `KIOSK_DB_NAME`:

- `kiosks`
- `kiosk_heartbeats`
- `user_login_events`
- `kiosk_setup_users` if that table is kept

Also update any kiosk ID resolver helper passed into `registerAdminRoutes(...)` so it reads kiosks from `KIOSK_DB_NAME`, not from the main DB.

### 5. Decide What Stays In Main DB

Keep these in `MAIN_DB_NAME` unless there is a deliberate product change:

- `users`
- `loan_applications`
- `loan_journeys`
- `journey_step_events`
- `payment_transactions`
- `payment_allocations`
- `collection_cases`
- `offer_decision_audit_logs`

This matches the current domain split and avoids coupling loan operations to the admin or kiosk schemas.

### 6. Fix Cross-DB Reporting Queries

Some admin endpoints currently assume kiosk and admin tables are in the same DB as loans. After the split, these reports need either:

- separate queries merged in Node.js, or
- fully qualified cross-database joins such as ``kiosk.kiosks`` with ``livekiosk.loan_applications``

Review these report areas in [adminRoutes.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/routes/adminRoutes.js#L942):

- kiosk performance reports
- application reports joined to kiosks
- admin activity reports

This is the main place where the migration will otherwise break existing admin screens.

### 7. Re-enable Or Replace Kiosk Setup Intentionally

Right now `/api/kiosk/setup` is disabled in [server.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/server.js#L7212).

To make the kiosk DB operational in practice, choose one:

1. Remove the disabling middleware and keep the current route, migrated to `KIOSK_DB_NAME`.
2. Keep it disabled and provide a separate provisioning path for kiosk creation.

Without this decision, `kiosk.kiosks` may exist but still not receive operational writes from this app build.

### 8. Add Missing `user_login_events` Writes

No current code path was found inserting into `user_login_events`.

To make the `Stations` tab meaningful, add an insert on successful user login from kiosk flows, most likely in the auth flow after kiosk identity is resolved. The insert should target `KIOSK_DB_NAME.user_login_events`.

### 9. Migrate Existing Data Or Standardize On New Schemas

Because `admins`, `admin_audit_logs`, `admin_approval_requests`, `kiosks`, and `kiosk_heartbeats` already exist in `livekiosk`, do one of these before cutting over:

1. Copy historical rows from `livekiosk` into `admin` and `kiosk`, then switch code.
2. Accept a clean cutover date and start new writes only in the target DBs.

Do not leave duplicate active write paths in both places.

### 10. Final Verification Checklist

After migration, verify all of these:

- admin login reads from `admin.admins`
- admin audit logs are written only to `admin.admin_audit_logs`
- approval OTP flow uses only `admin.admin_approval_requests`
- kiosk setup and heartbeat write only to `kiosk.kiosks` and `kiosk.kiosk_heartbeats`
- user kiosk logins write to `kiosk.user_login_events`
- loan and journey flows continue writing only to `livekiosk`
- admin reports still work with the new cross-database boundaries

---

## Complete Database & Table Structure Reference

> This section is a full reference for every database, table, view, and column the admin can use to inspect backend data. Schema source: [schema.sql](file:///Users/ravi/projects/kiosk/kiosk-frontend/backend/schema.sql) and [kiosk_prod_schema.sql](file:///Users/ravi/projects/kiosk/kiosk-frontend/backend/db/kiosk_prod_schema.sql).

### Databases Overview

| # | Database | Purpose | Engine | Status |
|---|----------|---------|--------|--------|
| 1 | `admin` | Admin users, audit logs, approval workflows, rate-limit config | MySQL / InnoDB | **Live** – partially used by current code |
| 2 | `livekiosk` | Main app DB – users, loans, journeys, payments, verifications, OTPs | MySQL / InnoDB | **Live** – primary runtime DB (`DB_NAME`) |
| 3 | `kiosk` | Kiosk stations, heartbeats, login events | MySQL / InnoDB | **Live** – tables exist but mostly read-only in current code |
| 4 | `kiosk_prod` | Production-ready normalised schema for the full loan lifecycle | MySQL / InnoDB | **Schema ready** – future target architecture |

---

### DATABASE 1 — `admin`

Used for admin-side governance. Env var: `ADMIN_DB_NAME` (default `admin`).

#### Table: `admin.admins`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | INT | PK, AUTO_INCREMENT | Admin user ID |
| `username` | VARCHAR(50) | UNIQUE, NOT NULL | Login username |
| `password_hash` | VARCHAR(255) | NOT NULL | bcrypt hash |
| `mobile_number` | VARCHAR(15) | UNIQUE, NOT NULL | Admin mobile |
| `role` | ENUM('SUPER_ADMIN','SUPPORT_ADMIN','VIEW_ONLY') | DEFAULT 'VIEW_ONLY' | Access level |
| `permissions` | JSON | NULL | Granular permission overrides |
| `is_active` | BOOLEAN | DEFAULT TRUE | Active toggle |
| `expires_at` | DATETIME | NULL | Auto-expiry for temp access |
| `session_version` | INT | DEFAULT 1 | Bumped on password reset to invalidate tokens |
| `created_at` | TIMESTAMP | DEFAULT CURRENT_TIMESTAMP | Record created |

**Admin check queries:**
```sql
SELECT * FROM admin.admins;
SELECT id, username, role, is_active, expires_at FROM admin.admins WHERE is_active = TRUE;
```

#### Table: `admin.admin_audit_logs`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | INT | PK | Log entry ID |
| `performed_by` | VARCHAR(100) | NOT NULL | Admin who performed action |
| `target_admin` | VARCHAR(100) | NULL | Admin affected |
| `action` | VARCHAR(100) | NOT NULL | Action name (e.g. `LOGIN`, `CREATE_ADMIN`, `DELETE_ADMIN`) |
| `details` | JSON | NULL | Action payload |
| `ip_address` | VARCHAR(64) | NULL | Source IP |
| `user_agent` | VARCHAR(512) | NULL | Browser/client |
| `before_state` | JSON | NULL | State before change |
| `after_state` | JSON | NULL | State after change |
| `state_diff` | JSON | NULL | Computed diff |
| `created_at` | TIMESTAMP | DEFAULT CURRENT_TIMESTAMP | When it happened |

**Indexes:** `idx_admin_audit_created_at`, `idx_admin_audit_action`

**Admin check queries:**
```sql
SELECT * FROM admin.admin_audit_logs ORDER BY created_at DESC LIMIT 50;
SELECT action, COUNT(*) AS cnt FROM admin.admin_audit_logs GROUP BY action;
```

#### Table: `admin.admin_approval_requests`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | INT | PK | Request ID |
| `action` | VARCHAR(64) | NOT NULL | What needs approval |
| `target_admin_id` | INT | NULL | Admin being acted upon |
| `requested_by` | VARCHAR(100) | NOT NULL | Who initiated |
| `second_approver` | VARCHAR(100) | NOT NULL | Who must approve |
| `otp_code` | VARCHAR(12) | NOT NULL | Approval OTP |
| `status` | ENUM('PENDING','APPROVED','EXPIRED','USED') | DEFAULT 'PENDING' | Workflow state |
| `expires_at` | TIMESTAMP | NOT NULL | OTP expiry |
| `approved_at` | TIMESTAMP | NULL | When approved |
| `used_at` | TIMESTAMP | NULL | When consumed |
| `created_at` | TIMESTAMP | DEFAULT CURRENT_TIMESTAMP | Created |

**Admin check queries:**
```sql
SELECT * FROM admin.admin_approval_requests WHERE status = 'PENDING' AND expires_at > NOW();
```

#### Table: `admin.rate_limit_settings`

This is the **only** admin table consistently accessed via `ADMIN_DB_NAME` in current code.

| Column | Type | Description |
|--------|------|-------------|
| `setting_key` | VARCHAR | Rate limit rule identifier |
| `setting_value` | VARCHAR | Limit value |
| `updated_at` | TIMESTAMP | Last change |

**Admin check queries:**
```sql
SELECT * FROM admin.rate_limit_settings;
```

---

### DATABASE 2 — `livekiosk` (Main App DB)

Env var: `DB_NAME` (default `livekiosk`). This is where most runtime data lives.

#### Table: `livekiosk.users`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | INT | PK | User ID |
| `full_name` | VARCHAR(100) | NOT NULL | User name |
| `mobile_number` | VARCHAR(15) | UNIQUE, NOT NULL | Primary identifier |
| `pan_number` | VARCHAR(10) | NULL | PAN |
| `email` | VARCHAR(100) | UNIQUE | Email |
| `registered_at_kiosk_id` | INT | FK → kiosks(id) | Which kiosk they registered at |
| `registration_location` | VARCHAR(255) | NULL | Geo location string |
| `profile_pic_url` | VARCHAR(255) | NULL | Avatar |
| `is_blocked` | BOOLEAN | DEFAULT FALSE | Block flag |
| `risk_level` | ENUM('LOW','MEDIUM','HIGH') | DEFAULT 'LOW' | Risk tag |
| `admin_note` | TEXT | NULL | Internal notes |
| `created_at` | TIMESTAMP | DEFAULT CURRENT_TIMESTAMP | Registered |
| `updated_at` | TIMESTAMP | ON UPDATE | Last modified |

**Admin check queries:**
```sql
SELECT COUNT(*) AS total_users FROM livekiosk.users;
SELECT * FROM livekiosk.users WHERE is_blocked = TRUE;
SELECT risk_level, COUNT(*) FROM livekiosk.users GROUP BY risk_level;
```

#### Table: `livekiosk.loan_applications`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | INT | PK | Application ID |
| `user_id` | INT | FK → users(id), NOT NULL | Applicant |
| `initiated_at_kiosk_id` | INT | FK → kiosks(id), NULL | Source kiosk |
| `loan_amount` | DECIMAL(15,2) | NOT NULL | Requested amount |
| `interest_rate` | DECIMAL(5,2) | NOT NULL | Rate offered |
| `tenure_months` | INT | NOT NULL | Loan duration |
| `bank_name` | VARCHAR(100) | NOT NULL | Lender |
| `application_status` | ENUM('PENDING','APPROVED','REJECTED','DISBURSED') | DEFAULT 'PENDING' | Current status |
| `applied_at` | TIMESTAMP | DEFAULT CURRENT_TIMESTAMP | Submission time |
| `updated_at` | TIMESTAMP | ON UPDATE | Last change |

**Admin check queries:**
```sql
SELECT application_status, COUNT(*) FROM livekiosk.loan_applications GROUP BY application_status;
SELECT * FROM livekiosk.loan_applications WHERE application_status = 'PENDING' ORDER BY applied_at DESC;
```

#### Table: `livekiosk.loan_journeys`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | INT | PK | Journey ID |
| `loan_id` | VARCHAR(32) | UNIQUE, NOT NULL | Public loan reference |
| `user_id` | INT | FK → users(id) | Borrower |
| `mobile_number` | VARCHAR(15) | NULL | Phone |
| `email` | VARCHAR(255) | NOT NULL | Email |
| `customer_name` | VARCHAR(255) | NULL | Name |
| `customer_address` | TEXT | NULL | Address |
| `date_of_birth` | VARCHAR(50) | NULL | DOB |
| `pan_number` | VARCHAR(10) | NULL | PAN |
| `aadhaar_request_id` | VARCHAR(100) | NULL | DigiLocker ref |
| `aadhaar_last4` | VARCHAR(4) | NULL | Masked Aadhaar |
| `stage` | ENUM('EMAIL_AADHAAR_VERIFIED','SUMMARY_CONFIRMED','DISBURSEMENT_READY','DISBURSED') | DEFAULT 'EMAIL_AADHAAR_VERIFIED' | Progress stage |
| `sanctioned_amount` | DECIMAL(15,2) | NOT NULL | Approved amount |
| `processing_fee` | DECIMAL(15,2) | NOT NULL | Fee charged |
| `gst_amount` | DECIMAL(15,2) | NOT NULL | GST on fee |
| `final_disbursement` | DECIMAL(15,2) | NOT NULL | Net disbursed |
| `tenure_days` | INT | DEFAULT 30 | Tenure |
| `total_interest_charge` | DECIMAL(15,2) | DEFAULT 0 | Interest |
| `total_repayment_amount` | DECIMAL(15,2) | DEFAULT 0 | Total due |
| `repayment_date` | VARCHAR(32) | NULL | Due date |
| `bank_name` | VARCHAR(100) | NULL | Bank |
| `account_last4` | VARCHAR(4) | NULL | Account tail |
| `ifsc_code` | VARCHAR(11) | NULL | IFSC |
| `sanction_letter_html` | LONGTEXT | NULL | Letter content |
| `sanction_letter_sent_at` | DATETIME | NULL | When sent |
| `created_at` | TIMESTAMP | DEFAULT CURRENT_TIMESTAMP | Created |
| `updated_at` | TIMESTAMP | ON UPDATE | Modified |

**Admin check queries:**
```sql
SELECT stage, COUNT(*) FROM livekiosk.loan_journeys GROUP BY stage;
SELECT * FROM livekiosk.loan_journeys ORDER BY created_at DESC LIMIT 20;
```

#### Table: `livekiosk.journey_step_events`

Tracks every step a user takes through the loan application flow.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | INT | PK | Event ID |
| `journey_id` | INT | NOT NULL | FK to loan journey |
| `user_id` | INT | NOT NULL | FK to user |
| `step_code` | VARCHAR(64) | NOT NULL | Step identifier (e.g. `PAN_VERIFY`, `BANK_VERIFY`) |
| `step_number` | INT | DEFAULT 1 | Numeric step order |
| `event_type` | ENUM('ENTERED','SUBMITTED','VERIFIED','FAILED','SKIPPED','SAVED','RESUMED') | NOT NULL | What happened |
| `event_status` | ENUM('SUCCESS','FAILED','PENDING') | DEFAULT 'SUCCESS' | Outcome |
| `error_code` | VARCHAR(64) | NULL | Failure code |
| `event_message` | VARCHAR(255) | NULL | Human-readable message |
| `request_payload` | JSON | NULL | Input data |
| `response_payload` | JSON | NULL | Output data |
| `created_at` | TIMESTAMP | DEFAULT CURRENT_TIMESTAMP | When |

**Admin check queries:**
```sql
SELECT step_code, event_type, COUNT(*) FROM livekiosk.journey_step_events GROUP BY step_code, event_type;
SELECT * FROM livekiosk.journey_step_events WHERE event_status = 'FAILED' ORDER BY created_at DESC LIMIT 20;
```

#### Table: `livekiosk.loan_application_progress`

Saves the user's current step so they can resume later.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | INT | PK | Row ID |
| `user_id` | INT | FK → users(id) | User |
| `mobile_number` | VARCHAR(15) | UNIQUE, NOT NULL | Mobile (lookup key) |
| `pan_number` | VARCHAR(10) | NULL | PAN |
| `current_step` | INT | DEFAULT 1 | Last saved step |
| `journey_state_json` | LONGTEXT | NULL | Full serialised form state |
| `status` | ENUM('ACTIVE','COMPLETED','CLEARED') | DEFAULT 'ACTIVE' | Progress status |
| `created_at` | TIMESTAMP | DEFAULT CURRENT_TIMESTAMP | Created |
| `updated_at` | TIMESTAMP | ON UPDATE | Modified |

**Admin check queries:**
```sql
SELECT status, COUNT(*) FROM livekiosk.loan_application_progress GROUP BY status;
SELECT mobile_number, current_step, status FROM livekiosk.loan_application_progress WHERE status = 'ACTIVE';
```

#### Table: `livekiosk.payment_transactions`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | INT | PK | Transaction ID |
| `loan_account_id` | INT | NOT NULL | Which loan |
| `client_id` | INT | NOT NULL | Who paid |
| `txn_ref` | VARCHAR(64) | UNIQUE, NOT NULL | Transaction reference |
| `provider_name` | VARCHAR(32) | DEFAULT 'PAYU' | Payment gateway |
| `provider_reference_id` | VARCHAR(128) | NULL | Gateway ref |
| `amount_received` | DECIMAL(15,2) | DEFAULT 0 | Amount |
| `transaction_status` | ENUM('PENDING','SUCCESS','FAILED','REVERSED') | DEFAULT 'PENDING' | Status |
| `paid_at` | DATETIME | NULL | Payment time |
| `request_payload` | JSON | NULL | Request to gateway |
| `response_payload` | JSON | NULL | Response from gateway |
| `error_message` | TEXT | NULL | Failure reason |
| `created_at` | TIMESTAMP | DEFAULT CURRENT_TIMESTAMP | Created |
| `updated_at` | TIMESTAMP | ON UPDATE | Modified |

**Admin check queries:**
```sql
SELECT transaction_status, COUNT(*), SUM(amount_received) FROM livekiosk.payment_transactions GROUP BY transaction_status;
SELECT * FROM livekiosk.payment_transactions WHERE transaction_status = 'FAILED' ORDER BY created_at DESC;
```

#### Table: `livekiosk.payment_allocations`

Breaks each payment into principal, interest, fee, etc.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | INT | PK | Allocation ID |
| `payment_transaction_id` | INT | FK, NOT NULL | Parent payment |
| `loan_account_id` | INT | FK, NOT NULL | Loan |
| `schedule_id` | INT | FK, NULL | Linked instalment |
| `allocation_type` | ENUM('PRINCIPAL','INTEREST','PROCESSING_FEE','GST','PENALTY','OTHER') | NOT NULL | Split type |
| `allocated_amount` | DECIMAL(15,2) | DEFAULT 0 | Amount allocated |
| `created_at` | TIMESTAMP | DEFAULT CURRENT_TIMESTAMP | Created |

**Admin check queries:**
```sql
SELECT allocation_type, SUM(allocated_amount) FROM livekiosk.payment_allocations GROUP BY allocation_type;
```

#### Table: `livekiosk.collection_cases`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | INT | PK | Case ID |
| `loan_account_id` | INT | FK, UNIQUE | One case per loan |
| `client_id` | INT | FK | Borrower |
| `case_status` | ENUM('OPEN','IN_PROGRESS','PROMISE_TO_PAY','RESOLVED','CLOSED','LEGAL') | DEFAULT 'OPEN' | Status |
| `bucket_code` | VARCHAR(32) | NULL | DPD bucket (1-29, 30+, 60+, 90+) |
| `days_past_due` | INT | DEFAULT 0 | DPD count |
| `total_outstanding` | DECIMAL(15,2) | DEFAULT 0 | Total owed |
| `principal_outstanding` | DECIMAL(15,2) | DEFAULT 0 | Principal balance |
| `interest_outstanding` | DECIMAL(15,2) | DEFAULT 0 | Interest balance |
| `fee_outstanding` | DECIMAL(15,2) | DEFAULT 0 | Fee balance |
| `penalty_outstanding` | DECIMAL(15,2) | DEFAULT 0 | Penalty balance |
| `assigned_to` | VARCHAR(120) | NULL | Collection agent |
| `last_contact_at` | DATETIME | NULL | Last contact |
| `next_follow_up_at` | DATETIME | NULL | Next follow-up |
| `notes` | TEXT | NULL | Agent notes |
| `created_at` | TIMESTAMP | DEFAULT CURRENT_TIMESTAMP | Created |
| `updated_at` | TIMESTAMP | ON UPDATE | Modified |

**Admin check queries:**
```sql
SELECT case_status, COUNT(*), SUM(total_outstanding) FROM livekiosk.collection_cases GROUP BY case_status;
SELECT * FROM livekiosk.collection_cases WHERE days_past_due > 30 ORDER BY days_past_due DESC;
```

#### Table: `livekiosk.offer_decision_audit_logs`

Records every offer engine decision (approve/decline/manual review).

**Admin check queries:**
```sql
SELECT COUNT(*) FROM livekiosk.offer_decision_audit_logs;
SELECT * FROM livekiosk.offer_decision_audit_logs ORDER BY created_at DESC LIMIT 20;
```

#### Table: `livekiosk.eligibility_checks`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | INT | PK | Check ID |
| `user_id` | INT | FK → users(id) | User |
| `aadhaar_number` | VARCHAR(20) | NOT NULL | Aadhaar |
| `pan_number` | VARCHAR(10) | NOT NULL | PAN |
| `cibil_score` | INT | NULL | Bureau score |
| `is_eligible` | BOOLEAN | DEFAULT FALSE | Result |
| `checked_at` | TIMESTAMP | DEFAULT CURRENT_TIMESTAMP | When |

**Admin check queries:**
```sql
SELECT is_eligible, COUNT(*) FROM livekiosk.eligibility_checks GROUP BY is_eligible;
```

#### Table: `livekiosk.pan_details`

Stores PAN verification API responses.

| Column | Type | Key columns |
|--------|------|-------------|
| `id` | INT | PK |
| `user_id` | INT | FK → users |
| `mobile_number` | VARCHAR(15) | Indexed |
| `pan` | VARCHAR(10) | Indexed |
| `fullname` | VARCHAR(255) | Verified name |
| `gender`, `dob`, `email` | Various | KYC fields |
| `aadhaar_linked` | BOOLEAN | PAN-Aadhaar link |
| `response_payload` | JSON | Full API response |
| `verified_at` | TIMESTAMP | Verification time |

#### Table: `livekiosk.credit_bureau_checks`

| Column | Type | Key columns |
|--------|------|-------------|
| `id` | INT | PK |
| `user_id` | INT | FK → users |
| `pan_number` | VARCHAR(10) | Indexed |
| `provider_name` | VARCHAR(64) | DEFAULT 'CRIF_HIGH_MARK' |
| `credit_score` | INT | Bureau score |
| `bureau_status` | VARCHAR(64) | Pull status |
| `parsed_summary` | JSON | Structured bureau data |
| `response_payload` | LONGTEXT | Raw response |
| `report_html` | LONGTEXT | Rendered report |

**Admin check queries:**
```sql
SELECT provider_name, COUNT(*), AVG(credit_score) FROM livekiosk.credit_bureau_checks GROUP BY provider_name;
```

#### Table: `livekiosk.e_aadhaar_verifications`

DigiLocker e-Aadhaar verification cache.

| Column | Type | Key columns |
|--------|------|-------------|
| `id` | INT | PK |
| `request_id` | VARCHAR(100) | UNIQUE |
| `user_id` | INT | FK |
| `mobile_number` | VARCHAR(15) | Indexed |
| `name`, `dob`, `gender` | Various | Identity fields |
| `address`, `city`, `state`, `pincode` | Various | Address fields |
| `photo_url` | TEXT | Aadhaar photo |
| `valid_aadhaar_dsc` | VARCHAR(10) | DSC validity |
| `response_payload` | JSON | Full API response |

#### Table: `livekiosk.bank_verification_logs`

| Column | Type | Key columns |
|--------|------|-------------|
| `id` | INT | PK |
| `mobile_number` | VARCHAR(15) | Indexed |
| `beneficiary_name` | VARCHAR(255) | Account holder |
| `account_last4` | VARCHAR(4) | Masked account |
| `ifsc_code` | VARCHAR(11) | IFSC |
| `verification_status` | VARCHAR(32) | Indexed |
| `request_payload` / `response_payload` | JSON | API data |

#### Table: `livekiosk.penny_drop_logs`

| Column | Type | Key columns |
|--------|------|-------------|
| `id` | INT | PK |
| `user_id` | INT | FK |
| `mobile_number` | VARCHAR(15) | Indexed |
| `account_number` | VARCHAR(40) | Full account |
| `penny_drop_status` | VARCHAR(32) | Indexed |
| `failure_stage` | VARCHAR(64) | Where it failed |
| `request_payload` / `response_payload` | JSON | API data |

#### Table: `livekiosk.moneyone_sessions`

Account Aggregator (AA) consent and FI fetch state.

| Column | Type | Key columns |
|--------|------|-------------|
| `id` | INT | PK |
| `loan_id` | VARCHAR(32) | Indexed |
| `user_id` | INT | FK |
| `consent_handle` | VARCHAR(120) | AA consent handle |
| `consent_id` | VARCHAR(120) | AA consent ID |
| `session_id` | VARCHAR(120) | AA session |
| `fi_request_id` | VARCHAR(120) | FI fetch ref |
| `status` | VARCHAR(80) | Current AA status |
| `analysis_payload` | JSON | Parsed bank statement data |

**Admin check queries:**
```sql
SELECT status, COUNT(*) FROM livekiosk.moneyone_sessions GROUP BY status;
```

#### Table: `livekiosk.bre_rule_settings`

Admin-editable Business Rule Engine configuration.

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `setting_key` | VARCHAR(100) | PK | Rule name (e.g. `MIN_CIBIL_SCORE`, `MAX_LOAN_AMOUNT`) |
| `setting_value` | VARCHAR(255) | NOT NULL | Value |
| `value_type` | ENUM('number','string','boolean') | DEFAULT 'number' | Type |
| `description` | VARCHAR(500) | NULL | What the rule does |
| `updated_by` | VARCHAR(100) | NULL | Last admin who changed it |
| `created_at` | TIMESTAMP | DEFAULT CURRENT_TIMESTAMP | Created |
| `updated_at` | TIMESTAMP | ON UPDATE | Modified |

**Admin check queries:**
```sql
SELECT * FROM livekiosk.bre_rule_settings;
```

#### Tables: `livekiosk.otps` & `livekiosk.email_otps`

| Column | Type | Description |
|--------|------|-------------|
| `id` | INT | PK |
| `mobile_number` / `email` | VARCHAR | Target |
| `otp_code` | VARCHAR(10) | The OTP |
| `created_at` | TIMESTAMP | Sent time |
| `expires_at` | TIMESTAMP | Default +10 min |
| `is_used` | BOOLEAN | Consumed flag |

#### Table: `livekiosk.trouble_login_requests`

Support tickets from the "trouble logging in" form.

| Column | Type | Description |
|--------|------|-------------|
| `id` | INT | PK |
| `contact_number` | VARCHAR(15) | User's phone |
| `email` | VARCHAR(255) | User's email |
| `pan_number` | VARCHAR(10) | PAN |
| `issue_description` | TEXT | Free-text issue |
| `kiosk_id` | VARCHAR(64) | Which kiosk |
| `created_at` | TIMESTAMP | Submitted at |

#### Table: `livekiosk.documents`

| Column | Type | Description |
|--------|------|-------------|
| `id` | INT | PK |
| `application_id` | INT | FK → loan_applications |
| `document_type` | ENUM('SALARY_SLIP','LIVE_PHOTO','AADHAAR_FRONT','AADHAAR_BACK','PAN_CARD','OTHER') | Doc type |
| `file_path` | VARCHAR(255) | Storage path (S3/local) |
| `uploaded_at` | TIMESTAMP | Upload time |

---

### DATABASE 3 — `kiosk`

Physical kiosk station management. Currently read-mostly from code.

#### Table: `kiosk.kiosks`

| Column | Type | Constraints | Description |
|--------|------|-------------|-------------|
| `id` | INT | PK | Kiosk ID |
| `kiosk_uuid` | VARCHAR(50) | UNIQUE, NOT NULL | Station identifier |
| `location_name` | VARCHAR(100) | NULL | Venue name |
| `branch_code` | VARCHAR(20) | NULL | Branch ref |
| `is_active` | BOOLEAN | DEFAULT TRUE | Active flag |
| `installed_at` | TIMESTAMP | DEFAULT CURRENT_TIMESTAMP | Install date |
| `city` | VARCHAR(100) | NULL | City |
| `state` | VARCHAR(100) | NULL | State |
| `landmark` | VARCHAR(255) | NULL | Nearby landmark |
| `coordinates` | VARCHAR(100) | NULL | GPS lat/lng |
| `last_seen_at` | DATETIME | NULL | Last online |
| `last_heartbeat_at` | DATETIME | NULL | Last heartbeat |
| `last_heartbeat_ip` | VARCHAR(64) | NULL | Heartbeat source IP |
| `device_version` | VARCHAR(50) | NULL | App version |

**Admin check queries:**
```sql
SELECT * FROM kiosk.kiosks;
SELECT id, kiosk_uuid, city, is_active, last_heartbeat_at FROM kiosk.kiosks WHERE is_active = TRUE;
```

#### Table: `kiosk.kiosk_heartbeats`

| Column | Type | Description |
|--------|------|-------------|
| `id` | BIGINT | PK |
| `kiosk_id` | INT | FK → kiosks(id) |
| `heartbeat_at` | TIMESTAMP | When |
| `ip_address` | VARCHAR(64) | Source IP |
| `app_version` | VARCHAR(50) | Client version |
| `device_status` | VARCHAR(50) | Device state |
| `payload` | JSON | Extra telemetry |

**Admin check queries:**
```sql
SELECT kiosk_id, MAX(heartbeat_at) AS last_beat FROM kiosk.kiosk_heartbeats GROUP BY kiosk_id;
```

#### Table: `kiosk.kiosk_setup_users` & `kiosk.user_login_events`

Both exist in the live schema but have **no active write paths** in the current codebase.

---

### DATABASE 4 — `kiosk_prod` (Future Target Architecture)

This is the normalised production schema. It replaces/consolidates tables from `livekiosk` and `kiosk` into a clean domain model.

#### Key tables in `kiosk_prod`:

| Table | Purpose | Key Columns |
|-------|---------|-------------|
| `kiosks` | Kiosk stations (BIGINT PKs, status enum) | `kiosk_code`, `status`, `city`, `state` |
| `clients` | Unified user/customer table | `client_ref`, `mobile_number`, `pan_number`, `lifecycle_status`, `risk_level` |
| `auth_otps` | Unified OTP storage (SMS + email) | `otp_channel`, `purpose`, `request_status` |
| `login_events` | Every login attempt tracked | `client_id`, `kiosk_id`, `login_method`, `login_status` |
| `journey_sessions` | Full journey lifecycle tracking | `journey_ref`, `current_step_code`, `status`, `lead_type` |
| `journey_step_events` | Granular step events | `step_code`, `event_type`, `event_status`, `actor_type` |
| `digilocker_requests` | Aadhaar DigiLocker pulls | `request_id`, `status`, identity + address fields |
| `face_match_attempts` | Selfie vs Aadhaar photo match | `match_status`, `similarity_score`, `threshold_score` |
| `bank_verification_attempts` | Account verify + penny drop | `verification_stage`, `verification_status` |
| `bureau_checks` | Credit bureau pulls (CRIF) | `credit_score`, `score_band`, `parsed_summary` |
| `aa_sessions` | Account Aggregator consent + FI | `consent_handle`, `aa_status`, `salary_detected`, `bounce_count` |
| `offer_decisions` | BRE engine output | `decision_status`, `offered_amount`, `segment_code`, `engine_version` |
| `loan_accounts` | Full loan lifecycle | `loan_id`, `current_stage`, amounts, dates |
| `loan_disbursals` | Disbursal attempts (bank/voucher) | `disbursal_type`, `disbursal_status`, `product_id` |
| `repayment_schedule` | EMI/instalment schedule | `installment_no`, `due_date`, `schedule_status`, breakdown amounts |
| `payment_orders` | Payment gateway orders | `order_ref`, `order_status`, `provider_name` |
| `payment_transactions` | Actual payment receipts | `txn_ref`, `transaction_status`, `amount_received` |
| `payment_allocations` | Pay split (principal/interest/fee) | `allocation_type`, `allocated_amount` |
| `collection_cases` | Overdue loan tracking | `case_status`, `days_past_due`, outstanding breakdowns |
| `collection_interactions` | Agent call/SMS/visit logs | `interaction_type`, `interaction_status`, `promise_to_pay` |
| `support_cases` | Customer support tickets | `issue_category`, `priority`, `case_status` |

#### Views in `kiosk_prod`:

| View | Purpose | Admin Use |
|------|---------|-----------|
| `vw_support_client_journey_overview` | Client + latest journey + loan in one row | Quick client lookup |
| `vw_support_incomplete_journeys` | Active/abandoned/rejected journeys with idle time | Find stuck users |
| `vw_collections_loan_balance` | Loan balance with paid vs outstanding breakdown | Collection dashboard |
| `vw_collection_queue` | Filtered unpaid loans with DPD buckets | Collection agent queue |

**Admin check queries for `kiosk_prod`:**
```sql
-- Client overview
SELECT lifecycle_status, COUNT(*) FROM kiosk_prod.clients GROUP BY lifecycle_status;

-- Journey funnel
SELECT current_step_code, status, COUNT(*) FROM kiosk_prod.journey_sessions GROUP BY current_step_code, status;

-- Offer decisions
SELECT decision_status, COUNT(*), AVG(offered_amount) FROM kiosk_prod.offer_decisions GROUP BY decision_status;

-- Loan portfolio
SELECT current_stage, COUNT(*), SUM(sanctioned_amount), SUM(net_disbursed_amount) FROM kiosk_prod.loan_accounts GROUP BY current_stage;

-- Collection queue
SELECT collection_bucket, COUNT(*), SUM(total_outstanding) FROM kiosk_prod.vw_collection_queue GROUP BY collection_bucket;

-- Support backlog
SELECT issue_category, case_status, COUNT(*) FROM kiosk_prod.support_cases GROUP BY issue_category, case_status;
```

---

### Entity Relationship Summary

```
┌──────────────────────────────────────────────────────────────────┐
│                        ADMIN DATABASE                            │
│  admins ─── admin_audit_logs                                     │
│  admin_approval_requests                                         │
│  rate_limit_settings                                             │
└──────────────────────────────────────────────────────────────────┘
         │ (admin login/actions)
         ▼
┌──────────────────────────────────────────────────────────────────┐
│                      LIVEKIOSK DATABASE                          │
│                                                                  │
│  users ──┬── eligibility_checks                                  │
│          ├── loan_applications ──── documents                    │
│          ├── loan_journeys                                       │
│          ├── loan_application_progress                           │
│          ├── pan_details                                         │
│          ├── credit_bureau_checks                                │
│          ├── e_aadhaar_verifications                              │
│          ├── bank_verification_logs                               │
│          ├── penny_drop_logs                                     │
│          └── moneyone_sessions                                   │
│                                                                  │
│  journey_step_events (FK → loan_journeys)                        │
│  offer_decision_audit_logs                                       │
│  payment_transactions ──── payment_allocations                   │
│  collection_cases                                                │
│  bre_rule_settings                                               │
│  otps / email_otps / trouble_login_requests                      │
└──────────────────────────────────────────────────────────────────┘
         │ (kiosk_id FK)
         ▼
┌──────────────────────────────────────────────────────────────────┐
│                       KIOSK DATABASE                             │
│  kiosks ──── kiosk_heartbeats                                    │
│  kiosk_setup_users (unused)                                      │
│  user_login_events (unused)                                      │
└──────────────────────────────────────────────────────────────────┘
```

---

### Admin Quick-Reference: All Tables At A Glance

| Database | Table | Rows (live) | Admin Menu Section |
|----------|-------|-------------|-------------------|
| `admin` | `admins` | 2 | Admin Controls |
| `admin` | `admin_audit_logs` | 75 | Audit Log |
| `admin` | `admin_approval_requests` | — | Admin Controls (OTP workflow) |
| `admin` | `rate_limit_settings` | — | Rate Limit Controls |
| `livekiosk` | `users` | — | Customer Management |
| `livekiosk` | `loan_applications` | 0 | Loans |
| `livekiosk` | `loan_journeys` | 2 | Journey Monitor / Loans |
| `livekiosk` | `loan_application_progress` | — | Journey Monitor |
| `livekiosk` | `journey_step_events` | 0 | Journey Monitor |
| `livekiosk` | `eligibility_checks` | — | Underwriting |
| `livekiosk` | `pan_details` | — | KYC Verification |
| `livekiosk` | `credit_bureau_checks` | — | Underwriting / Bureau |
| `livekiosk` | `e_aadhaar_verifications` | — | KYC Verification |
| `livekiosk` | `bank_verification_logs` | — | KYC Verification |
| `livekiosk` | `penny_drop_logs` | — | KYC Verification |
| `livekiosk` | `moneyone_sessions` | — | Account Aggregator |
| `livekiosk` | `offer_decision_audit_logs` | 706 | Underwriting / BRE |
| `livekiosk` | `bre_rule_settings` | — | BRE Config |
| `livekiosk` | `payment_transactions` | — | Repayment Operations |
| `livekiosk` | `payment_allocations` | 0 | Repayment Operations |
| `livekiosk` | `collection_cases` | 0 | Collections |
| `livekiosk` | `documents` | — | Document Vault |
| `livekiosk` | `otps` | — | Auth / OTP |
| `livekiosk` | `email_otps` | — | Auth / OTP |
| `livekiosk` | `trouble_login_requests` | — | Support |
| `kiosk` | `kiosks` | 1 | Stations |
| `kiosk` | `kiosk_heartbeats` | — | Stations |
| `kiosk` | `user_login_events` | 0 | Stations (no writes yet) |


# Finance Admin Panel Guide

Checked against the current project structure on `2026-04-08`.

This document is the practical blueprint for building a simple, robust admin panel for the current kiosk platform. It is written from the codebase as it exists today, not from an idealized future system.

The goal is to support real finance-sector operations roles from one admin surface:

- sales
- support
- underwriting / risk
- collections
- disbursal operations
- kiosk / field monitoring
- super admin / governance

---

## 1. Product Goal

The admin panel should let teams do five things well:

1. Find a client quickly.
2. Understand the client’s full journey in one place.
3. Take safe operational actions with auditability.
4. Recover incomplete or broken journeys.
5. Measure funnel, approval, repayment, and collections performance.

The panel should be:

- simple for frontline teams
- role-based for safety
- audit-first
- resilient to incomplete client journeys
- dependent on backend truth, not frontend local state

---

## 2. Current Backend Reality

The project already has strong backend foundations for an admin panel:

- admin routes in [adminRoutes.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/routes/adminRoutes.js)
- support and journey-progress routes in [supportRoutes.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/routes/supportRoutes.js)
- loan and collections/disbursal routes in [loanRoutes.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/routes/loanRoutes.js)
- underwriting and offer audit storage in [server.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/server.js#L6136)
- rich operational tables in [schema.sql](/Users/ravi/projects/kiosk/kiosk-frontend/backend/schema.sql)

Important existing docs:

- [ADMIN_PANEL_BLUEPRINT.md](/Users/ravi/projects/kiosk/kiosk-frontend/backend/docs/ADMIN_PANEL_BLUEPRINT.md)
- [ADMIN_MENU_DB_SETUP.md](/Users/ravi/projects/kiosk/kiosk-frontend/backend/docs/ADMIN_MENU_DB_SETUP.md)
- [BRE_PASS_ADMIN_GUI.md](/Users/ravi/projects/kiosk/kiosk-frontend/backend/docs/BRE_PASS_ADMIN_GUI.md)

This guide consolidates those pieces into one build plan focused on roles and workflows.

---

## 3. Core Roles

### 3.1 Sales

Purpose:

- track leads
- identify clients stuck early in the funnel
- push clients toward completed application

Needs:

- lead queue
- incomplete journey queue
- client search by mobile / PAN
- current step visibility
- latest offer visibility
- notes and follow-up status

Should not be able to:

- edit BRE rules
- change disbursal data
- alter collections records

### 3.2 Support

Purpose:

- resolve login, KYC, AA, bank-verification, and application issues

Needs:

- full client 360
- OTP / PAN / Aadhaar / AA / bank verification history
- saved journey state
- current errors and last completed step
- ability to clear or resume progress safely

Should not be able to:

- change commercial rules
- edit repayment allocations

### 3.3 Underwriting / Risk

Purpose:

- inspect eligibility decisions
- validate bureau and AA signals
- apply controlled overrides

Needs:

- full BRE decision log
- underwriting snapshot
- credit score, salary source, DPD, overdue, bounce details
- BRE pass management
- rule and runtime configuration visibility
- simulation tooling

Should be able to:

- create manual BRE overrides with approval control
- review final offer decision payloads

### 3.4 Collections

Purpose:

- manage overdue and repayment follow-up

Needs:

- overdue queue
- allocation history
- collection case state
- contact history / interaction history
- repayment status and balance summary

Should not be able to:

- alter BRE rules
- alter KYC records

### 3.5 Disbursal Operations

Purpose:

- track sanction, voucher, disbursal readiness, and failures

Needs:

- loan journey list
- sanction letter state
- voucher order state
- bank details summary
- final amount breakdown

### 3.6 Kiosk Operations

Purpose:

- monitor kiosk/device fleet and field operations

Needs:

- kiosk list
- kiosk heartbeat
- online/offline status
- kiosk-linked volumes

### 3.7 Super Admin / Governance

Purpose:

- manage admin users, permissions, approvals, and audit

Needs:

- admin management
- role assignment
- approval flows
- audit logs
- feature config and rate-limit config

---

## 4. Recommended Admin Modules

### 4.1 Dashboard

Use for:

- daily KPI summary
- exceptions that need action

Widgets:

- total leads today
- OTP-verified leads
- active journeys
- incomplete journeys
- approved today
- disbursed today
- overdue clients
- collections due today
- kiosk offline count
- AA pending / failed count

Primary data:

- `GET /api/admin/stats`
- `GET /api/admin/observability`
- `loan_application_progress`
- `offer_decision_audit_logs`
- `loan_journeys`
- `payment_transactions`
- `collection_cases`
- `kiosk_heartbeats`

### 4.2 Client 360

This should be the most important screen in the panel.

One page should show:

- profile
- mobile / PAN / Aadhaar summary
- latest bureau summary
- latest BRE decision
- current offer
- journey status
- AA status
- KYC and bank-verification status
- repayment status
- collections status
- admin notes and action history

Primary data sources:

- `GET /api/admin/client/:id/details`
- `users`
- `pan_details`
- `credit_bureau_checks`
- `e_aadhaar_verifications`
- `loan_application_progress`
- `moneyone_sessions`
- `offer_decision_audit_logs`
- `loan_journeys`
- `payment_transactions`
- `collection_cases`

### 4.3 Journey Monitor

Use for:

- funnel drop-off monitoring
- support recovery workflows

Views:

- active journeys
- incomplete journeys
- journeys with error
- journeys inactive for X hours
- AA pending
- Aadhaar pending
- bank verification pending

Key fields:

- `mobile_number`
- `pan_number`
- `current_step`
- `journey_state_json`
- `status`
- `updated_at`
- `last_completed_step_code`
- `last_error_code`
- `last_error_message`

Primary storage:

- [loan_application_progress](/Users/ravi/projects/kiosk/kiosk-frontend/backend/schema.sql#L273)

### 4.4 Underwriting / BRE

Use for:

- inspect why an offer was given or not given
- configure rules and runtime behavior
- perform manual overrides

Sub-modules:

- BRE config
- runtime feature config
- decision audit log
- BRE pass management
- eligibility simulator

Critical data:

- `offer_decision_audit_logs`
- `bre_rule_settings`
- BRE pass table and APIs
- underwriting snapshot JSON
- decision payload JSON

Must display:

- route / source context
- engine version
- rule code
- segment code
- amount
- salary source
- score
- DPD
- overdue
- AA bounce counts
- whether BRE pass was applied

### 4.5 Collections

Use for:

- daily recovery operations

Views:

- overdue queue
- promised-to-pay queue
- partial-payment queue
- closed / resolved queue

Primary data:

- `collection_cases`
- `collection_interactions`
- `payment_transactions`
- `payment_allocations`
- `loan_journeys`

### 4.6 Disbursal Ops

Use for:

- monitor loans after sanction

Views:

- sanction created
- sanction letter sent
- voucher requested
- voucher failed
- disbursement ready
- disbursed

Primary data:

- `loan_journeys`
- `voucher_orders`
- `payment_transactions`

### 4.7 Kiosk Operations

Use for:

- device / branch health

Views:

- kiosk list
- heartbeat freshness
- activity by kiosk
- inactive kiosk alert

Primary data:

- `kiosks`
- `kiosk_heartbeats`

### 4.8 Admin Governance

Use for:

- admin account lifecycle
- approvals and audit

Views:

- admin users
- approvals queue
- audit logs
- role and permission matrix

Primary data:

- `admins`
- `admin_audit_logs`
- `admin_approval_requests`
- `rate_limit_settings`

---

## 5. Current Data Model You Can Build On

### Identity and Login

- `users`
- `otps`
- `email_otps`
- `trouble_login_requests`
- `pan_details`

### Underwriting and Offer

- `credit_bureau_checks`
- `credit_bureau_reports`
- `eligibility_checks`
- `offer_decision_audit_logs`
- BRE config and BRE pass administration

### Journey Resume

- `loan_application_progress`
- `journey_step_events`

### AA and Banking

- `moneyone_sessions`
- `moneyone_consent_logs`
- `moneyone_webhook_logs`
- `moneyone_fi_data_logs`
- `general_webhook_logs`
- `cams_webhook_events`
- `cams_processed_data_batches`
- `cams_processed_accounts`
- `cams_processed_transactions`
- `cams_salary_profiles`

### KYC and Verification

- `e_aadhaar_verifications`
- `face_match_logs`
- `bank_verification_logs`
- `penny_drop_logs`

### Loan and Repayment

- `loan_applications`
- `loan_journeys`
- `payment_transactions`
- `payment_allocations`
- `collection_cases`
- `collection_interactions`
- `voucher_orders`

### Admin and Governance

- `admins`
- `admin_audit_logs`
- `admin_approval_requests`
- `rate_limit_settings`
- `runtime feature settings`

---

## 6. Minimal Information Architecture

Recommended left menu:

1. Dashboard
2. Clients
3. Journey Monitor
4. Underwriting
5. Collections
6. Disbursals
7. Kiosks
8. Reports
9. Admin Controls

This keeps the panel simple enough for daily use and still maps cleanly to current backend surfaces.

---

## 7. Recommended Role Permissions

### Sales

Allow:

- Dashboard
- Clients
- Journey Monitor
- limited reports

Block:

- BRE config
- collections write actions
- admin controls

### Support

Allow:

- Dashboard
- Clients
- Journey Monitor
- read-only underwriting summary
- KYC / AA troubleshooting tools

Block:

- BRE config writes
- collections write actions
- admin controls

### Underwriting / Risk

Allow:

- Clients
- Underwriting
- BRE simulation
- BRE pass actions with approval
- decision audit logs

Block:

- direct repayment editing
- admin user management

### Collections

Allow:

- Clients
- Collections
- repayment summaries
- collection interactions

Block:

- BRE config
- admin controls

### Disbursal Ops

Allow:

- Clients
- Disbursals
- sanction and voucher tracking

### Super Admin

Allow:

- all modules
- role/permission management
- audit access
- runtime config changes

---

## 8. Critical Screens To Build First

### Phase 1

- admin login
- dashboard
- client search + Client 360
- journey monitor
- underwriting decision audit list

### Phase 2

- BRE pass management UI
- collections queue
- disbursal operations queue
- kiosk monitoring

### Phase 3

- reports and exports
- simulator tools
- approval workflow improvements
- SLA and productivity dashboards

---

## 9. Robustness Rules

### 9.1 Backend Truth Only

Never build operational actions from browser-only state.

Always fetch from:

- API
- audit logs
- DB-backed journey and underwriting records

### 9.2 Audit Every Sensitive Action

Every sensitive admin action should be logged:

- BRE override
- config change
- client profile control change
- collections action
- repayment adjustment
- voucher retry
- disbursal trigger

### 9.3 Make Queues Stateful

For collections, support, and sales:

- assign owner
- assign priority
- show SLA age
- show last action time

### 9.4 Show Raw and Interpreted Data Together

Especially in underwriting:

- show summary fields
- allow drill-down into raw payload JSON

This reduces false escalations and back-and-forth debugging.

### 9.5 Separate Read and Write Privileges

Example:

- many roles can view underwriting
- only risk managers can create BRE pass
- only super admin can change rule config

### 9.6 Make Failures Recoverable

If a journey is broken, the panel should help the admin recover:

- see last step
- see last error
- see saved journey payload
- clear progress safely
- retry a backend step only where supported

---

## 10. Client 360 Field Layout Recommendation

### Header

- full name
- mobile number
- PAN
- Aadhaar last 4
- current offer
- current stage
- kiosk / source

### Identity

- PAN details
- Aadhaar verification details
- DOB
- address

### Underwriting

- latest score
- latest BRE decision
- salary source
- underwriting snapshot
- decision payload
- BRE pass status

### Journey

- current step
- last completed step
- last error
- last updated time

### AA / Banking

- AA session status
- salary profile summary
- latest bank account match status
- penny drop history

### Loan and Repayment

- loan journey rows
- sanctioned amount
- net disbursement
- repayment status
- allocations
- collection case

### Audit

- admin actions
- underwriting decisions
- notes / interactions

---

## 11. APIs You Can Reuse Immediately

Admin routes already useful:

- `POST /api/admin/login`
- `GET /api/admin/admins`
- `GET /api/admin/audit-logs`
- `GET /api/admin/stats`
- `GET /api/admin/observability`
- `GET /api/admin/clients`
- `GET /api/admin/client/:id/details`
- `POST /api/admin/client/update-controls`
- `GET /api/admin/bre-config`
- `POST /api/admin/bre-config`
- `GET /api/admin/runtime-feature-config`
- `POST /api/admin/runtime-feature-config`
- `GET /api/admin/rate-limit-config`
- `POST /api/admin/rate-limit-config`
- `GET /api/admin/kiosks`
- `GET /api/admin/applications`
- `GET /api/admin/reports`

Operational routes already useful:

- `GET /api/loan-progress`
- `POST /api/loan-progress/save`
- `POST /api/loan-progress/clear`
- `POST /api/check-eligibility`
- `POST /api/verify-bank-account`
- `GET /api/repayments`
- `POST /api/loan-journey/initiate`
- `POST /api/loan-journey/send-sanction-email`
- `POST /api/loan-journey/send-voucher`

Recommended future APIs:

- `POST /api/admin/bre-simulate`
- `GET /api/admin/collections/queue`
- `GET /api/admin/disbursals/queue`
- `POST /api/admin/client/:id/assign-owner`
- `POST /api/admin/client/:id/add-note`

---

## 12. Recommended Build Order

### Phase A: Foundation

- admin authentication
- role-based route guards
- common table/list components
- search-first Client 360

### Phase B: Operations

- journey monitor
- underwriting audit
- support actions

### Phase C: Finance Ops

- collections queue
- disbursal queue
- repayment drilldown

### Phase D: Governance

- BRE pass GUI
- rule simulator
- audit exports
- approval workflows

---

## 13. Final Recommendation

If the panel must stay simple and robust, optimize around three primary experiences first:

1. Client 360
2. Journey Monitor
3. Underwriting Decision Audit

Those three will solve most day-to-day support, sales, and risk pain immediately.

After that, add:

- Collections Queue
- Disbursal Queue
- Admin Governance

That sequencing matches the current project structure and avoids building UI for backend surfaces that are not mature yet.


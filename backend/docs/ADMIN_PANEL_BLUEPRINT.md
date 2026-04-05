# Backend Admin Panel Blueprint

## Purpose

This document defines how to build a clean, robust admin panel for the current kiosk backend.

It is written against the actual codebase and current database structure, including the recent operational extensions added to `livekiosk`.

The goal is to support these teams from one admin surface:

- operations
- support
- underwriting / risk
- collections
- kiosk monitoring
- admin governance

This is not only a UI note. It is a backend-facing blueprint so the panel is designed around real routes, real tables, and safe extension points.

---

## Design Principles

The admin panel should be:

- additive to the current system
- role-based
- audit-first
- operationally safe
- optimized for search and case handling
- able to work with incomplete journeys, not only successful loans

Important rule:

- The admin panel must never directly depend on frontend local state.
- It should depend on backend APIs and database-backed views only.

---

## Current Backend Surface

### Existing Admin APIs

These routes already exist and should be reused where possible:

- `POST /api/admin/login`
- `POST /api/admin/approval/request`
- `POST /api/admin/create`
- `POST /api/admin/update-profile`
- `POST /api/admin/toggle-status`
- `POST /api/admin/reset-password`
- `POST /api/admin/delete`
- `GET /api/admin/otp-leads`
- `GET /api/admin/admins`
- `GET /api/admin/audit-logs`
- `GET /api/admin/audit-logs/export.csv`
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
- `POST /api/admin/bulk`
- `GET /api/admin/reports`
- `GET /api/admin/reports/export.csv`

### Existing Non-Admin APIs Useful for Admin Workflows

- `GET /api/loan-progress`
- `POST /api/loan-progress/save`
- `POST /api/loan-progress/clear`
- `POST /api/check-eligibility`
- `POST /api/verify-bank-account`
- `GET /api/repayments`
- `POST /api/loan-journey/initiate`
- `POST /api/loan-journey/send-sanction-email`
- `POST /api/loan-journey/send-voucher`
- `GET /api/loan-journey/voucher-order/:loanId`

---

## Current Data Sources

### Core Existing Tables

- `users`
- `otps`
- `email_otps`
- `pan_details`
- `credit_bureau_checks`
- `credit_bureau_reports`
- `loan_applications`
- `loan_journeys`
- `loan_application_progress`
- `e_aadhaar_verifications`
- `face_match_logs`
- `bank_verification_logs`
- `penny_drop_logs`
- `payment_transactions`
- `voucher_orders`
- `admin_audit_logs`
- `admins`
- `kiosks`
- `kiosk_heartbeats`

### Newly Added Operational Tables

- `journey_step_events`
- `support_cases`
- `payment_allocations`
- `collection_cases`
- `collection_interactions`

### Newly Added Reporting Views

- `vw_support_client_overview`
- `vw_support_incomplete_journeys`
- `vw_collections_balance`
- `vw_collection_queue`

### Cross-Database Data

The panel should also be able to read:

- `general_webhook` AA/CAMS data
- `hubble_webhook` voucher/disbursal data

This should be read through backend APIs or server-side query services only.

---

## Recommended Admin Modules

The panel should be split into these modules.

### 1. Dashboard

Purpose:

- top-level daily operations summary
- exceptions requiring attention

Widgets:

- total leads
- active journeys
- incomplete journeys
- approved today
- disbursed today
- repayments received today
- overdue count
- partial-pay count
- blocked/high-risk clients
- kiosk online/offline summary

Primary data sources:

- `GET /api/admin/stats`
- `GET /api/admin/observability`
- `vw_support_incomplete_journeys`
- `vw_collection_queue`

### 2. Client 360

Purpose:

- single-screen client history for support and risk teams

Sections:

- profile
- PAN / Aadhaar summary
- login and OTP activity
- journey progress
- loan history
- disbursal history
- payment history
- collections state
- admin controls and notes

Primary sources:

- `GET /api/admin/client/:id/details`
- `vw_support_client_overview`
- `loan_journeys`
- `payment_transactions`
- `payment_allocations`
- `collection_cases`
- `collection_interactions`

### 3. Journey Monitor

Purpose:

- identify where users are dropping off
- help support resume half-done journeys

Views:

- all active journeys
- incomplete journeys
- step-wise drop-off funnel
- journey errors
- saved-progress snapshots

Primary sources:

- `loan_application_progress`
- `journey_step_events`
- `vw_support_incomplete_journeys`

Important filters:

- current step
- updated in last X hours
- kiosk
- PAN/mobile
- with error / without error

### 4. Underwriting / BRE Control

Purpose:

- inspect and manage rule-engine behavior
- review client eligibility and decision basis

Sections:

- active BRE config
- runtime feature flags
- rate limit config
- manual rerun / re-evaluate eligibility
- decision audit log

Primary sources:

- `GET /api/admin/bre-config`
- `POST /api/admin/bre-config`
- `GET /api/admin/runtime-feature-config`
- `POST /api/admin/runtime-feature-config`
- `GET /api/admin/rate-limit-config`
- `POST /api/admin/rate-limit-config`
- `offer_decision_audit_logs`

Recommended future API:

- `POST /api/admin/bre-simulate`

### 5. Disbursal Operations

Purpose:

- monitor sanction, voucher creation, and disbursal completion

Views:

- sanction email pending
- disbursal ready loans
- voucher order pending
- voucher success / failed
- loan marked disbursed

Primary sources:

- `loan_journeys`
- `voucher_orders`
- `POST /api/loan-journey/send-sanction-email`
- `POST /api/loan-journey/send-voucher`
- `GET /api/loan-journey/voucher-order/:loanId`

### 6. Repayment Operations

Purpose:

- see outstanding vs paid vs partial-paid loans
- inspect payment transactions

Views:

- all repayment accounts
- fully paid
- unpaid
- partially paid
- failed payment attempts

Primary sources:

- `payment_transactions`
- `payment_allocations`
- `loan_journeys`
- `vw_collections_balance`

### 7. Collections

Purpose:

- work overdue accounts with clear prioritization

Views:

- collection queue
- bucket-wise loans
- PTP promises
- unresolved follow-ups
- high-value overdue accounts

Primary sources:

- `collection_cases`
- `collection_interactions`
- `vw_collection_queue`
- `vw_collections_balance`

### 8. Support Desk

Purpose:

- handle trouble-login, incomplete journeys, KYC problems, payment issues

Views:

- open support cases
- incomplete journeys
- recent failed face match
- recent bank verification failures
- recent payment failures

Primary sources:

- `support_cases`
- `trouble_login_requests`
- `vw_support_incomplete_journeys`
- `face_match_logs`
- `bank_verification_logs`
- `payment_transactions`

### 9. Kiosk Ops

Purpose:

- monitor kiosk health and field performance

Views:

- kiosk online / offline
- heartbeat freshness
- applications by kiosk
- lead-to-application conversion by kiosk

Primary sources:

- `GET /api/admin/kiosks`
- `GET /api/admin/reports`
- `kiosk_heartbeats`

### 10. Admin Governance

Purpose:

- manage admin accounts and permissions safely

Views:

- admin users
- status / expiry
- session revocation
- audit logs
- approval workflow

Primary sources:

- existing `/api/admin/*` admin-management routes
- `admin_audit_logs`
- `admin_approval_requests`

---

## Role Model

The admin panel should be role-based with module permissions.

Recommended roles:

- `SUPER_ADMIN`
  Full access including admin creation, config changes, deletions, approvals.

- `OPS_ADMIN`
  Dashboard, kiosks, disbursal ops, reports, client overview.

- `SUPPORT_AGENT`
  Client search, journey monitor, support cases, KYC/payment troubleshooting.

- `RISK_ANALYST`
  BRE config read, decision audit, client risk controls, eligibility review.

- `COLLECTION_AGENT`
  Collections queue, repayment history, collection interactions.

- `VIEW_ONLY`
  Read-only access to permitted modules.

Permission model recommendation:

- Store module-level permissions as explicit booleans
- Also store action-level permissions for sensitive actions:
  - client block/unblock
  - BRE update
  - runtime flag update
  - rate-limit update
  - admin delete
  - disbursal trigger

---

## Navigation Recommendation

Recommended main navigation:

1. Dashboard
2. Clients
3. Journeys
4. Underwriting
5. Disbursal
6. Repayments
7. Collections
8. Support
9. Kiosks
10. Reports
11. Admins
12. Settings

Do not mix support and collections into one generic table.
They should be separate modules because the workflows are different.

---

## Key Screens and Table Requirements

### Client List

Columns:

- name
- mobile
- PAN
- email
- lifecycle / risk
- current journey step
- latest loan stage
- payment status
- kiosk
- updated at

Actions:

- open client 360
- block / unblock
- set risk level
- add note
- create support case

### Incomplete Journey Queue

Columns:

- client
- mobile
- PAN
- current step
- last completed step
- idle minutes
- last error
- updated at

Actions:

- open journey snapshot
- create support case
- mark customer contacted

### Collections Queue

Columns:

- loan id
- client
- mobile
- total outstanding
- principal outstanding
- interest outstanding
- total paid
- payment state
- days past due
- bucket
- next follow-up
- assigned agent

Actions:

- open collection case
- add interaction
- set PTP
- mark resolved

### Client 360 Timeline

Must show:

- OTP sent / verified
- Digilocker created / fetched
- face match result
- bank verification result
- journey saved / resumed
- eligibility result
- loan created
- sanction sent
- disbursal completed
- payment success / failure
- collection interactions

Primary source:

- `journey_step_events`

---

## Backend Recommendations For Admin Panel Quality

### 1. Build Admin APIs Around Read Models

For admin pages with large lists, avoid direct table coupling in frontend.

Preferred pattern:

- backend route
- route reads from view or service query
- returns normalized admin DTO

Example:

- `/api/admin/collections/queue`
- `/api/admin/journeys/incomplete`
- `/api/admin/client/:id/360`

### 2. Keep Existing Routes, Add New Admin-Specific Routes

Do not overload existing customer routes for admin use.

Recommended new APIs:

- `GET /api/admin/journeys/incomplete`
- `GET /api/admin/journeys/:mobile-or-userId/timeline`
- `GET /api/admin/collections/queue`
- `GET /api/admin/collections/:loanId`
- `POST /api/admin/collections/:loanId/interaction`
- `GET /api/admin/payments/:loanId`
- `GET /api/admin/client/:id/360`
- `POST /api/admin/support-cases`
- `GET /api/admin/support-cases`
- `POST /api/admin/support-cases/:id/update`

### 3. Standardize Response Shapes

For every admin list endpoint:

- `success`
- `rows`
- `pagination`
- `summary`

For every detail endpoint:

- `success`
- `details`
- `timeline`
- `related`

### 4. Audit Sensitive Admin Actions

Every admin write action must generate audit logs.

Mandatory audit targets:

- client risk/block updates
- BRE config changes
- runtime feature changes
- rate-limit changes
- disbursal triggers
- support case closures
- collection resolution actions

---

## Security Requirements

### Mandatory Improvements

The current admin login route compares `password_hash` directly.
For production-grade admin panel creation, this should be hardened.

Recommended improvements:

- hash admin passwords using `bcrypt`
- issue backend admin JWT or secure session token
- add route middleware for admin auth
- add role/permission middleware
- implement session expiry
- support forced logout by `session_version`
- require dual approval for destructive actions

### Sensitive Action Controls

Require approval / second-factor for:

- promoting to `SUPER_ADMIN`
- deleting admins
- enabling/disabling key runtime controls
- disbursal override
- client unblock when risk is high

---

## Reporting Requirements

The admin panel should expose both operational and analytical reports.

### Operational Reports

- incomplete journeys by step
- payment failures
- bank verification failures
- face match mismatches
- voucher failures
- overdue accounts

### Business Reports

- lead to login conversion
- login to eligibility conversion
- eligibility to sanction conversion
- sanction to disbursal conversion
- disbursal to repayment conversion
- kiosk-wise productivity
- BRE segment distribution
- overdue bucket distribution

### Export

CSV export is enough for phase 1.

---

## Suggested Build Phases

### Phase 1

Build immediately using existing APIs and views:

- admin login
- dashboard
- client list
- client details
- kiosks
- BRE config
- runtime config
- reports
- audit logs

### Phase 2

Use new operational tables:

- incomplete journeys
- journey timeline
- support case list
- collection queue
- repayment balance analysis

### Phase 3

Add workflow features:

- collection interactions
- support case lifecycle
- manual review queue
- disbursal ops board
- loan-level timeline

### Phase 4

Harden security and governance:

- hashed admin passwords
- session middleware
- action authorization middleware
- approval gates for critical actions

---

## Recommended Frontend Build Pattern

Suggested structure:

- `AdminApp`
- `modules/dashboard`
- `modules/clients`
- `modules/journeys`
- `modules/underwriting`
- `modules/disbursal`
- `modules/repayments`
- `modules/collections`
- `modules/support`
- `modules/kiosks`
- `modules/reports`
- `modules/admins`
- `shared/components`
- `shared/api`
- `shared/auth`

Recommended UI behavior:

- persistent filters
- saved table views
- global search by mobile / PAN / loan id
- timeline drawer for client events
- side panel instead of modal overload

---

## Minimum Must-Have APIs To Add Next

To support a truly clean admin panel, these backend APIs should be added next:

1. `GET /api/admin/client/:id/360`
2. `GET /api/admin/journeys/incomplete`
3. `GET /api/admin/journeys/:mobile/timeline`
4. `GET /api/admin/collections/queue`
5. `GET /api/admin/collections/:loanId`
6. `POST /api/admin/collections/:loanId/interaction`
7. `GET /api/admin/support-cases`
8. `POST /api/admin/support-cases`
9. `POST /api/admin/support-cases/:id/update`

These should use the new tables and views already added to `livekiosk`.

---

## Final Recommendation

Do not build the admin panel as a single generic dashboard.

Build it as an operational workspace with dedicated modules for:

- client support
- journey monitoring
- underwriting control
- disbursal operations
- repayment monitoring
- collections
- admin governance

This backend is now close to supporting that model, but the next best investment is to add the admin-specific read APIs listed above so the frontend can stay clean and stable.

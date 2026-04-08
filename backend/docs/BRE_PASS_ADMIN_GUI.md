# BRE Pass Admin GUI Contract

This document defines how the upgraded `bre_pass` table should be presented and edited from the admin panel.

Goal:
- let admins create targeted BRE overrides without touching SQL
- support both full approval and feature-wise override behavior
- keep backward compatibility with old `bre_pass` rows

Code reference:
- table + migration logic: [backend/server.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/server.js#L5579)
- matching logic: [backend/server.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/server.js#L5671)
- feature override application: [backend/server.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/server.js#L5842)
- decision override application: [backend/server.js](/Users/ravi/projects/kiosk/kiosk-frontend/backend/server.js#L5900)

## Purpose

`bre_pass` is now an admin-controlled override table for BRE behavior.

It can do three kinds of control:
- force approve a customer
- force decline a customer
- override individual BRE input fields and let the BRE engine react naturally

This is different from `bre_rule_settings`:
- `bre_rule_settings` changes global BRE thresholds/config for everyone
- `bre_pass` changes behavior for one targeted user/mobile/PAN match

## Supported Modes

Field: `pass_mode`

Allowed values:
- `FULL_APPROVE`
- `FEATURE_OVERRIDE_ONLY`
- `DECLINE_OVERRIDE`

Meaning:
- `FULL_APPROVE`: bypass BRE and approve
- `FEATURE_OVERRIDE_ONLY`: do not bypass final decision; only alter underwriting inputs
- `DECLINE_OVERRIDE`: bypass BRE and decline

Backward compatibility:
- old rows without `pass_mode` behave like `FULL_APPROVE`

## Matching Rules

A row can match by any of:
- `user_id`
- `mobile_number`
- `pan_number`

At least one identity field should be present in the admin UI.

When multiple rows match, selection order is:
1. highest `priority`
2. more specific match: `user_id` over `mobile_number` over `pan_number`
3. latest `updated_at`
4. latest `id`

Only rows are considered if:
- `is_active = true`
- `valid_from` is null or already reached
- `expires_at` is null or not expired
- `max_usage_count` is null or `used_count < max_usage_count`
- `rule_scope` matches the current route context if set
- `engine_scope` matches the current active BRE engine if set
- `conditions_json` matches if present

## Table Fields

Core targeting:
- `id`
- `user_id`
- `mobile_number`
- `pan_number`

Behavior control:
- `pass_mode`
- `priority`
- `rule_scope`
- `engine_scope`
- `valid_from`
- `expires_at`
- `is_active`
- `max_usage_count`

Audit / ownership:
- `remarks`
- `created_by`
- `approved_by`
- `reference_id`
- `used_count`
- `last_used_at`
- `created_at`
- `updated_at`

Advanced payloads:
- `metadata`
- `conditions_json`
- `decision_override_payload`

## Recommended Admin Form Layout

### 1. Identity

Fields:
- `user_id`
- `mobile_number`
- `pan_number`

Validation:
- require at least one of the three
- normalize PAN to uppercase
- trim mobile

### 2. Override Type

Field:
- `pass_mode`

UI:
- radio buttons or segmented control
- default to `FEATURE_OVERRIDE_ONLY` for safer manual usage

Recommended labels:
- `Feature Override`
- `Force Approve`
- `Force Decline`

### 3. Scope

Fields:
- `priority`
- `rule_scope`
- `engine_scope`
- `valid_from`
- `expires_at`
- `max_usage_count`
- `is_active`

Suggested UI:
- `priority`: number input
- `rule_scope`: multi-select
- `engine_scope`: multi-select
- `valid_from` / `expires_at`: datetime picker
- `max_usage_count`: number input with blank = unlimited
- `is_active`: toggle

Recommended `rule_scope` options:
- `auth_login_existing_user`
- `auth_login_new_user`
- `check_eligibility`
- `user_data_current_offer`

Recommended `engine_scope` options:
- `FINNCUBE_V2`
- `LEGACY_V1`

Storage format:
- `rule_scope` stored as comma-separated string
- `engine_scope` stored as comma-separated string

Examples:
- `check_eligibility`
- `auth_login_existing_user,auth_login_new_user`
- `FINNCUBE_V2`

### 4. Feature Overrides

Stored in:
- `metadata.featureOverrides`

This is the most important section for the GUI.

These values override the underwriting snapshot before BRE evaluation.

Recommended fields to expose:
- `cibilScore`
- `monthlySalary`
- `totalSalary`
- `salarySource`
- `settlementLast3Months`
- `defaultLast3Months`
- `overdueAmountLast3Months`
- `recentPersonalLoanAmountLast3Months`
- `totalBorrowingLast24Months`
- `overdueAmountLast6Months`
- `maxDpdLast3Months`
- `writeOffLast3Months`
- `aaBounceCountLast1Month`
- `aaBounceCountLast3Months`
- `estimatedSalaryFromBureau`
- `bureauEstimatedLoanAmount`
- `averageEligibleAaCreditsLast6Months`
- `netSurplusIncomeEstimateAmount`
- `activeLoansCount`
- `settlementLast3Years`
- `hasHomeLoan`
- `hasCarLoan`
- `hasOtherLoan`
- `hasBureauLoanSignal`
- `detectedLoanTypes`

Alias support exists in code for:
- `isSettlementLast3Months`
- `isDefaultLast3Months`
- `isWriteOffLast3Months`
- `isHomeLoan`
- `isCarLoan`
- `isOtherLoan`

GUI recommendation:
- use canonical names, not alias names

UI control types:
- numeric fields: number input
- boolean fields: toggle
- `detectedLoanTypes`: tag input or multi-value text box
- `salarySource`: select or free text

Important behavior:
- for numeric fields, boolean `true` becomes `1`, `false` becomes `0`
- blank field means "do not override"

Example payload:

```json
{
  "featureOverrides": {
    "settlementLast3Months": 1,
    "overdueAmountLast3Months": 0,
    "bureauEstimatedLoanAmount": 16000
  }
}
```

### 5. Decision Overrides

Stored in:
- `decision_override_payload`

Use this when admin wants to directly influence final decision output rather than only BRE inputs.

Recommended fields to expose:
- `approved`
- `decisionStatus`
- `amount`
- `offeredAmount`
- `ruleCode`
- `reason`
- `displayReason`
- `segmentCode`
- `productCode`

GUI recommendation:
- keep this in an "Advanced" accordion
- show warning text because this is stronger than feature override

Example payload:

```json
{
  "amount": 12000,
  "decisionStatus": "APPROVED",
  "ruleCode": "OPS_OVERRIDE",
  "reason": "Approved manually by underwriting ops"
}
```

### 6. Conditional Guards

Stored in:
- `conditions_json`

Current code supports:
- `sourceContext`
- `source_context`
- `route`
- `engineVersion`
- `engine_version`

Example:

```json
{
  "sourceContext": ["check_eligibility"],
  "engineVersion": ["FINNCUBE_V2"]
}
```

GUI recommendation:
- keep this as optional advanced controls
- for first version, it is enough to expose route and engine selectors and map them into `conditions_json`

## Recommended UX Behavior

For safer admin usage:
- default new row to `FEATURE_OVERRIDE_ONLY`
- hide raw JSON by default
- show "Advanced JSON" only for power users
- preview normalized payload before save
- warn when `FULL_APPROVE` or `DECLINE_OVERRIDE` is selected
- warn when both feature overrides and decision overrides are empty
- warn when no identity field is present
- warn if `expires_at` is in the past
- warn if `max_usage_count` is `0`

## Suggested List View Columns

For the admin listing page, show:
- `id`
- `is_active`
- `pass_mode`
- `user_id`
- `mobile_number`
- `pan_number`
- `priority`
- `rule_scope`
- `engine_scope`
- `used_count`
- `max_usage_count`
- `valid_from`
- `expires_at`
- `approved_by`
- `reference_id`
- `updated_at`

Helpful badges:
- `Active`
- `Expired`
- `Scheduled`
- `Usage Exhausted`
- `Feature Override`
- `Full Approve`
- `Decline Override`

## Suggested Create Payload Shape

This is the recommended frontend payload contract for a future admin API.

```json
{
  "user_id": null,
  "mobile_number": "8986566181",
  "pan_number": "LCAPS6487E",
  "pass_mode": "FEATURE_OVERRIDE_ONLY",
  "priority": 10,
  "rule_scope": ["check_eligibility"],
  "engine_scope": ["FINNCUBE_V2"],
  "valid_from": null,
  "expires_at": null,
  "max_usage_count": null,
  "is_active": true,
  "remarks": "Manual override for investigation case",
  "created_by": "ops_admin",
  "approved_by": "risk_manager",
  "reference_id": "CASE-10482",
  "feature_overrides": {
    "settlementLast3Months": 1,
    "overdueAmountLast3Months": 0
  },
  "decision_overrides": null,
  "conditions": {
    "sourceContext": ["check_eligibility"],
    "engineVersion": ["FINNCUBE_V2"]
  }
}
```

Backend mapping recommendation:
- `rule_scope` array -> comma-separated string
- `engine_scope` array -> comma-separated string
- `feature_overrides` -> `metadata.featureOverrides`
- `decision_overrides` -> `decision_override_payload`
- `conditions` -> `conditions_json`

## Suggested Edit Rules

Allow editing:
- `pass_mode`
- `priority`
- `rule_scope`
- `engine_scope`
- `valid_from`
- `expires_at`
- `max_usage_count`
- `is_active`
- `remarks`
- `approved_by`
- `reference_id`
- feature overrides
- decision overrides
- conditions

Do not let admins edit directly in normal UI:
- `used_count`
- `last_used_at`
- `created_at`
- `updated_at`

Optional admin action:
- `Reset usage counter`

## Recommended API Endpoints

These are not implemented yet, but this is the clean contract for the GUI.

- `GET /api/admin/bre-pass`
  Purpose: paginated list with filters

- `GET /api/admin/bre-pass/:id`
  Purpose: fetch one row for edit drawer

- `POST /api/admin/bre-pass`
  Purpose: create row

- `POST /api/admin/bre-pass/:id`
  Purpose: update row

- `POST /api/admin/bre-pass/:id/toggle`
  Purpose: quick activate/deactivate

- `POST /api/admin/bre-pass/:id/reset-usage`
  Purpose: reset `used_count`

## Filters For Admin List

Recommended filters:
- `is_active`
- `pass_mode`
- `mobile_number`
- `pan_number`
- `reference_id`
- `approved_by`
- `rule_scope`
- `engine_scope`
- `expired`
- `scheduled`
- `usage_exhausted`

## Audit Recommendations

Every create/update/toggle action should write an admin audit log with:
- who changed it
- previous value
- new value
- ticket/reference id
- timestamp

Recommended audit action names:
- `BRE_PASS_CREATE`
- `BRE_PASS_UPDATE`
- `BRE_PASS_TOGGLE`
- `BRE_PASS_RESET_USAGE`

## First Version Recommendation

For the first admin GUI version, implement only:
1. list page
2. create/edit drawer
3. identity section
4. mode selector
5. scope section
6. feature override section
7. activate/deactivate action

Keep these in phase 2:
- raw JSON editors
- decision overrides
- conditions editor
- usage reset

That gives operations a safe usable panel quickly, while keeping advanced controls available later.

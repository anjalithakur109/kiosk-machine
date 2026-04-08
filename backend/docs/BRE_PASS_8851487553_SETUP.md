# Create Manual BRE Rule

Set up a one-customer exception without touching the database directly.

This document shows the exact admin-panel values to use for the manual BRE rule for:

- Mobile: `8851487553`
- PAN: `EKOPA5440Q`

Goal:

- approve the customer through BRE pass
- target the login journey
- return `50000` on the login flow

Important note:

- in the current live runtime, `auth_login_existing_user` and `auth_login_new_user` are the safest scopes for forcing the manual amount
- `user_data_current_offer` is currently still resolving to `100000` in live behavior, so do not use that scope if your immediate goal is a guaranteed `50000`

## Simple Dropdown Mode

Use only these values in the admin form.

### Who This Applies To

- `User ID`: blank
- `Mobile Number`: `8851487553`
- `PAN Number`: `EKOPA5440Q`

### What Should Happen

- Dropdown: `Approve Customer`

### When And Where To Use This Rule

- `Priority`: `10`
- `Start Time`: blank
- `End Time`: `08/04/2026, 07:31 PM`
- `Usage Limit`: `3`
- `Active`: `ON`

Journey dropdown or multi-select:

- select `auth_login_existing_user`
- select `auth_login_new_user`

Do not select:

- `check_eligibility`
- `user_data_current_offer`

Engine dropdown or multi-select:

- select `FINNCUBE_V2`

Do not select:

- `LEGACY_V1`

### BRE Input Values To Change

For the simplest setup, leave all BRE input override fields blank.

If your team wants to keep the existing input overrides, use:

- `Monthly Salary`: `400000`
- `Total Salary`: `480000`
- `Salary Source`: `480000`
- `Overdue Amount Last 3 Months`: `0`
- `Recent Personal Loan Amount Last 3 Months`: `10`
- `Total Borrowing Last 24 Months`: `40000`
- `Overdue Amount Last 6 Months`: `0`
- `Max DPD Last 3 Months`: `0`
- `Write Off Last 3 Months`: `No`
- `AA Bounce Count Last 1 Month`: `1`
- `AA Bounce Count Last 3 Months`: `1`
- `Estimated Salary From Bureau`: `480000`
- `Bureau Estimated Loan Amount`: `480000`
- `Active Loans Count`: `3`
- `Has Home Loan`: `Yes`

Leave every other field as:

- `Do not override`

### Notes And Approval Details

- `Reason / Notes`: `50000 manual approve`
- `Created By`: blank
- `Approved By`: blank
- `Reference ID`: blank

### Advanced Decision Override

If the admin GUI shows a decision override section, paste this:

```json
{
  "approved": true,
  "decisionStatus": "APPROVED",
  "amount": 50000,
  "offeredAmount": 50000,
  "ruleCode": "BRE_PASS_MANUAL",
  "reason": "Manual BRE override",
  "displayReason": "Your offer was approved manually.",
  "segmentCode": "BRE_PASS_MANUAL",
  "productCode": "MANUAL_OVERRIDE"
}
```

## Expected Saved Shape

After saving, the rule should look conceptually like this:

```json
{
  "user_id": null,
  "mobile_number": "8851487553",
  "pan_number": "EKOPA5440Q",
  "pass_mode": "FULL_APPROVE",
  "priority": 10,
  "rule_scope": [
    "auth_login_existing_user",
    "auth_login_new_user"
  ],
  "engine_scope": [
    "FINNCUBE_V2"
  ],
  "valid_from": null,
  "expires_at": "2026-04-08T19:31",
  "max_usage_count": 3,
  "is_active": true,
  "remarks": "50000 manual approve",
  "decision_override_payload": {
    "approved": true,
    "decisionStatus": "APPROVED",
    "amount": 50000,
    "offeredAmount": 50000,
    "ruleCode": "BRE_PASS_MANUAL",
    "reason": "Manual BRE override",
    "displayReason": "Your offer was approved manually.",
    "segmentCode": "BRE_PASS_MANUAL",
    "productCode": "MANUAL_OVERRIDE"
  }
}
```

## Recommended Test Steps

1. Save the BRE pass with the values above.
2. Log out the customer session for `8851487553`.
3. Log in again using the same mobile number.
4. Confirm the login response shows `50000`.
5. Continue the journey from a fresh login session.

## Current Limitation

At the time of writing:

- login flow is honoring the manual `50000` override
- `user_data_current_offer` in live runtime is still resolving to `100000`

Because of that, login-scoped usage is the recommended workaround until the backend runtime for `/api/user-data` is fixed or redeployed.

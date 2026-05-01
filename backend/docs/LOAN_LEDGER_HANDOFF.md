# Loan Ledger Handoff

Checked against the current backend state on `2026-04-30`.

This document is the handoff note for the new canonical money ledger in the kiosk backend. It is meant for the next agent or developer who needs to continue the admin setup, reporting, or migration work without re-discovering the full flow.

---

## 1. What Was Added

The new canonical table is:
  
- `loan_ledger_entries`

It now stores the money-event history for each loan, including:

- `DISBURSAL`
- `PAYMENT_EVENT`
- `PAYMENT_ALLOCATION`
- `COLLECTION_SNAPSHOT`

The table is created and backfilled in:

- [`backend/server.js`](/Users/ravi/projects/kiosk/kiosk-frontend/backend/server.js#L5782)

The live sync helper is:

- [`backend/services/loanLedgerService.js`](/Users/ravi/projects/kiosk/kiosk-frontend/backend/services/loanLedgerService.js)

---

## 2. Current Design

The system is now ledger-first for money-related flows.

### Primary source of truth

- `loan_ledger_entries`

### Still kept as compatibility mirrors

- `loan_journeys`
- `payment_transactions`
- `payment_allocations`
- `collection_cases`

The mirrors still exist so the app remains stable while the migration settles.

---

## 3. What the Ledger Drives Now

The runtime read paths now use the ledger first for:

- repayment visibility
- base repayment due
- overdue / collection due
- penalty / late interest
- overpaid / closed state
- collection queue summaries
- admin loan-ledger inspection

Important route and service locations:

- [`backend/routes/loanRoutes.js`](/Users/ravi/projects/kiosk/kiosk-frontend/backend/routes/loanRoutes.js)
- [`backend/routes/adminRoutes.js`](/Users/ravi/projects/kiosk/kiosk-frontend/backend/routes/adminRoutes.js)
- [`backend/routes/supportRoutes.js`](/Users/ravi/projects/kiosk/kiosk-frontend/backend/routes/supportRoutes.js)
- [`backend/services/loanLedgerService.js`](/Users/ravi/projects/kiosk/kiosk-frontend/backend/services/loanLedgerService.js)

---

## 4. Read / Write Flow

### Write path

New money events are appended to `loan_ledger_entries` from:

- payment creation
- payment success / callback handling
- disbursal / sanction lifecycle
- collection sync updates

The legacy tables still receive mirror writes during the transition.

### Read path

The runtime now prefers:

1. `loan_ledger_entries`
2. legacy mirror tables only where needed for compatibility

The important behavior is:

- payment allocation rebuilds are ledger-led
- collection snapshot display is ledger-led
- repayment page and client dashboard use the ledger-backed amount logic

---

## 5. Admin Setup Guidance

If you are wiring the admin panel, bind the following screens to the ledger-backed data:

### Client / Loan 360

Use:

- `GET /api/admin/loan-ledger/:loanId`
- support client overview routes
- repayment APIs for live balance display

Show these sections:

- loan master data from `loan_journeys`
- payment events from `loan_ledger_entries`
- payment allocations from `loan_ledger_entries`
- latest collection snapshot from `loan_ledger_entries`

### Collections Queue

The admin collections queue should read the latest `COLLECTION_SNAPSHOT` from the ledger.

The queue should show:

- base repayment due
- overdue / collection due
- penalty / late interest
- total paid
- overpaid amount
- current payment state

### Repayment Screen

The repayment UI should display:

- `baseRepaymentDue`
- `collectionDueAmount`
- `penaltyLateInterest`
- `dueAmount`

Do not show a single overloaded “pending” figure without labels.

---

## 6. Important Implementation Notes

### DPD handling

CRIF DPD is now treated as a history bucket signal, not an overdue-amount-derived value.

The parser fix prevents `OVERDUE-AMT` from being misread as DPD.

Relevant files:

- [`backend/services/crifService.js`](/Users/ravi/projects/kiosk/kiosk-frontend/backend/services/crifService.js)
- [`backend/services/underwritingSignals.js`](/Users/ravi/projects/kiosk/kiosk-frontend/backend/services/underwritingSignals.js)

### Offer decisions

Offer decisions are still recorded in:

- `offer_decision_audit_logs`

But the current stored decision is historical. If underwriting logic changes, the decision row must be regenerated, not expected to self-update.

### Mirror tables

Do not delete the mirror tables yet.

The current safe state is:

- ledger for runtime truth
- mirrors for compatibility and rollback safety

---

## 7. Verification Points

If something looks wrong, check these first:

1. `loan_ledger_entries` has the expected `PAYMENT_EVENT` and `COLLECTION_SNAPSHOT` rows.
2. `loanLedgerService.syncLoanOperationalState()` is populating the derived loan state.
3. `GET /api/repayments` is using the ledger-backed amount fields.
4. `GET /api/admin/loan-ledger/:loanId` returns the expected event chain.
5. The frontend is pointed at the deployed backend that contains these changes.

---

## 8. Next Safe Cleanup Step

Once the ledger has stayed stable in production for a while, the next cleanup pass can remove the remaining mirror writes for:

- `payment_transactions`
- `payment_allocations`
- `collection_cases`

Do not remove `loan_journeys` yet. It still serves as the master loan/application record.


# Finncube Rule Engine V2

## Purpose
This document defines the backend integration contract for the versioned Finncube eligibility engine added for `/api/check-eligibility`.

## Files
- `backend/businessRules/finncubeRuleEngine.v2.json`
- `backend/businessRules/eligibilityRuleEngine.js`

## Active Engine Control
- `BRE_ENGINE_VERSION=finncube_v2`
  Default active mode for `/api/check-eligibility`.
- `BRE_ENGINE_VERSION=legacy_v1`
  Rollback-safe mode if you need to temporarily return to the old decisioning path.
- `BRE_SHADOW_ENGINE_VERSION=finncube_v2`
  Runs the new engine in non-blocking shadow mode while legacy remains active.
- `BRE_V2_FALLBACK_TO_LEGACY=true`
  If v2 returns `INSUFFICIENT_DATA`, legacy v1 remains the final decision.

## Rollback
Fast rollback requires no code change:

```bash
BRE_ENGINE_VERSION=legacy_v1
BRE_SHADOW_ENGINE_VERSION=
```

If v2 is active and you want observation without impact:

```bash
BRE_ENGINE_VERSION=legacy_v1
BRE_SHADOW_ENGINE_VERSION=finncube_v2
BRE_V2_FALLBACK_TO_LEGACY=true
```

## Request Input Contract
The existing request body remains valid:

```json
{
  "userId": 123,
  "aadhaar": "XXXXXXXXXXXX",
  "pan": "ABCDE1234F",
  "mobile": "9876543210"
}
```

V2 can additionally consume optional underwriting inputs when available:

```json
{
  "monthlySalary": 45000,
  "totalSalary": 45000,
  "salarySource": "ACCOUNT_AGGREGATOR",
  "settlementLast3Months": 0,
  "defaultLast3Months": 0,
  "overdueAmountLast3Months": 0,
  "recentPersonalLoanAmountLast3Months": 25000,
  "totalBorrowingLast24Months": 120000,
  "overdueAmountLast6Months": 0,
  "maxDpdLast3Months": 0,
  "writeOffLast3Months": 0,
  "aaBounceCountLast1Month": 0,
  "aaBounceCountLast3Months": 1,
  "estimatedSalaryFromBureau": 42000,
  "averageEligibleAaCreditsLast6Months": 38000,
  "netSurplusIncomeEstimateAmount": 30000,
  "activeLoansCount": 0,
  "settlementLast3Years": 0
}
```

Derived business-rule fields added by `buildFinncubeUnderwritingSnapshot`:

- `incomeValidationStatus`
  Possible values:
  - `AA_SALARY_VERIFIED`
  - `CRIF_LOAN_FALLBACK`
  - `AA_SALARY_NOT_DETECTED`
- `needsManualSalaryAccountReview` is always `false`
- `manualSalaryAccountMessage` is always `null`

This lets admins and programmers change the income-path gate directly in
`backend/businessRules/finncubeRuleEngine.v2.json` by editing rules against
`incomeValidationStatus`, instead of hard-coding that logic in the route.

## Glossary
- `AA`: Account Aggregator bank-data flow used to analyze salary credits and banking behavior.
- `PF`: Processing Fee charged on the approved loan amount.
- `DPD`: Days Past Due, used to measure how many days a repayment was overdue.
- `NTC`: New To Credit or No Score customer segment.
- `CIBIL`: Bureau credit score used for segment selection.
- `overdueAmount`: unpaid overdue amount reported in bureau data.
- `default`: a negative repayment status showing the borrower failed to repay as expected.
- `settlement`: a loan/account settled for less than full dues, treated as a negative bureau signal.
- `write-off`: a loan marked written off by the lender.
- `activeLoansCount`: number of live loans currently reported in bureau data.
- `salarySource = ACCOUNT_AGGREGATOR`: salary was identified from AA bank credits.
- `incomeValidationStatus`: business-rule income status such as `AA_SALARY_VERIFIED`, `CRIF_LOAN_FALLBACK`, or `AA_SALARY_NOT_DETECTED`.

## Response Contract
`/api/check-eligibility` still returns the existing top-level fields:
- `success`
- `message`
- `cibil`
- `isEligible`
- `offeredAmount`
- `offerRule`
- `inquiryRefNo`
- `bureauStatus`
- `applicantName`
- `creditReport`

New fields:
- `shadowOfferRule` when shadow evaluation is enabled

`offerRule` now supports the richer evaluator shape:

```json
{
  "engineVersion": "finncube_v2",
  "approved": true,
  "decisionStatus": "APPROVED",
  "amount": 16000,
  "offeredAmount": 16000,
  "ruleCode": "CIBIL_510_599",
  "segmentCode": "CIBIL_510_599",
  "productCode": "INSTANT_SUBPRIME_SALARY_LINKED",
  "pricing": {
    "interestType": "PER_DAY",
  "interestPerDay": 0.01,
  "processingFeePercent": 10,
    "gstApplicable": true
  },
  "maxTenureDays": 45,
  "reasons": []
}
```

## Notes
- V2 is strict about missing underwriting fields and returns `INSUFFICIENT_DATA` rather than silently approving.
- The super-prime `>700` segment now uses the same `1%` per day interest and `10%` processing fee policy as the rest of the active bands.
- Current login and onboarding flows still use the legacy rule path; only `/api/check-eligibility` is version-switched in this change.

## Active Rule Summary
- No Score / New to Credit:
  salary must be `>= 25000`, salary must come from AA, loan amount is fixed `10000`, interest `1%` per day, PF `10%`.
- `510-599` CIBIL:
  salary must be `>= 25000`, no settlement/default in last 3 months, overdue in last 3 months must be `<= 5000`, loan amount is `40%` of salary capped at `20000`, interest `1%` per day, PF `10%`.
- `600-700` CIBIL:
  must pass bureau + AA hygiene checks, overdue in last 6 months must be `<= 25000`, loan amount is the lowest eligible amount from AA salary, bureau payday-loan average, AA small-credit average, or active-loan-based estimate, capped at `50000`, interest `1%` per day, PF `10%`.
- `>700` CIBIL:
  salary must be `>= 150000`, salary must be from AA, no active loans, no settlement in 3 years, loan amount `80000`, interest `1%` per day, PF `10%`.

## Policy Control
The system is rule-driven, not self-learning:
- it will follow the central rule schema in `backend/businessRules/finncubeRuleEngine.v2.json`
- it can infer underwriting signals from AA and CRIF data
- it should not change lending policy automatically without an approved rule update

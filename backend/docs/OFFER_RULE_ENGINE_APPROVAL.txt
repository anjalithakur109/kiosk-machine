# Offer Rule Engine - Approval Document

## 1. Objective
Define and approve the production business rules used to compute the loan offer amount from CRIF credit response data.

Implementation reference:
- Rule engine: `backend/businessRules/offerRuleEngine.js`
- Integration points: `backend/server.js` (`/api/login`, `/api/check-eligibility`)

---

## 2. Approved Decision Logic

### Decision Flow Diagram
```text
Start
  |
  v
Read CRIF credit report
  |
  v
Is (Auto/Personal loan >= 5,00,000 OR credit score > 700)?
  |\
  | yes
  |  \
  |   v
  |  No current overdue?
  |    |\
  |    | yes
  |    |  \
  |    |   v
  |    |  Good recent repayment history?
  |    |    |\
  |    |    | yes --> Offer 50,000  [HIGH_TIER_50K]
  |    |    |
  |    |    no
  |    |
  |    no
  |
  no
  |
  v
Is credit score >= 700?
  |\
  | yes --> Offer 40,000  [SCORE_700_PLUS]
  |
  no
  |
  v
Is credit score between 650 and 699?
  |\
  | yes --> Offer 40,000  [SCORE_650_699]
  |
  no
  |
  v
Is credit score between 600 and 649?
  |\
  | yes --> Offer 30,000  [SCORE_600_649]
  |
  no
  |
  v
Offer 15,000  [BASE_TIER_15K]
```

### System Integration Diagram
```text
CRIF Response
    |
    v
backend/server.js
  /api/login
  /api/check-eligibility
    |
    v
backend/businessRules/offerRuleEngine.js
    |
    v
Rule evaluation result
  - offeredAmount
  - offerRule.ruleCode
  - offerRule.reason
  - offerRule.score
  - offerRule.checks
    |
    v
API response + user.loan_target update
```

### Rule A - High Tier Offer (`₹50,000`)
Offer `₹50,000` only when **all** of the following are true:
- (`Auto/Personal loan >= ₹5,00,000`) **OR** (`Credit score > 700`)
- No current overdue
- Good recent repayment history

Rule code: `HIGH_TIER_50K`

### Rule B - Score Tier (`₹40,000`)
Offer `₹40,000` when:
- Credit score `>= 700` (and Rule A did not pass), OR
- Credit score between `650` and `699`

Rule codes:
- `SCORE_700_PLUS`
- `SCORE_650_699`

### Rule C - Score Tier (`₹30,000`)
Offer `₹30,000` when:
- Credit score between `600` and `649`

Rule code: `SCORE_600_649`

### Rule D - Base Tier (`₹15,000`)
Offer `₹15,000` when:
- Credit score is below `600`, or unavailable

Rule code: `BASE_TIER_15K`

---

## 3. Data Inputs Used
From `creditReport`:
- `creditScore`
- `hasLargeAutoOrPersonalLoan`
- `maxAutoOrPersonalLoanAmount`
- `accountSummary.PRIMARY-ACCOUNTS-SUMMARY.OVERDUE-ACCOUNTS`
- `accountSummary.PRIMARY-ACCOUNTS-SUMMARY.TOTAL-AMT-OVERDUE`
- `accountSummary.PERFORM-ATTRIBUTES`:
  - `NEW-DELINQ-ACCOUNT-IN-LAST-SIX-MONTHS`
  - `NUMBER-OF-LOANS-DELINQUENT-IN-LAST-12-MONTHS`
  - `MAX-DELINQ-INCREASE-12-MONTHS`
  - `TOTAL-DELINQ-INCREASE-12-MONTHS`

---

## 4. Configurable Parameters (Env-Based)

Configured via `.env` (backend-loaded):
- `BRE_OFFER_LOW_SCORE_AMOUNT` (default `10000`)
- `BRE_OFFER_HIGH_TIER_AMOUNT` (default `50000`)
- `BRE_OFFER_SCORE_700_PLUS_AMOUNT` (default `40000`)
- `BRE_OFFER_SCORE_650_699_AMOUNT` (default `40000`)
- `BRE_OFFER_SCORE_600_649_AMOUNT` (default `30000`)
- `BRE_OFFER_DEFAULT_AMOUNT` (default `15000`)
- `BRE_MIN_LARGE_LOAN_AMOUNT` (default `500000`)
- `BRE_MIN_HIGH_TIER_SCORE` (default `700`)
- `BRE_MIN_SCORE_650_TIER` (default `650`)
- `BRE_MIN_SCORE_600_TIER` (default `600`)

---

## 5. API Output Contract
Rule evaluation is returned in response payload:
- `offeredAmount` (number)
- `offerRule` object:
  - `ruleCode`
  - `reason`
  - `score`
  - `checks` (boolean diagnostics)

Applied in:
- Login flow response (`/api/login`)
- Eligibility check response (`/api/check-eligibility`)

`user.loan_target` is also set from computed `offeredAmount`.

---

## 6. Review Findings (For Approval)

### Finding 1 (Medium): Missing repayment indicators block top-tier
Current behavior: if recent repayment indicators are missing in CRIF, `goodRepaymentHistoryRecently=false`, so `₹50,000` path is blocked.

Impact:
- Conservative decisioning.
- Some otherwise strong profiles may downgrade to `₹40,000`.

Status:
- Intentional by current implementation (risk-control posture).
- Requires business sign-off.

### Finding 2 (Low): Missing overdue fields treated as no-overdue
Current behavior: if overdue fields are missing, no-overdue check can pass.

Impact:
- Rare edge case where incomplete bureau data may still satisfy overdue gate.

Status:
- Acceptable for now, but can be tightened in next revision if required.

---

## 7. Suggested Test Cases
1. Score `755`, no overdue, good repayment, no large loan -> `₹50,000` (via score>700 path).
2. Score `710`, overdue present -> `₹40,000`.
3. Score `670` -> `₹40,000`.
4. Score `620` -> `₹30,000`.
5. Score `590` -> `₹15,000`.
6. Score missing -> `₹15,000`.
7. Large auto loan >= `₹5,00,000`, no overdue, good repayment, score `680` -> `₹50,000`.

---

## 8. Approval Checklist
- [ ] Rule amounts approved (`50k / 40k / 30k / 15k`)
- [ ] Thresholds approved (`700`, `650`, `600`, `5L`)
- [ ] Conservative behavior for missing repayment indicators approved
- [ ] API contract (`offeredAmount`, `offerRule`) approved
- [ ] Production rollout + monitoring approved

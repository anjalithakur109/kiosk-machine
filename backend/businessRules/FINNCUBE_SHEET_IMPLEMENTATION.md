# Finncube Sheet Implementation Guide

## Purpose
This file translates the business sheet into an implementation-ready backend plan.
It is intended to be the source of truth before updating:

- `backend/businessRules/finncubeRuleEngine.v2.json`
- `backend/businessRules/eligibilityRuleEngine.js`
- `backend/businessRules/salaryRuleEngine.js`
- `backend/services/underwritingSignals.js`

## Current Status
The existing code partially matches the sheet.

Fully or mostly aligned:
- `510-599` segment
- `600-700` segment mandatory checks
- `>700` segment core gates

Not yet aligned:
- `No Score / New to Credit` fixed-10K behavior
- bureau-based salary estimation from payday loans
- small-credit AA estimation path
- active-loan surplus-income estimation path

## Target Rule Sheet

### 1. No Score / New to Credit
- Segment: no CIBIL score or new-to-credit
- Minimum salary: `>= 25000`
- Loan amount: fixed `10000`
- Interest per day: `0.01`
- Processing fee percent: `10` interst rate 1.25% per day 

Plain-English business interpretation:
- this does **not** mean approve every no-score customer
- it means a thin-file or new-to-credit customer may still receive a starter loan
- that starter loan should be limited to `10000`
- income still needs to be validated, preferably through AA salary evidence
- the idea is to onboard eligible first-time borrowers with a controlled exposure
- after they build repayment history and bureau history, later checks can move them into higher score-based segments

Implementation intent:
- segment match by `NO_HIT_OR_NEW_TO_CREDIT`
- approval should still require salary validation through AA
- amount should be fixed instead of salary-linked

### 2. CIBIL 510-599
- Minimum salary: `>= 25000`
- No settlement in last 3 months
- No default in last 3 months
- No overdue above `5000` in last 3 months
- Loan amount: `40%` of salary with cap `20000`
- Interest per day: `1.25`
- Processing fee percent: `12`

Implementation intent:
- keep `SALARY_LINKED_CAPPED`
- keep AA salary or CRIF loan fallback income-path rule

### 3. CIBIL 600-700
- Personal loan in last 3 months `>= 20000`
- Total borrowing in last 2 years `>= 50000`
- CIBIL score should satisfy segment rule
- Overdue in last 6 months `<= 25000`
- Max DPD in last 3 months `<= 5`
- No write-off/default/settlement in last 3 months
- From AA: no bounce in 1 month and fewer than 6 bounces in 3 months
- Maximum loan amount: `50000`
- Interest per day: `1.0`
- Processing fee percent: `10`

Amount methods from sheet:

#### 3A. Salary-Based via Account Aggregator
- Minimum salary basis: `totalSalary >= 20000`
- Loan amount: `40%` of total salary

#### 3B. Salary Not Available via Bureau-Based Estimation
- Basis: average of last 3 payday loans
- Payday-loan definition:
  - tenure `<= 45 days`
  - amount `<= 100000`
- Tenure calculation:
  - `closedDate - disbursedDate`
- Gap requirement:
  - minimum `45 days` gap
- Reject if inferred salary `< 25000`

#### 3C. Small Credit Transactions via Account Aggregator
- Lookback: last 6 months
- Eligible credits:
  - amount `< 50000`
  - lender/employer name matches a predefined list
- Amount calculation:
  - average of eligible matched credits

#### 3D. Income Estimation Based on Active Loans
- Personal Loan:
  - EMI percent `<50K`: `5%`
  - EMI percent `>50K`: `3%`
  - debt-to-income ratio: `0.55`
- Car Loan:
  - EMI percent `<50K`: `2.5%`
  - EMI percent `>50K`: `1.5%`
  - debt-to-income ratio: `0.65`
- Home Loan:
  - EMI percent `<50K`: `0.75%`
  - EMI percent `>50K`: `0.75%`
  - debt-to-income ratio: `0.65`

Implementation intent:
- keep `MULTI_METHOD_DYNAMIC`
- compute four candidate amounts
- choose the average of all positive eligible amounts
- round down to nearest `1000`

### 4. CIBIL Greater Than 700
- Loan amount up to `80000`
- Minimum salary: `150000`
- No active loans
- No settlement in 3 years
- Salary must be from Account Aggregator

Implementation intent:
- keep `FIXED_AMOUNT`
- set loan amount `80000`
- pricing still needs business confirmation if not finalized

## Required Code Changes

### A. Update Rule Schema
File:
- `backend/businessRules/finncubeRuleEngine.v2.json`

Changes needed:
- change NTC segment from salary-linked capped to fixed `10000`
- update NTC pricing to `1%` per day and `10%` PF
- keep `510-599` segment largely as-is
- keep `600-700` mandatory rules but ensure score wording matches business expectation
- preserve `600-700` dynamic amount selection
- keep `>700` segment with fixed `80000`

### B. Add Bureau Salary Estimation
Files:
- `backend/services/underwritingSignals.js`
- possibly a new helper file if logic grows

Fields to derive:
- `estimatedSalaryFromBureau`

Expected algorithm:
1. read tradelines / loan rows from CRIF report
2. identify payday-loan candidates
3. keep only loans with:
   - amount `<= 100000`
   - tenure `<= 45 days`
4. sort by disbursal/closure date
5. require at least 3 eligible loans
6. require at least 45-day spacing where the sheet expects it
7. average the last 3 eligible payday loans
8. reject the amount if inferred salary is below `25000`

Open dependency:
- current CRIF mapping does not yet expose the detailed payday-loan history needed for this

### C. Add AA Small-Credit Estimation
Files:
- `backend/businessRules/salaryRuleEngine.js`
- `backend/services/underwritingSignals.js`

Fields to derive:
- `averageEligibleAaCreditsLast6Months`

Expected algorithm:
1. read last 6 months AA credits
2. filter credits below `50000`
3. match counterparty/narration against a maintained allowlist
4. average matched credits
5. return `null` when nothing qualifies

Open dependency:
- a lender/employer allowlist source must be defined

### D. Add Active-Loan Surplus Estimation
Files:
- `backend/services/underwritingSignals.js`
- possibly `backend/businessRules/eligibilityRuleEngine.js`

Fields to derive:
- `netSurplusIncomeEstimateAmount`

Expected algorithm:
1. inspect active loans by type and amount
2. estimate EMI using sheet percentages
3. back-calculate income using DTI per loan type
4. compute candidate net-surplus income
5. return final inferred amount for dynamic-method evaluation

Open dependency:
- current CRIF mapping is too shallow for this formula today

### E. Keep Snapshot Wiring Stable
Files:
- `backend/businessRules/eligibilityRuleEngine.js`
- `backend/routes/eligibilityRoutes.js`

Required behavior:
- continue combining AA transaction signals and CRIF signals
- continue deriving `incomeValidationStatus`
- continue fallback to legacy only when business wants it

## Suggested Delivery Order

### Phase 1
- update `finncubeRuleEngine.v2.json` to match the sheet where no new derived data is needed
- especially NTC fixed `10000`

### Phase 2
- add bureau salary estimation
- add AA small-credit estimation

### Phase 3
- add active-loan surplus estimation
- validate dynamic amount selection with real samples

### Phase 4
- create a dedicated BRE simulation API for Postman
- accept mock CRIF + AA payloads
- return the full underwriting snapshot and final decision

## Recommended Test Cases

### NTC
- no score + AA salary `30000` -> approve `10000`
- no score + AA salary `20000` -> reject or insufficient data

### 510-599
- score `550`, salary `40000`, clean bureau -> approve `16000`
- score `550`, settlement last 3 months `1` -> reject

### 600-700
- score `680`, all mandatory checks pass, AA total salary `90000` -> salary method gives `36000`
- score `680`, bureau salary estimate only `42000` -> bureau method gives `16000`
- multiple methods available -> choose the average of the positive eligible amounts

### >700
- score `780`, salary `160000`, no active loans, no settlement in 3 years, AA salary -> approve `80000`
- score `780`, active loans `1` -> reject

## Notes
- The current backend can already evaluate rules, but some sheet-specific derived inputs are not yet produced.
- The cleanest implementation path is to first align the JSON rule schema, then add the missing signal-derivation helpers.

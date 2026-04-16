# Finncube Rule Test Matrix

This test matrix is based on the current backend implementation:

- `backend/businessRules/finncubeRuleEngine.v2.json`
- `backend/businessRules/eligibilityRuleEngine.js`

Important alignment notes:

- The current backend treats `CIBIL <= 0` or missing as the New-to-Credit band. A score of `509` does **not** match New-to-Credit in the active engine.
- The `510-599` band currently uses `1.25%` per day and `12%` processing fee, not `1%` and `10%`.
- The current backend split is `600-700` and `>700`, not `600-749` and `>750`.
- The `>700` band does **not** hard-reject on `activeLoansCount > 0` in the current schema.
- The current `600-700` band checks more conditions than the pasted summary, including `recentPersonalLoanAmountLast3Months`, `totalBorrowingLast24Months`, `overdueAmountLast6Months`, `maxDpdLast3Months`, `writeOffLast3Months`, `defaultLast3Months`, `settlementLast3Months`, and AA bounce checks.

## 1) New to Credit / No Score

| Scenario | Description | Sample test data | Expected backend result | Amount | Notes |
|---|---|---|---|---:|---|
| Min Salary boundary check | No CIBIL score, salary is exactly `25,000`, and AA salary is verified. This checks the minimum salary boundary for New-to-Credit eligibility. | `cibilScore=null, monthlySalary=25000, totalSalary=25000, salarySource=ACCOUNT_AGGREGATOR` | `APPROVED` | `10,000` | Rule code: `NTC_10K` |
| Max Salary boundary check | No CIBIL score, salary is above `25,000`, and AA salary is verified. This confirms salary above the threshold is still accepted. | `cibilScore=null, monthlySalary=25001, totalSalary=25001, salarySource=ACCOUNT_AGGREGATOR` | `APPROVED` | `10,000` | Rule code: `NTC_10K` |
| No CIBIL and salary < 25K | No CIBIL score, but salary is below the required minimum. This should fail the salary rule. | `cibilScore=null, monthlySalary=24999, totalSalary=24999, salarySource=ACCOUNT_AGGREGATOR` | `DECLINED` | `0` | Fails `NTC_001` |
| No CIBIL Check & Non-Salaried Account | No score is available and the account is not verified as AA salary. This should fail the income-path requirement. | `cibilScore=null, monthlySalary=30000, totalSalary=30000, salarySource=null` | `DECLINED` | `0` | Fails `NTC_INCOME_PATH` |

## 2) CIBIL 510-599

| Scenario | Description | Sample test data | Expected backend result | Amount | Notes |
|---|---|---|---|---:|---|
| Valid eligibility | Score is inside the `510-599` band, salary is above `25,000`, and there is no settlement, no default, and overdue is within limit. | `cibilScore=560, monthlySalary=50000, totalSalary=50000, salarySource=ACCOUNT_AGGREGATOR, settlementLast3Months=0, defaultLast3Months=0, overdueAmountLast3Months=0` | `APPROVED` | `20,000` | 40% of salary, capped at `20,000` |
| Max loan cap check | Salary is high enough that 40% exceeds the product cap. This checks that the amount is capped at `20,000`. | `cibilScore=590, monthlySalary=100000, totalSalary=100000, salarySource=ACCOUNT_AGGREGATOR, settlementLast3Months=0, defaultLast3Months=0, overdueAmountLast3Months=0` | `APPROVED` | `20,000` | Cap applies |
| CIBIL less than lower boundary | Score is `509`, which is below the active engine's `510-599` band and does not qualify as New-to-Credit either. | `cibilScore=509, monthlySalary=30000, totalSalary=30000, salarySource=ACCOUNT_AGGREGATOR, settlementLast3Months=0, defaultLast3Months=0, overdueAmountLast3Months=0` | `DECLINED` | `0` | `NO_SEGMENT_MATCH` |
| CIBIL lower boundary | Score is exactly `510`, which should be accepted when the other rules are clean. | `cibilScore=510, monthlySalary=50000, totalSalary=50000, salarySource=ACCOUNT_AGGREGATOR, settlementLast3Months=0, defaultLast3Months=0, overdueAmountLast3Months=0` | `APPROVED` | `20,000` | Lower boundary passes |
| CIBIL upper boundary | Score is exactly `599`, the top edge of the band, and the rest of the rule set is clean. | `cibilScore=599, monthlySalary=50000, totalSalary=50000, salarySource=ACCOUNT_AGGREGATOR, settlementLast3Months=0, defaultLast3Months=0, overdueAmountLast3Months=0` | `APPROVED` | `20,000` | Upper boundary passes |
| Settlement=Yes, CIBIL=510-599, Salary >25K | Settlement is present in the last 3 months, which should block the band. | `cibilScore=550, monthlySalary=50000, totalSalary=50000, salarySource=ACCOUNT_AGGREGATOR, settlementLast3Months=1, defaultLast3Months=0, overdueAmountLast3Months=0` | `DECLINED` | `0` | Fails `SB_002` |
| Default=Yes | Default is present in the last 3 months, which should block the band. | `cibilScore=550, monthlySalary=50000, totalSalary=50000, salarySource=ACCOUNT_AGGREGATOR, settlementLast3Months=0, defaultLast3Months=1, overdueAmountLast3Months=0` | `DECLINED` | `0` | Fails `SB_003` |
| Overdue >25K, CIBIL=510-599, Salary >25K | Overdue in the last 3 months is above the allowed limit. | `cibilScore=550, monthlySalary=50000, totalSalary=50000, salarySource=ACCOUNT_AGGREGATOR, settlementLast3Months=0, defaultLast3Months=0, overdueAmountLast3Months=26000` | `DECLINED` | `0` | Fails `SB_004` |
| Overdue <=25K, CIBIL=510-599, Salary >25K | Overdue stays within the allowed limit, so the band remains eligible. | `cibilScore=550, monthlySalary=50000, totalSalary=50000, salarySource=ACCOUNT_AGGREGATOR, settlementLast3Months=0, defaultLast3Months=0, overdueAmountLast3Months=25000` | `APPROVED` | `20,000` | Within limit |

## 3) CIBIL 600-700

| Scenario | Description | Sample test data | Expected backend result | Amount | Notes |
|---|---|---|---|---:|---|
| Salary <25K | Salary is below the required minimum, so the band must reject the application. | `cibilScore=650, monthlySalary=24000, totalSalary=24000, salarySource=ACCOUNT_AGGREGATOR, recentPersonalLoanAmountLast3Months=30000, totalBorrowingLast24Months=120000, overdueAmountLast6Months=0, maxDpdLast3Months=0, writeOffLast3Months=0, defaultLast3Months=0, settlementLast3Months=0, aaBounceCountLast1Month=0, aaBounceCountLast3Months=1` | `DECLINED` | `0` | Fails `PR_001` |
| Min Loan cap check | Salary is present, but the AA salary amount falls below the minimum field threshold, so no amount method produces an eligible offer. | `cibilScore=650, monthlySalary=50000, totalSalary=19000, salarySource=ACCOUNT_AGGREGATOR, recentPersonalLoanAmountLast3Months=30000, totalBorrowingLast24Months=120000, overdueAmountLast6Months=0, maxDpdLast3Months=0, writeOffLast3Months=0, defaultLast3Months=0, settlementLast3Months=0, aaBounceCountLast1Month=0, aaBounceCountLast3Months=1` | `INSUFFICIENT_DATA` | `0` | No amount method eligible |
| Max loan cap check | Salary-linked amount is above the band cap, so the approved amount should be clipped to `50,000`. | `cibilScore=650, monthlySalary=200000, totalSalary=200000, salarySource=ACCOUNT_AGGREGATOR, recentPersonalLoanAmountLast3Months=30000, totalBorrowingLast24Months=120000, overdueAmountLast6Months=0, maxDpdLast3Months=0, writeOffLast3Months=0, defaultLast3Months=0, settlementLast3Months=0, aaBounceCountLast1Month=0, aaBounceCountLast3Months=1` | `APPROVED` | `50,000` | Cap applies |
| Overdue <=25K over 6 months, Settlement=No, Salary >25K | Clean bureau and AA checks pass, so the AA salary amount becomes eligible. | `cibilScore=650, monthlySalary=90000, totalSalary=90000, salarySource=ACCOUNT_AGGREGATOR, recentPersonalLoanAmountLast3Months=30000, totalBorrowingLast24Months=120000, overdueAmountLast6Months=0, maxDpdLast3Months=0, writeOffLast3Months=0, defaultLast3Months=0, settlementLast3Months=0, aaBounceCountLast1Month=0, aaBounceCountLast3Months=1` | `APPROVED` | `36,000` | 40% of salary |
| Settelment & Overdue= Yes, Salary >25K | Settlement is present, so the band should reject even if salary is strong. | `cibilScore=650, monthlySalary=90000, totalSalary=90000, salarySource=ACCOUNT_AGGREGATOR, recentPersonalLoanAmountLast3Months=30000, totalBorrowingLast24Months=120000, overdueAmountLast6Months=0, maxDpdLast3Months=0, writeOffLast3Months=0, defaultLast3Months=0, settlementLast3Months=1, aaBounceCountLast1Month=0, aaBounceCountLast3Months=1` | `DECLINED` | `0` | Fails `PR_006C` |
| Payday loan= yes (Tenure <= 45 day, amount <=1 lakh) | There is no explicit payday-loan rejection in the current schema; if the bureau amount method is available, the case can still pass and the band uses the average of eligible methods. | `cibilScore=650, monthlySalary=90000, totalSalary=90000, salarySource=ACCOUNT_AGGREGATOR, recentPersonalLoanAmountLast3Months=25000, totalBorrowingLast24Months=75000, overdueAmountLast6Months=0, maxDpdLast3Months=0, writeOffLast3Months=0, defaultLast3Months=0, settlementLast3Months=0, aaBounceCountLast1Month=0, aaBounceCountLast3Months=1, bureauEstimatedLoanAmount=16000` | `APPROVED` | `26,000` | Average eligible amount wins |
| Home Loan= Yes | Home loan is not a standalone rejection rule in the current schema, so this scenario can still be approved if the other checks pass. | `cibilScore=650, monthlySalary=90000, totalSalary=90000, salarySource=CRIF_REPORT, hasHomeLoan=true, recentPersonalLoanAmountLast3Months=30000, totalBorrowingLast24Months=120000, overdueAmountLast6Months=0, maxDpdLast3Months=0, writeOffLast3Months=0, defaultLast3Months=0, settlementLast3Months=0, aaBounceCountLast1Month=0, aaBounceCountLast3Months=1, bureauEstimatedLoanAmount=25000` | `APPROVED` | `25,000` | No home-loan exclusion in v2 schema |

## 4) CIBIL > 700

| Scenario | Description | Sample test data | Expected backend result | Amount | Notes |
|---|---|---|---|---:|---|
| Salary < 25000, Active loan= No, Settelement= No | Salary is below the required minimum, so the super-prime band must reject. | `cibilScore=751, monthlySalary=24000, totalSalary=24000, salarySource=ACCOUNT_AGGREGATOR, settlementLast3Years=0, activeLoansCount=0` | `DECLINED` | `0` | Fails `SP_001` |
| Salary > 25,000, Active loan=No, Settelement= No | Clean super-prime profile with salary above the minimum should be approved. | `cibilScore=751, monthlySalary=100000, totalSalary=100000, salarySource=ACCOUNT_AGGREGATOR, settlementLast3Years=0, activeLoansCount=0` | `APPROVED` | `40,000` | 40% of salary |
| Max loan cap check, Active loan=No, Settelement= No | Salary-linked amount exceeds the band cap, so the final amount should be limited to `80,000`. | `cibilScore=751, monthlySalary=300000, totalSalary=300000, salarySource=ACCOUNT_AGGREGATOR, settlementLast3Years=0, activeLoansCount=0` | `APPROVED` | `80,000` | Cap applies |
| Settelement= Yes, Active loan=No | Settlement in the last 3 years blocks the super-prime band. | `cibilScore=751, monthlySalary=100000, totalSalary=100000, salarySource=ACCOUNT_AGGREGATOR, settlementLast3Years=1, activeLoansCount=0` | `DECLINED` | `0` | Fails `SP_003` |
| Setelment= No, Active loan= Yes | The current v2 schema does not use active-loan count as a hard rejection for this band, so the case can still approve if the salary and settlement rules pass. | `cibilScore=751, monthlySalary=100000, totalSalary=100000, salarySource=ACCOUNT_AGGREGATOR, settlementLast3Years=0, activeLoansCount=1` | `APPROVED` | `40,000` | Active loan is not a blocking rule in v2 |

## Quick summary

- New-to-Credit: `10,000` fixed amount when AA salary is verified and salary is at least `25,000`.
- `510-599`: salary-linked amount at 40% of salary, capped at `20,000`.
- `600-700`: dynamic amount selection using the average of eligible methods, capped at `50,000`.
- `>700`: dynamic amount selection using the average of eligible methods, capped at `80,000`.

If you want, I can also turn this into a formal `.docx` or add an automated test script that reads the same scenario sheet and runs the backend evaluator.

# Finncube BRE v3 (active since 16 Oct 2026)

v3 keeps the four score bands of v2 and changes what happens around them: no input gap is a dead
end any more, ticket size follows repayment history, and the two cases admins overrode most
(salary slips in the >700 band, short AA history) are handled by rules. v2 decisions are unchanged
and still computed as the shadow engine.

## Engine selection

| Variable | Default | Meaning |
|---|---|---|
| `BRE_ENGINE_VERSION` | `finncube_v3` | Active engine: `finncube_v3`, `finncube_v2` or `legacy_v1` |
| `BRE_SHADOW_ENGINE_VERSION` | `finncube_v2` | Evaluated alongside; stored in `offer_decision_audit_logs.shadow_decision_payload` |
| `BRE_V2_FALLBACK_TO_LEGACY` | `true` | INSUFFICIENT_DATA from the active Finncube engine falls back to legacy (the live call sites pass `false`) |

Switching back is an env change plus restart; no deploy.

## Files

- `backend/businessRules/finncubeRuleEngine.v3.json`: the schema.
- `backend/businessRules/eligibilityRuleEngine.js`: `evaluateFinncubeSchema(snapshot, schema)`
  behind `evaluateFinncubeV2` / `evaluateFinncubeV3`; `evaluateEligibilityDecision` picks the
  schema from the engine version.
- `backend/services/loanHistorySignals.js`: repayment history of the customer's earlier loans.
- `backend/scripts/test-finncube-v3.js`: behaviour checks, `node scripts/test-finncube-v3.js`.

## What v3 does differently

| Area | v2 | v3 |
|---|---|---|
| Salary slip verified by admin | Declined in the >700 band (`SP_004`) | Valid source in every band and amount method |
| No salary found | Declined (`SP_004` / `SALARY_NOT_FOUND`) | `HOLD_INCOME_PROOF` / `INCOME_PROOF_REQUIRED` with upload / relink guidance; no loan without a verified salary. (The schema keeps a switched-off `bureauIncomeFallback` that would lend a ₹15k-capped ticket from the bureau salary estimate.) |
| One salary credit in 3 months | Declined (`SP_005`) | 2+ monthly credits in the salary window count as verified; a true single credit gets a ₹15k-capped ticket when CIBIL ≥ 600, max DPD ≤ 20 and overdue ≤ ₹50k, else `THIN_SALARY_REVIEW` |
| 6-month EMI bounce count missing (AA history < 6 months) | INSUFFICIENT_DATA | Rule skipped; new 3-month rule: > 1 returned transaction → manual review (`NTC_003`, `SB_006`, `PR_007C`, `SP_006`) |
| Overdue in last 3 months | > ₹2.5 L declined | ₹2.5-5 L manual review (`SB_004B`, `PR_004B`); > ₹5 L declined |
| Max DPD in last 3 months | > 20 declined, 600-700 band only | Every band: 21-60 manual review (`DPD_3M_21_60`); > 60 declined (`DPD_3M_OVER_60`) |
| Bureau file hygiene (write-offs, loss bucket, overdue accounts, delinquencies, enquiries, new accounts) | not checked (the 510-599, NTC and >700 bands had no delinquency rules at all) | Global rules below, every band |
| Borrowing < ₹50k in 24 months (600-700) | Declined (`PR_002`) | Ticket capped at ₹15k (`capRules`) |
| Age | not checked | 21-58 inclusive (`AGE_OUT_OF_RANGE`), skipped when DOB unknown |
| Own loan 30+ DPD in last 6 months | not checked | Declined (`PRIOR_LOAN_DPD_30`) |
| Ticket size | 0.4× salary up to band max | Exposure ladder (below) |

### Bureau-file hygiene (global rules, 17 Oct 2026)

Added after a CIBIL 510 customer with DPD 900, 9 written-off accounts and 10 overdue accounts
was auto-approved for ₹20,000: the 510-599 band (and NTC, >700) had no delinquency rule. The
counters come from CRIF's `PERFORM-ATTRIBUTES` / `PRIMARY-ACCOUNTS-SUMMARY` (present on 397 of
400 recent reports), the same numbers the admin CRIF Analysis tab shows. A missing counter skips
the rule; it is never read as zero.

| Rule | Field | Decline | Manual review |
|---|---|---|---|
| `DPD_3M_OVER_60` / `DPD_3M_21_60` | `maxDpdLast3Months` (live accounts) | > 60 | 21-60 |
| `WRITE_OFF_2_PLUS` / `WRITE_OFF_ANY` | `writtenOffAccountsCount` (ALL-TYPES-TRADES-WRITTEN-OFF) | ≥ 2 | 1 |
| `LOSS_BUCKET_24M` / `WORST_DPD_24M_OVER_90` | `worstDpdLast24Months` (worst DPD bucket, 2 years; 900/999 = loss) | ≥ 900 | > 90 |
| `OVERDUE_ACCOUNTS_OVER_5` / `OVERDUE_ACCOUNTS_OVER_2` | `overdueAccountsCount` (OVERDUE-ACCOUNTS) | > 5 | > 2 |
| `DELINQUENT_12M_OVER_5` | `delinquentLoansLast12Months` | | > 5 |
| `ENQUIRIES_6M_10_PLUS` | `enquiriesLast6Months` | | ≥ 10 |
| `NEW_ACCOUNTS_6M_10_PLUS` | `newAccountsLast6Months` | | ≥ 10 |

Expected volume on recent applicants (400 reports, 45 days): write-offs ≥ 2 on 19%, loss bucket
in 2 years on 25%, > 5 overdue accounts on 22%; 1 write-off on 15%, ≥ 10 enquiries on 30%,
≥ 10 new accounts on 39%. Many overlap. Thresholds live in the schema's `globalRules`.

### Exposure ladder

| Band | First loan cap | Band max |
|---|---|---|
| NTC / no score | ₹10k | ₹15k |
| 510-599 | ₹15k | ₹20k |
| 600-700 | ₹25k | ₹50k |
| >700 | ₹40k | ₹80k |

Amount = min(band amount, ladder cap, 30% of verified monthly salary), rounded down to ₹1k,
minimum ₹10k. Each earlier loan closed within 3 days of its due date raises the ladder cap ×1.5
(rounded down to ₹1k) up to the band max; late closures do not. Thin-salary and bureau-income
tickets are additionally capped at ₹15k. The applied caps are listed in `checks.appliedCaps` and
`reasons` (category `CAP`) of every approved decision.

## Schema constructs added in v3

- `globalRules[]`: same shape as a mandatory rule, evaluated before band matching.
- `globalPolicies.incomePolicy`: `minVerifiedSalary`, `missingSalaryBehavior`
  (`DECLINE` | `HOLD_INCOME_PROOF`), `bureauIncomeFallback` (off), `thinSalary`. Absent → v2 behaviour.
- `globalPolicies.exposureLadder`: `enabled`, `salaryRatio`, `stepMultiplier`.
- `approvalPolicy.firstLoanCap` and `approvalPolicy.capRules[]` (a cap applies when its
  condition holds; `missingDataBehavior: SKIP_RULE` ignores it when the field is missing).
- Operator `BETWEEN` with `value: [min, max]`.
- Decision fields `flags[]` and `checks.exposure`; status `HOLD_INCOME_PROOF`.

## Snapshot inputs added

`applicantAge` (from the PAN / KYC date of birth), `priorLoansDisbursed`, `priorLoansClosedOnTime`,
`priorLoansClosedLate`, `priorLoanDpd30PlusLast6Months`, `hasOpenLoan` (from `loan_journeys`;
`repayment_date` is DD-MM-YYYY text, so the service parses it and falls back to
`disbursed_at + tenure`); `writtenOffAccountsCount`, `worstDpdLast24Months`, `overdueAccountsCount`,
`delinquentLoansLast12Months`, `enquiriesLast6Months`, `newAccountsLast6Months` (from the CRIF
summary via `deriveBureauHygieneSignals` in `services/underwritingSignals.js`).

## Kiosk

`HOLD_INCOME_PROOF` is shown like a decline with the salary-slip upload and "link another
account" actions (`src/salaryGuidance.js`). Review codes carry the same actions so the customer
can shorten the review.

## Guard rails

- `backend/scripts/bre-preflight.js` (`npm test` in `backend/`): validates both schemas (known
  fields, operators, behaviours, duplicate codes, income path per band), asserts the v3 policy
  that must never be dropped (the six hard global rules, hold on missing salary, bureau income
  fallback off, exposure ladder on, a 3-month AA return rule per band), checks the engine
  defaults the server boots with, and runs every BRE test script. Run it before each deploy.
- `scripts/test-finncube-v3.js` carries an invariant matrix: every band × every hard rule must
  decline at the first bad value and still pass at the threshold, review tiers never approve,
  and the ladder / salary ratio hold in every band.
- The pre-commit hook stages modified tracked files only (never untracked files) and runs the
  quick preflight whenever rule-engine files are staged.
- The server logs `[BRE] active engine ..., shadow ...` at boot; check it in the pm2 log after
  a deploy.

## Still open (admin panel, kiosk-backend)

BRE_PASS reason code and ladder cap with a second approver above it; manual-review queue showing
the suggested cap; weekly cohort report; retiring the legacy "BRE Rules" page, which edits the
legacy engine only.

# Finncube BRE v3 — proposal (16 Oct 2026)

Status: implemented on 16 Oct 2026 (see section 7). Numbers come from read-only queries on the
livekiosk DB (offer_decision_audit_logs, loan_journeys) and from replaying candidate rules over the
stored underwriting snapshots.

## 1. Where we stand

Window: last 45 days, latest automatic decision per customer (admin BRE_PASS rows excluded).

| | Customers | Share |
|---|---|---|
| Declined (incl. salary not found) | 129 | 58% |
| Approved | 67 | 30% |
| Insufficient data | 17 | 8% |
| Manual review | 11 | 5% |
| **Total** | **224** | |

Disbursed book: 109 loans, ₹40.2 L.

| Source of approval | Loans | Amount | Avg ticket |
|---|---|---|---|
| Admin BRE_PASS | 69 (63%) | ₹29.0 L (72%) | ₹42k |
| Engine | 40 (37%) | ₹11.1 L (28%) | ₹28k |

Repayment (due date computed from `repayment_date`, which is stored as DD-MM-YYYY text):

| Matured loans | On time | Closed late | Open, 1-30 DPD | Open, 30+ DPD |
|---|---|---|---|---|
| 26 of 109 | 16 (62%) | 2 | 6 | 2 |

83 loans are not due yet (31-45 day tenures disbursed in weeks 38-41). The sample is too small to
tune risk thresholds from outcomes. It is large enough to show structural problems and to fix
exposure. Early signals, all on tiny n:

- Ticket ≤ 0.3× verified salary: 10 of 12 matured on time. 0.3-0.5×: 5 of 11.
- Tickets above ₹40k: 1 of 3 matured on time. ≤ ₹20k: 14 of 20.
- Second loans to repeat customers: 4 of 4 on time.
- >700 band: 0 of 4 matured on time (all ₹47k-80k tickets). 510-599: 7 of 11.

## 2. What is wrong with v2 today

| # | Problem | Evidence (45 days) |
|---|---|---|
| P1 | Admin-verified salary slips are rejected in the >700 band: rule `SP_004` and the amount method only accept `ACCOUNT_AGGREGATOR` / `CRIF_REPORT`, not `MANUAL_SALARY_SLIP`. Other bands accept slips via the income-path rule. | 11 customers, CIBIL 721-787, salary ₹1-2.3 L, all declined; admins overrode all 11; ₹6.6 L disbursed. |
| P2 | "Salary not found" is a dead end. The engine's first check declines when `monthlySalary` is null, so the `CRIF_LOAN_FALLBACK` income path and `AM_BUREAU_PAYDAY_AVG` amount method in the schema never run. | 58 customers (26% of all decisions, largest bucket). 57 have bureau loan history; 35 have a bureau salary estimate. |
| P3 | The 6-month EMI-bounce rule needs 6 months of AA history; AA statements usually reach 3-5 months, so `aaEmiBounceCountLast6Months` is null and the rule returns INSUFFICIENT_DATA. | `PR_007B`: 16 customers stuck; admins overrode 12. Commit d2af32b (7 Oct) applied the same setting to the other three bands; replaying today's schema over 48 previously approved customers now returns INSUFFICIENT_DATA. |
| P4 | Single salary credit (`SP_005`) is a hard decline, and it counts 3 months while the salary engine looks back 6 months, so 4-month salary histories get declined. | 24 declines; admins overrode 8; 12 loans to these customers, 5 of 6 matured on time (best bucket). |
| P5 | No age rule in v2 (the legacy engine had one; the v2 snapshot carries no DOB). | — |
| P6 | No exposure control: amount is 0.4× salary up to the band cap for a first loan, with no link to repayment history. | Admin tickets avg ₹42k; 45 loans above ₹40k = ₹28 L of the ₹40 L book. |
| P7 | Overdue-3-months rule sums every tradeline, including home and car loans. | 18 `SB_004` declines with overdue ₹2.75 L-₹28 L; 6 overridden by admins. |
| P8 | Declines are terminal. The salary-slip upload and "link another bank" flows exist on the kiosk, but the engine has no HOLD state to drive them, so admin override is the only recovery path. | 72% of disbursed money bypasses the engine. |
| P9 | The admin "BRE Rules" settings page edits the legacy engine only. | Operators change thresholds that v2 never reads. |

## 3. v3 rules

### Global

- **G1 Age** 21-58 inclusive, hard decline (`AGE_OUT_OF_RANGE`). Needs `dateOfBirth` in the snapshot (from the KYC record).
- **G2 Decision states** APPROVED, DECLINED, MANUAL_REVIEW, HOLD_INCOME_PROOF (new), INSUFFICIENT_DATA. The last should be near zero: every missing-data case must map to SKIP, HOLD or REVIEW explicitly.
- **G3 Exposure ladder** (replaces flat 0.4× salary):

  | Band | First loan cap | Band max | Salary ratio |
  |---|---|---|---|
  | NTC / no score | ₹10k | ₹15k | 0.30× |
  | 510-599 | ₹15k | ₹20k | 0.30× |
  | 600-700 | ₹25k | ₹50k | 0.30× |
  | >700 | ₹40k | ₹80k | 0.30× |

  Amount = min(band rule amount, first-loan cap, 0.30 × verified monthly salary), rounded down to ₹1k, minimum ₹10k.
  Each loan closed on time: cap × 1.5, up to band max. Closed late: cap unchanged. 30+ DPD on any loan: decline for 6 months.
- **G4 Repeat fast lane** Last loan closed on time within 90 days and AA data or statement within 30 days: skip re-underwriting, apply the ladder.

### Income

- **I1** `ACCOUNT_AGGREGATOR`, `CRIF_REPORT` and `MANUAL_SALARY_SLIP` are valid salary sources in every band and every amount method (fixes P1).
- **I2 Thin salary** (one credit in the window): no longer a decline. CIBIL ≥ 600 and clean bureau (max DPD ≤ 20, overdue ≤ ₹50k in 3 months) → approve, capped at ₹15k. Otherwise MANUAL_REVIEW with the slip-upload prompt. Two or more monthly credits inside the salary engine's window count as verified (fixes the 3-vs-6-month mismatch in P4).
- **I3 No salary found** Bureau salary estimate ≥ ₹20k and CIBIL ≥ 600 → CRIF income path, capped at ₹15k. Everyone else → HOLD_INCOME_PROOF (customer sees upload / relink options; the kiosk card already exists). Never a bare decline (fixes P2, P8).
- **I4** Salary floor ₹20k unchanged (`SP_001`).

### Bureau

- **B1 Overdue, last 3 months** ≤ ₹2.5 L pass; ₹2.5-5 L MANUAL_REVIEW; > ₹5 L decline. Follow-up: exclude secured tradelines (home, auto, LAP) from the sum in `underwritingSignals` so the rule measures unsecured stress (P7).
- **B2 Max DPD, last 3 months** ≤ 20 pass; 21-60 MANUAL_REVIEW; > 60 decline.
- **B3 Thin file** (borrowing < ₹50k in 24 months, 600-700 band): cap ₹15k instead of decline; `PR_002` removed as a gate.
- **B4** Settlement, write-off and default rules unchanged.

### AA behaviour

- **A1 6-month EMI bounces** SKIP when AA history is shorter than 6 months; > 2 → MANUAL_REVIEW when data exists (fixes P3).
- **A2 3-month returns (new)** > 1 returned transaction in 3 months → MANUAL_REVIEW; SKIP when no AA data. Works with the short histories AA actually delivers.
- **A3 1-month returns** unchanged (`PR_007A`: skip if missing, review on fail).

### Governance

- **O1 BRE_PASS** must carry a reason code and is capped by the ladder. Above the cap requires a second approver. Today a pass without an amount replaces the previous one and can leave the customer "approved" at ₹0.
- **O2 Shadow first** Run v3 as `BRE_SHADOW_ENGINE_VERSION` for two weeks, log both decisions in `offer_decision_audit_logs`, then switch `BRE_ENGINE_VERSION`.
- **O3 Cohort report** Weekly: on-time % at due + 30 days by band × ticket bucket × source (engine / admin). The analysis scripts from this proposal become `backend/scripts/bre-cohort-report.js`.
- **O4 Admin rules page** Either retire it or point it at v3 parameters (caps, ratios, thresholds) stored in DB with an audit trail (P9).

## 4. Replay over stored snapshots

224 latest decisions re-run through the candidate (engine code unchanged; schema edits plus the
JS-side behaviours emulated in the harness; everyone treated as a first-time borrower).

| | Approved | Manual review | Hold (income proof) | Declined | Insufficient data |
|---|---|---|---|---|---|
| Today (stored) | 67 | 11 | — | 129 | 17 |
| v3 replay | 99 | 48 | 55 | 21 | 1 |

Where each current bucket goes:

| Current outcome | n | v3 result |
|---|---|---|
| SALARY_NOT_FOUND | 58 | 54 hold (upload/relink), 3 approved via bureau income, 1 review |
| SP_005 single credit | 24 | 5 approved (capped), 18 review, 1 declined (overdue > ₹5 L) |
| SB_004 overdue > ₹2.5 L | 18 | 8 review (₹2.5-5 L), 10 declined (> ₹5 L) |
| PR_007B bounce data missing | 16 | 16 approved |
| SP_004 slip rejected in >700 | 11 | 11 approved |
| SP_001 salary < ₹20k | 10 | 10 declined (unchanged) |
| PR_005 DPD > 20 | 4 | 4 review |
| PR_007A 1-month return | 3 | 3 review (already changed in schema) |
| Approved today | 67 | 64 approved, 3 review (new 3-month return rule) |

v3 first-loan tickets: NTC ₹10k; 510-599 median ₹15k; 600-700 median ₹25k; >700 median ₹40k.

The 108 disbursed loans with a stored snapshot, re-decided as first loans:

| Outcome today | Loans | Sanctioned | v3 auto-approved | v3 amount | v3 review / hold / decline |
|---|---|---|---|---|---|
| On time | 16 | ₹2.65 L | 9 | ₹1.02 L | 6 / 1 / 0 |
| Late or past due | 10 | ₹2.36 L | 9 | ₹1.56 L | 1 / 0 / 0 |
| Not due yet | 82 | ₹34.4 L | 64 | ₹15.5 L | 14 / 2 / 2 |
| **All** | **108** | **₹39.4 L** | **82** | **₹18.1 L (46%)** | 21 / 3 / 2 |

Reading: v3 would have approved roughly the same customers automatically (82 of 108, versus 40
engine approvals plus 69 admin passes today) but at under half the exposure, and it would have
routed 24 of the admin-pass cases into a review queue with a stated reason and a suggested cap.
It would not have caught the 8 late / past-due loans; it would have lent them ₹1.56 L instead of ₹2.36 L.

Caveats: 26 matured loans is not enough to validate any threshold; the ladder's ×1.5 step was not
applied (no repeat history in the snapshot); most salary-not-found snapshots lack a bureau salary
estimate, so they land in HOLD rather than the CRIF path; the harness emulates the pre-segment
gates and ladder in JS, so the real implementation must be re-tested with the scenario suite.

## 5. Rollout

1. Week 1, backend: `finncubeRuleEngine.v3.json` (schema edits above); engine changes for G1 age,
   G2 HOLD state, G3 ladder (needs loan history lookup), I2/I3 pre-gates as flags instead of
   declines, A2 rule; extend `scripts/test-finncube-bre-scenarios.js`; enable as shadow engine.
2. Week 2, product: HOLD_INCOME_PROOF drives the existing salary-guidance card; admin manual-review
   queue shows reason code and suggested cap; BRE_PASS reason code and cap; cohort report script.
3. Week 3: compare shadow vs active in the audit log, agree thresholds, switch `BRE_ENGINE_VERSION`.

## 6. Decisions needed from business

- First-loan caps and the 0.30× salary ratio (G3), and the ×1.5 step.
- Age range 21-58.
- Overdue review band ₹2.5-5 L and DPD review band 21-60.
- Whether an admin-verified salary slip is fully equal to AA salary (I1) or should carry a lower cap.
- Second-approver threshold for BRE_PASS above the ladder cap.

## 7. Implementation (16 Oct 2026)

Files:

- `backend/businessRules/finncubeRuleEngine.v3.json`: the v3 schema. New constructs:
  `globalRules` (evaluated before band matching), `globalPolicies.incomePolicy` (missing-salary
  behaviour, bureau income fallback, thin-salary policy), `globalPolicies.exposureLadder`,
  `approvalPolicy.firstLoanCap` / `capRules`.
- `backend/businessRules/eligibilityRuleEngine.js`: one schema-driven evaluator
  (`evaluateFinncubeSchema`) behind `evaluateFinncubeV2` and `evaluateFinncubeV3`. The v2 schema
  carries none of the new policies, so v2 decisions are unchanged (verified by diffing the
  scenario scripts' output before and after). New decision status `HOLD_INCOME_PROOF`, new rule
  codes `INCOME_PROOF_REQUIRED`, `THIN_SALARY_REVIEW`, `BUREAU_INCOME_REVIEW`,
  `AGE_OUT_OF_RANGE`, `PRIOR_LOAN_DPD_30`, `SB_004B`/`PR_004B`, `PR_005B`, `NTC_003`/`SB_006`/
  `PR_007C`/`SP_006`. Decisions now carry `flags` (`THIN_SALARY`, `BUREAU_INCOME`,
  `SALARY_WINDOW_VERIFIED`) and `checks.appliedCaps` / `checks.exposure` for the audit log.
- `backend/services/loanHistorySignals.js`: `priorLoansClosedOnTime`, `priorLoansClosedLate`,
  `priorLoanDpd30PlusLast6Months`, `hasOpenLoan` from `loan_journeys` (parses the DD-MM-YYYY
  `repayment_date`, falls back to disbursal + tenure).
- `backend/server.js`, `backend/routes/supportRoutes.js`: loan history and date of birth go into
  the snapshot; the "salary not found" path runs the engine under v3 (bureau ticket or
  HOLD_INCOME_PROOF, with the salary engine's reason attached); the shadow decision is written to
  `offer_decision_audit_logs.shadow_decision_payload` on the `/api/user-data` path too.
- `src/salaryGuidance.js`, `src/LoanApplication.js`: bilingual copy for the new status and codes;
  HOLD_INCOME_PROOF is handled like a decline with the upload / relink actions.
- `backend/scripts/test-finncube-v3.js`: behaviour checks (run with `node`).

Engine selection (env on the backend, no deploy needed to switch):

| Variable | Default | Meaning |
|---|---|---|
| `BRE_ENGINE_VERSION` | `finncube_v3` | Active engine: `finncube_v3`, `finncube_v2` or `legacy_v1` |
| `BRE_SHADOW_ENGINE_VERSION` | `finncube_v2` | Engine evaluated alongside and stored in `shadow_decision_payload` |
| `BRE_V2_FALLBACK_TO_LEGACY` | `true` | INSUFFICIENT_DATA from the active Finncube engine falls back to legacy (both call sites pass `false`) |

Not implemented here (admin panel work in kiosk-backend): BRE_PASS reason code and ladder cap
(O1), manual-review queue showing suggested cap, the cohort report (O3), retiring the legacy
"BRE Rules" page (O4), and the repeat fast lane's AA skip (G4; the 30-day AA validity already
covers most of it).

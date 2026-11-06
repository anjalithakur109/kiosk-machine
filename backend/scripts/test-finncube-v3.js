// BRE v3 behaviour checks. Run: node scripts/test-finncube-v3.js
const assert = require('node:assert/strict')
const {
  ENGINE_VERSIONS,
  buildFinncubeUnderwritingSnapshot,
  evaluateEligibilityDecision,
  evaluateFinncubeV2,
  evaluateFinncubeV3,
  normalizeEngineVersion
} = require('../businessRules/eligibilityRuleEngine')
const { buildLoanHistorySignals, resolveDueDate } = require('../services/loanHistorySignals')
const { deriveBureauHygieneSignals, deriveCrifUnderwritingSignals } = require('../services/underwritingSignals')

const clean = {
  settlementLast3Months: 0,
  defaultLast3Months: 0,
  writeOffLast3Months: 0,
  overdueAmountLast3Months: 0,
  maxDpdLast3Months: 0,
  settlementLast3Years: 0,
  totalBorrowingLast24Months: 250000,
  hasBureauLoanSignal: true,
  aaBounceCountLast1Month: 0,
  aaBounceCountLast3Months: 0,
  aaEmiBounceCountLast6Months: null // AA statement shorter than 6 months
}
const aaSalary = (monthlySalary, extra = {}) => ({
  monthlySalary,
  totalSalary: monthlySalary,
  salarySource: 'ACCOUNT_AGGREGATOR',
  salaryDetectionMode: 'AA_EMPLOYER_MATCH',
  salaryCreditCountLast3Months: 3,
  salaryMonthsWithCredit: 3,
  ...extra
})
const snap = (input) => buildFinncubeUnderwritingSnapshot({ reqBody: input, extra: input })
const v3 = (input) => evaluateFinncubeV3(snap(input))
// The live v3 schema auto-approves review cases at a small cap (reviewHandling AUTO_CAP). The same
// schema without that policy is kept here to prove which rules still *would* ask for a review.
const { FINNCUBE_RULE_SCHEMA_V3: SCHEMA_V3, evaluateFinncubeSchema: evalSchema } = require('../businessRules/eligibilityRuleEngine')
const schemaManualReview = JSON.parse(JSON.stringify(SCHEMA_V3))
delete schemaManualReview.globalPolicies.reviewHandling
const v3Review = (input) => evalSchema(snap(input), schemaManualReview)
const results = {}
const check = (name, decision, { status, ruleCode, amount, flags }) => {
  results[name] = `${decision.decisionStatus} ${decision.ruleCode} ₹${decision.amount}${decision.flags?.length ? ' [' + decision.flags.join(',') + ']' : ''}`
  if (status) assert.equal(decision.decisionStatus, status, `${name}: status`)
  if (ruleCode) assert.equal(decision.ruleCode, ruleCode, `${name}: ruleCode`)
  if (typeof amount === 'number') assert.equal(decision.amount, amount, `${name}: amount`)
  if (flags) assert.deepEqual(decision.flags, flags, `${name}: flags`)
}

// P1: admin-verified salary slip is a valid source in the >700 band
check('slip in >700 band', v3({ ...clean, cibilScore: 760, monthlySalary: 150000, totalSalary: 150000, salarySource: 'MANUAL_SALARY_SLIP', salaryDetectionMode: 'MANUAL_UPLOAD_VERIFIED' }),
  { status: 'APPROVED', ruleCode: 'CIBIL_GT_700', amount: 10000 })
assert.equal(evaluateFinncubeV2(snap({ ...clean, cibilScore: 760, monthlySalary: 150000, totalSalary: 150000, salarySource: 'MANUAL_SALARY_SLIP' })).ruleCode, 'SP_004', 'v2 still declines the slip (unchanged behaviour)')

// P3: short AA history no longer blocks (6-month bounce rule skipped)
check('600-700 short AA history', v3({ ...clean, cibilScore: 650, ...aaSalary(60000) }), { status: 'APPROVED', ruleCode: 'CIBIL_600_700', amount: 10000 })
assert.equal(evaluateFinncubeV2(snap({ ...clean, cibilScore: 650, ...aaSalary(60000) })).decisionStatus, 'INSUFFICIENT_DATA', 'v2 still returns INSUFFICIENT_DATA on short history')
check('6-month bounces present and > 2', v3Review({ ...clean, cibilScore: 650, ...aaSalary(60000), aaEmiBounceCountLast6Months: 3 }), { status: 'MANUAL_REVIEW', ruleCode: 'PR_007B' })
check('3-month returns > 1', v3Review({ ...clean, cibilScore: 650, ...aaSalary(60000), aaBounceCountLast3Months: 2 }), { status: 'MANUAL_REVIEW', ruleCode: 'PR_007C' })

// G3: exposure ladder (first loan cap, salary ratio, step-up, band max)
check('>700 first loan cap', v3({ ...clean, cibilScore: 780, ...aaSalary(200000) }), { status: 'APPROVED', amount: 10000 })
check('>700 after 1 on-time loan', v3({ ...clean, cibilScore: 780, ...aaSalary(200000), priorLoansClosedOnTime: 1 }), { status: 'APPROVED', amount: 15000 })
check('>700 after 6 on-time loans hits band max', v3({ ...clean, cibilScore: 780, ...aaSalary(400000), priorLoansClosedOnTime: 6 }), { status: 'APPROVED', amount: 80000 })
check('late closures do not step up', v3({ ...clean, cibilScore: 780, ...aaSalary(200000), priorLoansClosedLate: 2 }), { status: 'APPROVED', amount: 10000 })
check('salary ratio 30%', v3({ ...clean, cibilScore: 780, ...aaSalary(50000), priorLoansClosedOnTime: 2 }), { status: 'APPROVED', amount: 15000 })
check('minimum ticket 10k', v3({ ...clean, cibilScore: 780, ...aaSalary(22000) }), { status: 'APPROVED', amount: 10000 })
check('score 540 → declined (below 610)', v3({ ...clean, cibilScore: 540, ...aaSalary(80000) }), { status: 'DECLINED', ruleCode: 'CIBIL_BELOW_610' })
check('score 609 → declined (below 610)', v3({ ...clean, cibilScore: 609, ...aaSalary(80000), priorLoansClosedOnTime: 1 }), { status: 'DECLINED', ruleCode: 'CIBIL_BELOW_610' })
check('51 active loans → declined', v3({ ...clean, cibilScore: 720, activeLoansCount: 51, ...aaSalary(80000) }), { status: 'DECLINED', ruleCode: 'ACTIVE_LOANS_OVER_50' })
check('51 active loans, no score (NTC) → still allowed', v3({ ...clean, cibilScore: 0, activeLoansCount: 51, ...aaSalary(70000) }), { status: 'APPROVED', ruleCode: 'NTC_10K', amount: 10000 })
check('200 active loans, score null (NTC) → still allowed', v3({ ...clean, cibilScore: null, activeLoansCount: 200, ...aaSalary(70000) }), { status: 'APPROVED', ruleCode: 'NTC_10K' })
check('50 active loans → allowed', v3({ ...clean, cibilScore: 720, activeLoansCount: 50, ...aaSalary(80000) }), { status: 'APPROVED' })
check('active loans unknown → skipped', v3({ ...clean, cibilScore: 720, activeLoansCount: null, ...aaSalary(80000) }), { status: 'APPROVED' })
check('score 610 → allowed', v3({ ...clean, cibilScore: 610, ...aaSalary(80000) }), { status: 'APPROVED', ruleCode: 'CIBIL_600_700', amount: 10000 })
check('no score (null) → NTC still allowed', v3({ ...clean, cibilScore: null, ...aaSalary(70000) }), { status: 'APPROVED', ruleCode: 'NTC_10K', amount: 10000 })
check('NTC first loan', v3({ ...clean, cibilScore: 0, ...aaSalary(70000) }), { status: 'APPROVED', ruleCode: 'NTC_10K', amount: 10000 })
check('NTC repeat', v3({ ...clean, cibilScore: 0, ...aaSalary(70000), priorLoansClosedOnTime: 1 }), { status: 'APPROVED', amount: 15000 })

// G1 / PRIOR_LOAN_DPD_30 global rules
check('age 60 declined', v3({ ...clean, cibilScore: 780, ...aaSalary(200000), applicantAge: 60 }), { status: 'DECLINED', ruleCode: 'AGE_OUT_OF_RANGE' })
check('age 20 declined', v3({ ...clean, cibilScore: 780, ...aaSalary(200000), dateOfBirth: `${new Date().getUTCFullYear() - 20}-01-01` }), { status: 'DECLINED', ruleCode: 'AGE_OUT_OF_RANGE' })
check('age missing skipped', v3({ ...clean, cibilScore: 780, ...aaSalary(200000), applicantAge: null }), { status: 'APPROVED' })
check('prior loan 30+ DPD declined', v3({ ...clean, cibilScore: 780, ...aaSalary(200000), priorLoanDpd30PlusLast6Months: 1 }), { status: 'DECLINED', ruleCode: 'PRIOR_LOAN_DPD_30' })

// I2: thin salary
check('single credit, clean 650 → capped', v3({ ...clean, cibilScore: 650, ...aaSalary(90000, { salaryCreditCountLast3Months: 1, salaryMonthsWithCredit: 1 }) }), { status: 'APPROVED', amount: 10000, flags: ['THIN_SALARY'] })
check('single credit, score 540 → declined', v3Review({ ...clean, cibilScore: 540, ...aaSalary(90000, { salaryCreditCountLast3Months: 1, salaryMonthsWithCredit: 1 }) }), { status: 'DECLINED', ruleCode: 'CIBIL_BELOW_610' })
check('single credit, DPD 40 → review', v3Review({ ...clean, cibilScore: 650, maxDpdLast3Months: 40, ...aaSalary(90000, { salaryCreditCountLast3Months: 1, salaryMonthsWithCredit: 1 }) }), { status: 'MANUAL_REVIEW', ruleCode: 'DPD_3M_21_60' })
check('1 credit in 3m but 4 months in window → verified', v3({ ...clean, cibilScore: 650, ...aaSalary(60000, { salaryCreditCountLast3Months: 1, salaryMonthsWithCredit: 4 }) }), { status: 'APPROVED', amount: 10000, flags: ['SALARY_WINDOW_VERIFIED'] })
assert.equal(evaluateFinncubeV2(snap({ ...clean, cibilScore: 650, ...aaSalary(90000, { salaryCreditCountLast3Months: 1 }) })).ruleCode, 'SP_005', 'v2 still declines a single credit')

// I3: no salary found → always hold for proof (bureau income fallback is switched off in the schema)
check('no salary, bureau estimate, 680 → hold', v3({ ...clean, cibilScore: 680, estimatedSalaryFromBureau: 60000, bureauEstimatedLoanAmount: 30000 }), { status: 'HOLD_INCOME_PROOF', ruleCode: 'INCOME_PROOF_REQUIRED', amount: 0 })
check('no salary, bureau estimate, 540 → declined', v3({ ...clean, cibilScore: 540, estimatedSalaryFromBureau: 60000 }), { status: 'DECLINED', ruleCode: 'CIBIL_BELOW_610' })
{
  // The fallback stays available behind the schema flag; prove it still works when switched on.
  const { FINNCUBE_RULE_SCHEMA_V3, evaluateFinncubeSchema } = require('../businessRules/eligibilityRuleEngine')
  const withFallback = JSON.parse(JSON.stringify(FINNCUBE_RULE_SCHEMA_V3))
  withFallback.globalPolicies.incomePolicy.bureauIncomeFallback.enabled = true
  check('bureau fallback when enabled in schema', evaluateFinncubeSchema(snap({ ...clean, cibilScore: 680, estimatedSalaryFromBureau: 60000, bureauEstimatedLoanAmount: 30000 }), withFallback), { status: 'APPROVED', amount: 10000, flags: ['BUREAU_INCOME'] })
}
check('no salary, no estimate → hold', v3({ ...clean, cibilScore: 720 }), { status: 'HOLD_INCOME_PROOF', ruleCode: 'INCOME_PROOF_REQUIRED' })
assert.equal(evaluateFinncubeV2(snap({ ...clean, cibilScore: 720 })).ruleCode, 'SP_004', 'v2 still declines missing salary')
check('salary below 20k still declined', v3({ ...clean, cibilScore: 720, ...aaSalary(15000) }), { status: 'DECLINED', ruleCode: 'SP_001' })

// B1 / B2 / B3: bureau tiers and thin file
check('overdue 1.2L at score 540 → declined (below 610)', v3({ ...clean, cibilScore: 540, overdueAmountLast3Months: 120000, ...aaSalary(80000) }), { status: 'DECLINED', ruleCode: 'CIBIL_BELOW_610' })
check('overdue 1.2L → auto-approved at 10k (>700)', v3({ ...clean, cibilScore: 780, overdueAmountLast3Months: 120000, ...aaSalary(200000) }), { status: 'APPROVED', amount: 10000, flags: ['AUTO_REVIEW_CAP'] })
check('overdue 1.2L → auto-approved at 10k (NTC)', v3({ ...clean, cibilScore: 0, overdueAmountLast3Months: 120000, ...aaSalary(70000) }), { status: 'APPROVED', amount: 10000, flags: ['AUTO_REVIEW_CAP'] })
check('overdue 1.2L is a review tier without AUTO_CAP', v3Review({ ...clean, cibilScore: 650, overdueAmountLast3Months: 120000, ...aaSalary(80000) }), { status: 'MANUAL_REVIEW', ruleCode: 'OVERDUE_AMOUNT_OVER_1L' })
check('overdue 6L → decline in every band', v3({ ...clean, cibilScore: 780, overdueAmountLast3Months: 600000, ...aaSalary(200000) }), { status: 'DECLINED', ruleCode: 'OVERDUE_AMOUNT_OVER_5L' })
check('overdue 6L at score 540 → declined', v3({ ...clean, cibilScore: 540, overdueAmountLast3Months: 600000, ...aaSalary(80000) }), { status: 'DECLINED', ruleCode: 'OVERDUE_AMOUNT_OVER_5L' })
check('overdue exactly 1L still allowed', v3({ ...clean, cibilScore: 650, overdueAmountLast3Months: 100000, ...aaSalary(80000) }), { status: 'APPROVED' })
check('DPD 30 → review (any band)', v3Review({ ...clean, cibilScore: 650, maxDpdLast3Months: 30, ...aaSalary(60000) }), { status: 'MANUAL_REVIEW', ruleCode: 'DPD_3M_21_60' })
check('DPD 90 → decline (any band)', v3({ ...clean, cibilScore: 650, maxDpdLast3Months: 90, ...aaSalary(60000) }), { status: 'DECLINED', ruleCode: 'DPD_3M_OVER_60' })
check('DPD 900 at score 510 → declined', v3({ ...clean, cibilScore: 510, maxDpdLast3Months: 900, ...aaSalary(58000) }), { status: 'DECLINED', ruleCode: 'DPD_3M_OVER_60' })
check('DPD 900 in NTC → decline', v3({ ...clean, cibilScore: 0, maxDpdLast3Months: 900, ...aaSalary(58000) }), { status: 'DECLINED', ruleCode: 'DPD_3M_OVER_60' })
assert.equal(evaluateFinncubeV2(snap({ ...clean, cibilScore: 510, maxDpdLast3Months: 900, ...aaSalary(58000), aaEmiBounceCountLast6Months: 0 })).decisionStatus, 'APPROVED', 'v2 had no DPD rule in the 510-599 band (the Abhishek case)')

// Bureau-file hygiene (global, every band)
check('2 write-offs → decline', v3({ ...clean, cibilScore: 720, writtenOffAccountsCount: 2, ...aaSalary(80000) }), { status: 'DECLINED', ruleCode: 'WRITE_OFF_2_PLUS' })
check('1 write-off → review', v3Review({ ...clean, cibilScore: 720, writtenOffAccountsCount: 1, ...aaSalary(80000) }), { status: 'MANUAL_REVIEW', ruleCode: 'WRITE_OFF_ANY' })
check('loss bucket 900 in 2y → decline', v3({ ...clean, cibilScore: 650, worstDpdLast24Months: 999, ...aaSalary(80000) }), { status: 'DECLINED', ruleCode: 'LOSS_BUCKET_24M' })
check('worst DPD 120 in 2y → review', v3Review({ ...clean, cibilScore: 650, worstDpdLast24Months: 120, ...aaSalary(80000) }), { status: 'MANUAL_REVIEW', ruleCode: 'WORST_DPD_24M_OVER_90' })
check('worst DPD 60 in 2y → fine', v3({ ...clean, cibilScore: 650, worstDpdLast24Months: 60, ...aaSalary(80000) }), { status: 'APPROVED' })
check('6 overdue accounts → decline', v3({ ...clean, cibilScore: 650, overdueAccountsCount: 6, ...aaSalary(80000) }), { status: 'DECLINED', ruleCode: 'OVERDUE_ACCOUNTS_OVER_5' })
check('3 overdue accounts → review', v3Review({ ...clean, cibilScore: 650, overdueAccountsCount: 3, ...aaSalary(80000) }), { status: 'MANUAL_REVIEW', ruleCode: 'OVERDUE_ACCOUNTS_OVER_2' })
check('12 enquiries → review', v3Review({ ...clean, cibilScore: 760, enquiriesLast6Months: 12, ...aaSalary(80000) }), { status: 'MANUAL_REVIEW', ruleCode: 'ENQUIRIES_6M_10_PLUS' })
check('12 new accounts → review', v3Review({ ...clean, cibilScore: 760, newAccountsLast6Months: 12, ...aaSalary(80000) }), { status: 'MANUAL_REVIEW', ruleCode: 'NEW_ACCOUNTS_6M_10_PLUS' })
check('7 delinquent loans 12m → review', v3Review({ ...clean, cibilScore: 760, delinquentLoansLast12Months: 7, ...aaSalary(80000) }), { status: 'MANUAL_REVIEW', ruleCode: 'DELINQUENT_12M_OVER_5' })
check('hygiene fields missing → skipped', v3({ ...clean, cibilScore: 760, ...aaSalary(80000) }), { status: 'APPROVED' })

// Signals from a CRIF summary block (the Abhishek report shape)
const crifReport = {
  creditScore: 510,
  accountSummary: {
    'PRIMARY-ACCOUNTS-SUMMARY': { 'ACTIVE-ACCOUNTS': '26', 'OVERDUE-ACCOUNTS': '10', 'NUMBER-OF-ACCOUNTS': '112', 'TOTAL-AMT-OVERDUE': '67702.00' },
    'PERFORM-ATTRIBUTES': [
      { 'ATTR-NAME': 'ALL-TYPES-TRADES-WRITTEN-OFF', 'ATTR-VALUE': '9' },
      { 'ATTR-NAME': 'NUMBER-OF-LOANS-DELINQUENT-IN-LAST-12-MONTHS', 'ATTR-VALUE': '43' },
      { 'ATTR-NAME': 'INQUIRIES-IN-LAST-SIX-MONTHS', 'ATTR-VALUE': '20' },
      { 'ATTR-NAME': 'NEW-ACCOUNTS-IN-LAST-SIX-MONTHS', 'ATTR-VALUE': '30' },
      { 'ATTR-NAME': 'TOTAL-UNSECURED-WORST-DPD-BUCKET-IN-LAST-2-YEARS', 'ATTR-VALUE': '999' },
      { 'ATTR-NAME': 'TOTAL-SECURED-WORST-DPD-BUCKET-IN-LAST-2-YEARS', 'ATTR-VALUE': '900' },
      { 'ATTR-NAME': 'TOTAL-UNSECURED-OUTSTANDING', 'ATTR-VALUE': '5,23,349' }
    ]
  },
  normalizedTradelines: [
    { amount: 24000, isClosed: false, typeText: 'personal loan', accountStatus: 'active', disbursedDate: '2026-09-30', overdueAmount: 5000, currentBalance: 24000, maxDpdLast3Months: 900, dpdSource: 'HISTORY:COMBINED-PAYMENT-HISTORY' }
  ]
}
const hygiene = deriveBureauHygieneSignals(crifReport, crifReport.normalizedTradelines)
assert.deepEqual(hygiene, { writtenOffAccountsCount: 9, worstDpdLast24Months: 999, overdueAccountsCount: 10, delinquentLoansLast12Months: 43, enquiriesLast6Months: 20, newAccountsLast6Months: 30 })
assert.deepEqual(deriveBureauHygieneSignals({}, []), { writtenOffAccountsCount: null, worstDpdLast24Months: null, overdueAccountsCount: null, delinquentLoansLast12Months: null, enquiriesLast6Months: null, newAccountsLast6Months: null }, 'no report → every counter null, never zero')
const fallbackOnly = deriveBureauHygieneSignals({}, [
  { isClosed: false, accountStatus: 'active', overdueAmount: 100, disbursedDate: '2026-09-01' },
  { isClosed: true, accountStatus: 'written off', overdueAmount: 0, disbursedDate: '2024-01-01' }
])
assert.equal(fallbackOnly.writtenOffAccountsCount, 1); assert.equal(fallbackOnly.overdueAccountsCount, 1); assert.equal(fallbackOnly.newAccountsLast6Months, 1)
const crifSignals = deriveCrifUnderwritingSignals(crifReport)
assert.equal(crifSignals.writtenOffAccountsCount, 9, 'deriveCrifUnderwritingSignals carries the hygiene counters')
const abhishekLike = buildFinncubeUnderwritingSnapshot({ creditReport: crifReport, extra: { ...crifSignals, ...aaSalary(57975), aaBounceCountLast1Month: 0, aaBounceCountLast3Months: 0 } })
check('Abhishek-shaped report → decline', evaluateFinncubeV3(abhishekLike), { status: 'DECLINED', ruleCode: 'DPD_3M_OVER_60' })
assert.ok(evaluateFinncubeV3(abhishekLike).reasons.map((r) => r.code).includes('WRITE_OFF_2_PLUS'), 'all failed hard rules are listed')
check('thin file 600-700 → capped (first-loan cap 10k)', v3({ ...clean, cibilScore: 650, totalBorrowingLast24Months: 20000, ...aaSalary(120000) }), { status: 'APPROVED', amount: 10000 })
assert.equal(evaluateFinncubeV2(snap({ ...clean, cibilScore: 650, totalBorrowingLast24Months: 20000, ...aaSalary(120000), aaEmiBounceCountLast6Months: 0 })).ruleCode, 'PR_002', 'v2 still declines a thin file')

// engine selection
assert.equal(normalizeEngineVersion('finncube_v3'), ENGINE_VERSIONS.FINNCUBE_V3)
assert.equal(normalizeEngineVersion('FINNCUBE_V2'), ENGINE_VERSIONS.FINNCUBE_V2)
assert.equal(normalizeEngineVersion('legacy_v1'), ENGINE_VERSIONS.LEGACY_V1)
const pipeline = evaluateEligibilityDecision({
  creditReport: {},
  legacyConfig: {},
  underwritingSnapshot: snap({ ...clean, cibilScore: 650, ...aaSalary(60000) }),
  activeEngineVersion: ENGINE_VERSIONS.FINNCUBE_V3,
  shadowEngineVersion: ENGINE_VERSIONS.FINNCUBE_V2,
  fallbackToLegacyOnInsufficientData: false
})
assert.equal(pipeline.activeEngineVersion, ENGINE_VERSIONS.FINNCUBE_V3)
assert.equal(pipeline.decision.engineVersion, ENGINE_VERSIONS.FINNCUBE_V3)
assert.equal(pipeline.decision.decisionStatus, 'APPROVED')
assert.equal(pipeline.shadowDecision.engineVersion, ENGINE_VERSIONS.FINNCUBE_V2)
assert.equal(pipeline.shadowDecision.decisionStatus, 'INSUFFICIENT_DATA')
assert.equal(pipeline.decision.displayReason, 'Your offer has been prepared based on the verified information available with us.')
const hold = evaluateEligibilityDecision({ creditReport: {}, legacyConfig: {}, underwritingSnapshot: snap({ ...clean, cibilScore: 720 }), activeEngineVersion: ENGINE_VERSIONS.FINNCUBE_V3, shadowEngineVersion: '', fallbackToLegacyOnInsufficientData: true })
assert.equal(hold.decision.decisionStatus, 'HOLD_INCOME_PROOF', 'hold must not fall back to legacy')
assert.match(hold.decision.displayReason, /salary slip/i)

// loan history signals (repayment_date is DD-MM-YYYY text)
const now = new Date('2026-10-16T00:00:00Z')
const rows = [
  { disbursed_at: '2026-08-01T18:30:00.000Z', repayment_date: '31-08-2026', tenure_days: 30, closed_at: '2026-08-30T10:00:00.000Z', payment_status: 'PAID' }, // on time
  { disbursed_at: '2026-07-01T18:30:00.000Z', repayment_date: '31-07-2026', tenure_days: 30, closed_at: '2026-08-10T10:00:00.000Z', payment_status: 'PAID' }, // 10 days late
  { disbursed_at: '2026-03-01T18:30:00.000Z', repayment_date: 'garbage', tenure_days: 30, closed_at: '2026-05-15T10:00:00.000Z', payment_status: 'PAID' }, // 45 days late, closed 5 months ago → counts
  { disbursed_at: '2026-09-20T18:30:00.000Z', repayment_date: '20-10-2026', tenure_days: 30, closed_at: null, payment_status: 'UNPAID' } // open, not due
]
assert.equal(resolveDueDate(rows[2]).toISOString().slice(0, 10), '2026-03-31', 'unparseable due date falls back to disbursal + tenure')
const history = buildLoanHistorySignals(rows, now)
assert.deepEqual(history, { priorLoansDisbursed: 4, priorLoansClosedOnTime: 1, priorLoansClosedLate: 2, priorLoanDpd30PlusLast6Months: 1, hasOpenLoan: true })
const oldLate = buildLoanHistorySignals([rows[2]], new Date('2026-12-16T00:00:00Z'))
assert.equal(oldLate.priorLoanDpd30PlusLast6Months, 0, 'a 30+ DPD closure older than 6 months no longer counts')
const openPastDue = buildLoanHistorySignals([{ disbursed_at: '2026-08-01T18:30:00.000Z', repayment_date: '31-08-2026', tenure_days: 30, closed_at: null, payment_status: 'PARTIAL' }], now)
assert.equal(openPastDue.priorLoanDpd30PlusLast6Months, 1, 'open loan 46 days past due counts')
assert.deepEqual(buildLoanHistorySignals([], now), { priorLoansDisbursed: 0, priorLoansClosedOnTime: 0, priorLoansClosedLate: 0, priorLoanDpd30PlusLast6Months: 0, hasOpenLoan: false })

// Invariant: no band can approve past a hard bureau / history rule, and the exact value at each
// threshold is on the right side. Catches a future schema edit that reintroduces the Abhishek
// case (a band with no delinquency rule) or flips a comparison.
const bandInputs = {
  'NTC': { cibilScore: 0, ...aaSalary(70000) },
  '610 (lowest allowed)': { cibilScore: 610, ...aaSalary(80000) },
  '600-700': { cibilScore: 650, ...aaSalary(90000) },
  '>700': { cibilScore: 760, ...aaSalary(120000) }
}
const hardRules = [
  { field: 'maxDpdLast3Months', bad: 61, edge: 60, code: 'DPD_3M_OVER_60' },
  { field: 'worstDpdLast24Months', bad: 900, edge: 899, code: 'LOSS_BUCKET_24M' },
  { field: 'writtenOffAccountsCount', bad: 2, edge: 1, code: 'WRITE_OFF_2_PLUS' },
  { field: 'overdueAccountsCount', bad: 6, edge: 5, code: 'OVERDUE_ACCOUNTS_OVER_5' },
  { field: 'overdueAmountLast3Months', bad: 500001, edge: 500000, code: 'OVERDUE_AMOUNT_OVER_5L' },
  { field: 'priorLoanDpd30PlusLast6Months', bad: 1, edge: 0, code: 'PRIOR_LOAN_DPD_30' },
  { field: 'applicantAge', bad: 59, edge: 58, code: 'AGE_OUT_OF_RANGE' },
  { field: 'applicantAge', bad: 20, edge: 21, code: 'AGE_OUT_OF_RANGE' }
]
let invariantChecks = 0
for (const [bandName, input] of Object.entries(bandInputs)) {
  const baseline = v3({ ...clean, ...input })
  assert.equal(baseline.decisionStatus, 'APPROVED', `${bandName}: clean baseline must approve`)
  for (const rule of hardRules) {
    const bad = v3({ ...clean, ...input, [rule.field]: rule.bad })
    assert.equal(bad.decisionStatus, 'DECLINED', `${bandName}: ${rule.field}=${rule.bad} must decline`)
    assert.equal(bad.ruleCode, rule.code, `${bandName}: ${rule.field}=${rule.bad} must decline under ${rule.code}`)
    assert.equal(bad.amount, 0, `${bandName}: a declined decision never carries an amount`)
    const edge = v3({ ...clean, ...input, [rule.field]: rule.edge })
    assert.notEqual(edge.decisionStatus, 'DECLINED', `${bandName}: ${rule.field}=${rule.edge} is still allowed`)
    invariantChecks += 2
  }
  // review tiers never approve either
  for (const [field, value] of [['maxDpdLast3Months', 21], ['writtenOffAccountsCount', 1], ['worstDpdLast24Months', 91], ['overdueAccountsCount', 3], ['overdueAmountLast3Months', 100001], ['delinquentLoansLast12Months', 6], ['enquiriesLast6Months', 10], ['newAccountsLast6Months', 10]]) {
    const review = v3Review({ ...clean, ...input, [field]: value })
    assert.equal(review.decisionStatus, 'MANUAL_REVIEW', `${bandName}: ${field}=${value} must go to manual review (without AUTO_CAP)`)
    assert.equal(review.amount, 0, `${bandName}: review carries no amount`)
    // live schema: no manual review, the same case is approved automatically at the capped ticket
    const auto = v3({ ...clean, ...input, [field]: value })
    assert.equal(auto.decisionStatus, 'APPROVED', `${bandName}: ${field}=${value} is auto-approved, not reviewed`)
    assert.ok(auto.amount > 0 && auto.amount <= 10000, `${bandName}: ${field}=${value} capped at 10k, got ${auto.amount}`)
    assert.ok(auto.flags.includes('AUTO_REVIEW_CAP'), `${bandName}: ${field}=${value} carries AUTO_REVIEW_CAP`)
    invariantChecks += 3
  }
  // the ladder cap and salary ratio hold in every band
  const approved = v3({ ...clean, ...input })
  assert.ok(approved.amount <= approved.checks.exposure.firstLoanCap, `${bandName}: first loan within the band cap`)
  assert.ok(approved.amount <= Math.max(10000, Math.floor(input.monthlySalary * 0.3 / 1000) * 1000), `${bandName}: first loan within 30% of salary`)
}
// AUTO_CAP: no manual review anywhere; hard declines unchanged; repeat on-time customers use the ladder
check('review case → auto-approved at 10k', v3({ ...clean, cibilScore: 760, enquiriesLast6Months: 12, ...aaSalary(200000) }), { status: 'APPROVED', amount: 10000, flags: ['AUTO_REVIEW_CAP'] })
check('review case, repeat on-time customer → ladder, not the 10k cap', v3({ ...clean, cibilScore: 760, enquiriesLast6Months: 12, priorLoansClosedOnTime: 1, ...aaSalary(200000) }), { status: 'APPROVED', amount: 15000 })
check('hard decline still declines under AUTO_CAP', v3({ ...clean, cibilScore: 760, maxDpdLast3Months: 61, enquiriesLast6Months: 12, ...aaSalary(200000) }), { status: 'DECLINED', ruleCode: 'DPD_3M_OVER_60' })
check('AA bounces (6m) → auto-approved at 10k', v3({ ...clean, cibilScore: 650, ...aaSalary(60000), aaEmiBounceCountLast6Months: 3 }), { status: 'APPROVED', amount: 10000, flags: ['AUTO_REVIEW_CAP'] })
check('thin salary + weak bureau → auto-approved at 10k', v3({ ...clean, cibilScore: 650, maxDpdLast3Months: 30, ...aaSalary(90000, { salaryCreditCountLast3Months: 1, salaryMonthsWithCredit: 1 }) }), { status: 'APPROVED', amount: 10000 })
check('no salary still holds for proof', v3({ ...clean, cibilScore: 720 }), { status: 'HOLD_INCOME_PROOF' })

results['invariants'] = `${invariantChecks} band x rule checks passed`

console.log(JSON.stringify(results, null, 2))
console.log('finncube v3: all checks passed')

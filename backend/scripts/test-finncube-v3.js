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
  { status: 'APPROVED', ruleCode: 'CIBIL_GT_700', amount: 40000 })
assert.equal(evaluateFinncubeV2(snap({ ...clean, cibilScore: 760, monthlySalary: 150000, totalSalary: 150000, salarySource: 'MANUAL_SALARY_SLIP' })).ruleCode, 'SP_004', 'v2 still declines the slip (unchanged behaviour)')

// P3: short AA history no longer blocks (6-month bounce rule skipped)
check('600-700 short AA history', v3({ ...clean, cibilScore: 650, ...aaSalary(60000) }), { status: 'APPROVED', ruleCode: 'CIBIL_600_700', amount: 18000 })
assert.equal(evaluateFinncubeV2(snap({ ...clean, cibilScore: 650, ...aaSalary(60000) })).decisionStatus, 'INSUFFICIENT_DATA', 'v2 still returns INSUFFICIENT_DATA on short history')
check('6-month bounces present and > 2', v3({ ...clean, cibilScore: 650, ...aaSalary(60000), aaEmiBounceCountLast6Months: 3 }), { status: 'MANUAL_REVIEW', ruleCode: 'PR_007B' })
check('3-month returns > 1', v3({ ...clean, cibilScore: 650, ...aaSalary(60000), aaBounceCountLast3Months: 2 }), { status: 'MANUAL_REVIEW', ruleCode: 'PR_007C' })

// G3: exposure ladder (first loan cap, salary ratio, step-up, band max)
check('>700 first loan cap', v3({ ...clean, cibilScore: 780, ...aaSalary(200000) }), { status: 'APPROVED', amount: 40000 })
check('>700 after 1 on-time loan', v3({ ...clean, cibilScore: 780, ...aaSalary(200000), priorLoansClosedOnTime: 1 }), { status: 'APPROVED', amount: 60000 })
check('>700 after 3 on-time loans hits band max', v3({ ...clean, cibilScore: 780, ...aaSalary(300000), priorLoansClosedOnTime: 3 }), { status: 'APPROVED', amount: 80000 })
check('late closures do not step up', v3({ ...clean, cibilScore: 780, ...aaSalary(200000), priorLoansClosedLate: 2 }), { status: 'APPROVED', amount: 40000 })
check('salary ratio 30%', v3({ ...clean, cibilScore: 780, ...aaSalary(50000) }), { status: 'APPROVED', amount: 15000 })
check('minimum ticket 10k', v3({ ...clean, cibilScore: 780, ...aaSalary(22000) }), { status: 'APPROVED', amount: 10000 })
check('510-599 first loan', v3({ ...clean, cibilScore: 540, ...aaSalary(80000) }), { status: 'APPROVED', ruleCode: 'CIBIL_510_599', amount: 15000 })
check('510-599 repeat', v3({ ...clean, cibilScore: 540, ...aaSalary(80000), priorLoansClosedOnTime: 1 }), { status: 'APPROVED', amount: 20000 })
check('NTC first loan', v3({ ...clean, cibilScore: 0, ...aaSalary(70000) }), { status: 'APPROVED', ruleCode: 'NTC_10K', amount: 10000 })
check('NTC repeat', v3({ ...clean, cibilScore: 0, ...aaSalary(70000), priorLoansClosedOnTime: 1 }), { status: 'APPROVED', amount: 15000 })

// G1 / PRIOR_LOAN_DPD_30 global rules
check('age 60 declined', v3({ ...clean, cibilScore: 780, ...aaSalary(200000), applicantAge: 60 }), { status: 'DECLINED', ruleCode: 'AGE_OUT_OF_RANGE' })
check('age 20 declined', v3({ ...clean, cibilScore: 780, ...aaSalary(200000), dateOfBirth: `${new Date().getUTCFullYear() - 20}-01-01` }), { status: 'DECLINED', ruleCode: 'AGE_OUT_OF_RANGE' })
check('age missing skipped', v3({ ...clean, cibilScore: 780, ...aaSalary(200000), applicantAge: null }), { status: 'APPROVED' })
check('prior loan 30+ DPD declined', v3({ ...clean, cibilScore: 780, ...aaSalary(200000), priorLoanDpd30PlusLast6Months: 1 }), { status: 'DECLINED', ruleCode: 'PRIOR_LOAN_DPD_30' })

// I2: thin salary
check('single credit, clean 650 → capped', v3({ ...clean, cibilScore: 650, ...aaSalary(90000, { salaryCreditCountLast3Months: 1, salaryMonthsWithCredit: 1 }) }), { status: 'APPROVED', amount: 15000, flags: ['THIN_SALARY'] })
check('single credit, score 540 → review', v3({ ...clean, cibilScore: 540, ...aaSalary(90000, { salaryCreditCountLast3Months: 1, salaryMonthsWithCredit: 1 }) }), { status: 'MANUAL_REVIEW', ruleCode: 'THIN_SALARY_REVIEW' })
check('single credit, DPD 40 → review', v3({ ...clean, cibilScore: 650, maxDpdLast3Months: 40, ...aaSalary(90000, { salaryCreditCountLast3Months: 1, salaryMonthsWithCredit: 1 }) }), { status: 'MANUAL_REVIEW' })
check('1 credit in 3m but 4 months in window → verified', v3({ ...clean, cibilScore: 540, ...aaSalary(60000, { salaryCreditCountLast3Months: 1, salaryMonthsWithCredit: 4 }) }), { status: 'APPROVED', amount: 15000, flags: ['SALARY_WINDOW_VERIFIED'] })
assert.equal(evaluateFinncubeV2(snap({ ...clean, cibilScore: 650, ...aaSalary(90000, { salaryCreditCountLast3Months: 1 }) })).ruleCode, 'SP_005', 'v2 still declines a single credit')

// I3: no salary found → always hold for proof (bureau income fallback is switched off in the schema)
check('no salary, bureau estimate, 680 → hold', v3({ ...clean, cibilScore: 680, estimatedSalaryFromBureau: 60000, bureauEstimatedLoanAmount: 30000 }), { status: 'HOLD_INCOME_PROOF', ruleCode: 'INCOME_PROOF_REQUIRED', amount: 0 })
check('no salary, bureau estimate, 540 → hold', v3({ ...clean, cibilScore: 540, estimatedSalaryFromBureau: 60000 }), { status: 'HOLD_INCOME_PROOF', ruleCode: 'INCOME_PROOF_REQUIRED', amount: 0 })
{
  // The fallback stays available behind the schema flag; prove it still works when switched on.
  const { FINNCUBE_RULE_SCHEMA_V3, evaluateFinncubeSchema } = require('../businessRules/eligibilityRuleEngine')
  const withFallback = JSON.parse(JSON.stringify(FINNCUBE_RULE_SCHEMA_V3))
  withFallback.globalPolicies.incomePolicy.bureauIncomeFallback.enabled = true
  check('bureau fallback when enabled in schema', evaluateFinncubeSchema(snap({ ...clean, cibilScore: 680, estimatedSalaryFromBureau: 60000, bureauEstimatedLoanAmount: 30000 }), withFallback), { status: 'APPROVED', amount: 15000, flags: ['BUREAU_INCOME'] })
}
check('no salary, no estimate → hold', v3({ ...clean, cibilScore: 720 }), { status: 'HOLD_INCOME_PROOF', ruleCode: 'INCOME_PROOF_REQUIRED' })
assert.equal(evaluateFinncubeV2(snap({ ...clean, cibilScore: 720 })).ruleCode, 'SP_004', 'v2 still declines missing salary')
check('salary below 20k still declined', v3({ ...clean, cibilScore: 720, ...aaSalary(15000) }), { status: 'DECLINED', ruleCode: 'SP_001' })

// B1 / B2 / B3: bureau tiers and thin file
check('overdue 3L → review', v3({ ...clean, cibilScore: 540, overdueAmountLast3Months: 300000, ...aaSalary(80000) }), { status: 'MANUAL_REVIEW', ruleCode: 'SB_004B' })
check('overdue 6L → decline', v3({ ...clean, cibilScore: 540, overdueAmountLast3Months: 600000, ...aaSalary(80000) }), { status: 'DECLINED', ruleCode: 'SB_004' })
check('DPD 30 → review', v3({ ...clean, cibilScore: 650, maxDpdLast3Months: 30, ...aaSalary(60000) }), { status: 'MANUAL_REVIEW', ruleCode: 'PR_005B' })
check('DPD 90 → decline', v3({ ...clean, cibilScore: 650, maxDpdLast3Months: 90, ...aaSalary(60000) }), { status: 'DECLINED', ruleCode: 'PR_005' })
check('thin file 600-700 → capped 15k', v3({ ...clean, cibilScore: 650, totalBorrowingLast24Months: 20000, ...aaSalary(120000) }), { status: 'APPROVED', amount: 15000 })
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

console.log(JSON.stringify(results, null, 2))
console.log('finncube v3: all checks passed')

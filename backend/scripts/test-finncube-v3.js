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
  { status: 'APPROVED', ruleCode: 'CIBIL_GT_700', amount: 30000 }) // first loan = 20% of 150,000 (>700 firstLoanSalaryRatio)
assert.equal(evaluateFinncubeV2(snap({ ...clean, cibilScore: 760, monthlySalary: 150000, totalSalary: 150000, salarySource: 'MANUAL_SALARY_SLIP' })).ruleCode, 'SP_004', 'v2 still declines the slip (unchanged behaviour)')

// P3: short AA history no longer blocks (6-month bounce rule skipped)
check('600-700 short AA history', v3({ ...clean, cibilScore: 650, ...aaSalary(60000) }), { status: 'APPROVED', ruleCode: 'CIBIL_600_700', amount: 10000 }) // 15% of 60,000 is 9,000: the 10,000 floor
assert.equal(evaluateFinncubeV2(snap({ ...clean, cibilScore: 650, ...aaSalary(60000) })).decisionStatus, 'INSUFFICIENT_DATA', 'v2 still returns INSUFFICIENT_DATA on short history')
check('6-month bounces present and > 2', v3Review({ ...clean, cibilScore: 650, ...aaSalary(60000), aaEmiBounceCountLast6Months: 3 }), { status: 'MANUAL_REVIEW', ruleCode: 'PR_007B' })
check('3-month returns > 1', v3Review({ ...clean, cibilScore: 650, ...aaSalary(60000), aaBounceCountLast3Months: 2 }), { status: 'MANUAL_REVIEW', ruleCode: 'PR_007C' })

// G3: exposure ladder (first loan cap, salary ratio, step-up, band max)
check('>700 first loan: 20% of salary (flat 10,000 is only the floor)', v3({ ...clean, cibilScore: 780, ...aaSalary(200000) }), { status: 'APPROVED', amount: 40000 })
check('>700 low salary keeps the 10,000 floor', v3({ ...clean, cibilScore: 780, ...aaSalary(30000) }), { status: 'APPROVED', amount: 10000 })
check('>700 after 1 on-time loan: 40,000 x 1.5, which is the 30% salary cap', v3({ ...clean, cibilScore: 780, ...aaSalary(200000), priorLoansClosedOnTime: 1 }), { status: 'APPROVED', amount: 60000 })
check('>700 low salary: the ladder still steps up from the 10,000 floor', v3({ ...clean, cibilScore: 780, ...aaSalary(40000), priorLoansClosedOnTime: 1 }), { status: 'APPROVED', amount: 12000 })
check('>700 after 6 on-time loans hits band max', v3({ ...clean, cibilScore: 780, ...aaSalary(400000), priorLoansClosedOnTime: 6 }), { status: 'APPROVED', amount: 80000 })
check('late closures do not step up', v3({ ...clean, cibilScore: 780, ...aaSalary(200000), priorLoansClosedLate: 2 }), { status: 'APPROVED', amount: 40000 }) // first-loan amount, no step
check('late closures do not step up (low salary)', v3({ ...clean, cibilScore: 780, ...aaSalary(40000), priorLoansClosedLate: 2 }), { status: 'APPROVED', amount: 10000 })
check('salary ratio 30%', v3({ ...clean, cibilScore: 780, ...aaSalary(50000), priorLoansClosedOnTime: 2 }), { status: 'APPROVED', amount: 15000 })
check('minimum ticket 10k', v3({ ...clean, cibilScore: 780, ...aaSalary(22000) }), { status: 'APPROVED', amount: 10000 })
check('score 540 → declined (below 610)', v3({ ...clean, cibilScore: 540, ...aaSalary(80000) }), { status: 'DECLINED', ruleCode: 'CIBIL_BELOW_610' })
check('score 609 → declined (below 610)', v3({ ...clean, cibilScore: 609, ...aaSalary(80000), priorLoansClosedOnTime: 1 }), { status: 'DECLINED', ruleCode: 'CIBIL_BELOW_610' })
check('51 active loans → declined', v3({ ...clean, cibilScore: 720, activeLoansCount: 51, ...aaSalary(80000) }), { status: 'DECLINED', ruleCode: 'ACTIVE_LOANS_OVER_50' })
check('51 active loans, no score (NTC) → still allowed', v3({ ...clean, cibilScore: 0, activeLoansCount: 51, ...aaSalary(70000) }), { status: 'APPROVED', ruleCode: 'NTC_10K', amount: 10000 })
check('200 active loans, score null (NTC) → still allowed', v3({ ...clean, cibilScore: null, activeLoansCount: 200, ...aaSalary(70000) }), { status: 'APPROVED', ruleCode: 'NTC_10K' })
check('50 active loans → allowed', v3({ ...clean, cibilScore: 720, activeLoansCount: 50, ...aaSalary(80000) }), { status: 'APPROVED' })
check('active loans unknown → skipped', v3({ ...clean, cibilScore: 720, activeLoansCount: null, ...aaSalary(80000) }), { status: 'APPROVED' })
check('score 610 → allowed', v3({ ...clean, cibilScore: 610, ...aaSalary(80000) }), { status: 'APPROVED', ruleCode: 'CIBIL_600_700', amount: 12000 }) // 15% of 80,000
check('no score (null) → NTC still allowed', v3({ ...clean, cibilScore: null, ...aaSalary(70000) }), { status: 'APPROVED', ruleCode: 'NTC_10K', amount: 10000 })
check('NTC first loan', v3({ ...clean, cibilScore: 0, ...aaSalary(70000) }), { status: 'APPROVED', ruleCode: 'NTC_10K', amount: 10000 })
check('NTC repeat', v3({ ...clean, cibilScore: 0, ...aaSalary(70000), priorLoansClosedOnTime: 1 }), { status: 'APPROVED', amount: 15000 })

// G1 / PRIOR_LOAN_DPD_30 global rules
check('age 60 declined', v3({ ...clean, cibilScore: 780, ...aaSalary(200000), applicantAge: 60 }), { status: 'DECLINED', ruleCode: 'AGE_OUT_OF_RANGE' })
check('age 20 declined', v3({ ...clean, cibilScore: 780, ...aaSalary(200000), dateOfBirth: `${new Date().getUTCFullYear() - 20}-01-01` }), { status: 'DECLINED', ruleCode: 'AGE_OUT_OF_RANGE' })
check('age missing skipped', v3({ ...clean, cibilScore: 780, ...aaSalary(200000), applicantAge: null }), { status: 'APPROVED' })
check('prior loan 30+ DPD declined', v3({ ...clean, cibilScore: 780, ...aaSalary(200000), priorLoanDpd30PlusLast6Months: 1 }), { status: 'DECLINED', ruleCode: 'PRIOR_LOAN_DPD_30' })

// I2: thin salary
check('single credit, clean 650 → capped', v3({ ...clean, cibilScore: 650, ...aaSalary(90000, { salaryCreditCountLast3Months: 1, salaryMonthsWithCredit: 1 }) }), { status: 'APPROVED', amount: 13000, flags: ['THIN_SALARY'] }) // 15% of 90,000 (the thin-salary cap of 15,000 is not reached)
check('single credit, score 540 → declined', v3Review({ ...clean, cibilScore: 540, ...aaSalary(90000, { salaryCreditCountLast3Months: 1, salaryMonthsWithCredit: 1 }) }), { status: 'DECLINED', ruleCode: 'CIBIL_BELOW_610' })
check('single credit, DPD 40 → review', v3Review({ ...clean, cibilScore: 650, maxDpdLast3Months: 40, ...aaSalary(90000, { salaryCreditCountLast3Months: 1, salaryMonthsWithCredit: 1 }) }), { status: 'MANUAL_REVIEW', ruleCode: 'DPD_3M_21_60' })
check('1 credit in 3m but 4 months in window → verified', v3({ ...clean, cibilScore: 650, ...aaSalary(60000, { salaryCreditCountLast3Months: 1, salaryMonthsWithCredit: 4 }) }), { status: 'APPROVED', amount: 10000, flags: ['SALARY_WINDOW_VERIFIED'] }) // 15% of 60,000 is below the floor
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
check('self-employed, 3 new accounts in 6m → decline', v3({ ...clean, cibilScore: 760, selfEmployedNewAccountsLast6Months: 3, ...aaSalary(80000) }), { status: 'DECLINED', ruleCode: 'SELF_EMPLOYED_NEW_ACCOUNTS_6M_3_PLUS' })
check('self-employed, 2 new accounts in 6m → fine', v3({ ...clean, cibilScore: 760, selfEmployedNewAccountsLast6Months: 2, selfEmployedEnquiriesLast6Months: 4, ...aaSalary(80000) }), { status: 'APPROVED' })
check('self-employed, 5 enquiries in 6m → decline', v3({ ...clean, cibilScore: 760, selfEmployedEnquiriesLast6Months: 5, ...aaSalary(80000) }), { status: 'DECLINED', ruleCode: 'SELF_EMPLOYED_ENQUIRIES_6M_5_PLUS' })
const stackedAttrs = { accountSummary: { 'PERFORM-ATTRIBUTES': [{ 'ATTR-NAME': 'INQUIRIES-IN-LAST-SIX-MONTHS', 'ATTR-VALUE': '12' }, { 'ATTR-NAME': 'NEW-ACCOUNTS-IN-LAST-SIX-MONTHS', 'ATTR-VALUE': '8' }] } }
const selfEmpHygiene = deriveBureauHygieneSignals({ ...stackedAttrs, bureauOccupation: 'SELF EMPLOYED' }, [])
assert.equal(selfEmpHygiene.selfEmployedNewAccountsLast6Months, 8); assert.equal(selfEmpHygiene.selfEmployedEnquiriesLast6Months, 12)
const salariedHygiene = deriveBureauHygieneSignals({ ...stackedAttrs, bureauOccupation: 'SALARIED' }, [])
assert.equal(salariedHygiene.selfEmployedNewAccountsLast6Months, 0); assert.equal(salariedHygiene.selfEmployedEnquiriesLast6Months, 0)
assert.equal(deriveBureauHygieneSignals(stackedAttrs, []).selfEmployedNewAccountsLast6Months, 0, 'occupation unknown → not treated as self-employed')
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
assert.deepEqual(hygiene, { writtenOffAccountsCount: 9, worstDpdLast24Months: 999, overdueAccountsCount: 10, delinquentLoansLast12Months: 43, enquiriesLast6Months: 20, newAccountsLast6Months: 30, bureauOccupation: null, selfEmployedEnquiriesLast6Months: 0, selfEmployedNewAccountsLast6Months: 0 }, 'no bureau occupation → self-employed counters are 0')
assert.deepEqual(deriveBureauHygieneSignals({}, []), { writtenOffAccountsCount: null, worstDpdLast24Months: null, overdueAccountsCount: null, delinquentLoansLast12Months: null, enquiriesLast6Months: null, newAccountsLast6Months: null, bureauOccupation: null, selfEmployedEnquiriesLast6Months: null, selfEmployedNewAccountsLast6Months: null }, 'no report → every counter null, never zero')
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
check('thin file 600-700 → capped (thin-file cap rule 15,000)', v3({ ...clean, cibilScore: 650, totalBorrowingLast24Months: 20000, ...aaSalary(120000) }), { status: 'APPROVED', amount: 15000 })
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
check('review case → auto-approved at 8% of salary (16,000 on 2 lakh)', v3({ ...clean, cibilScore: 760, enquiriesLast6Months: 12, ...aaSalary(200000) }), { status: 'APPROVED', amount: 16000, flags: ['AUTO_REVIEW_CAP'] })
check('review case, low salary → the 10,000 floor', v3({ ...clean, cibilScore: 760, enquiriesLast6Months: 12, ...aaSalary(60000) }), { status: 'APPROVED', amount: 10000, flags: ['AUTO_REVIEW_CAP'] })
check('review case, very high salary → bounded by the 25,000 maximum', v3({ ...clean, cibilScore: 760, enquiriesLast6Months: 12, ...aaSalary(1000000) }), { status: 'APPROVED', amount: 25000, flags: ['AUTO_REVIEW_CAP'] })
check('review case, repeat on-time customer → ladder (30% of salary), not the 10k review cap', v3({ ...clean, cibilScore: 760, enquiriesLast6Months: 12, priorLoansClosedOnTime: 1, ...aaSalary(200000) }), { status: 'APPROVED', amount: 60000 })
check('hard decline still declines under AUTO_CAP', v3({ ...clean, cibilScore: 760, maxDpdLast3Months: 61, enquiriesLast6Months: 12, ...aaSalary(200000) }), { status: 'DECLINED', ruleCode: 'DPD_3M_OVER_60' })
check('AA bounces (6m) → auto-approved at 10k', v3({ ...clean, cibilScore: 650, ...aaSalary(60000), aaEmiBounceCountLast6Months: 3 }), { status: 'APPROVED', amount: 10000, flags: ['AUTO_REVIEW_CAP'] })
check('thin salary + weak bureau → auto-approved at 10k', v3({ ...clean, cibilScore: 650, maxDpdLast3Months: 30, ...aaSalary(90000, { salaryCreditCountLast3Months: 1, salaryMonthsWithCredit: 1 }) }), { status: 'APPROVED', amount: 10000 })
check('no salary still holds for proof', v3({ ...clean, cibilScore: 720 }), { status: 'HOLD_INCOME_PROOF' })

// Overdue on the bureau file lowers the salary ratio (30% -> 20% -> 10%); it never raises it. Repeat
// customer so the ladder cap (33,000) is above the salary cap and the ratio is what binds.
const repeat = { ...clean, cibilScore: 760, ...aaSalary(60000), priorLoansClosedOnTime: 3 }
check('repeat, clean file → 30% of salary', v3(repeat), { status: 'APPROVED', amount: 18000 })
check('repeat, 0 overdue accounts → still 30%', v3({ ...repeat, overdueAccountsCount: 0 }), { status: 'APPROVED', amount: 18000 })
check('repeat, any overdue amount → 20% of salary', v3({ ...repeat, overdueAmountLast3Months: 20000, overdueAccountsCount: 1 }), { status: 'APPROVED', amount: 12000 })
check('repeat, one overdue account, amount unknown → 20%', v3({ ...repeat, overdueAccountsCount: 1 }), { status: 'APPROVED', amount: 12000 })
check('repeat, overdue above 50k → 10% (floored at the band minimum)', v3({ ...repeat, overdueAmountLast3Months: 60000, overdueAccountsCount: 1 }), { status: 'APPROVED', amount: 10000 })
check('repeat, 2 overdue accounts → 10% (floored at the band minimum)', v3({ ...repeat, overdueAmountLast3Months: 30000, overdueAccountsCount: 2 }), { status: 'APPROVED', amount: 10000 })
assert.equal(v3({ ...repeat, overdueAmountLast3Months: 20000, overdueAccountsCount: 1 }).checks.exposure.overdueRatioCode, 'OVERDUE_SALARY_RATIO_20', 'overdue tier is reported')
assert.equal(v3({ ...repeat, overdueAmountLast3Months: 60000, overdueAccountsCount: 1 }).checks.exposure.salaryCap, 6000, 'heavy tier salary cap is 10% of 60,000')
assert.equal(v3(repeat).checks.exposure.overdueRatioCode, null, 'no tier on a clean file')
// A higher salary shows the 30/20/10 spread without the minimum floor.
const rich = { ...clean, cibilScore: 760, ...aaSalary(200000), priorLoansClosedOnTime: 3 }
assert.equal(v3(rich).checks.exposure.salaryCap, 60000, '30% of 200,000')
assert.equal(v3({ ...rich, overdueAmountLast3Months: 20000, overdueAccountsCount: 1 }).checks.exposure.salaryCap, 40000, '20% of 200,000')
assert.equal(v3({ ...rich, overdueAmountLast3Months: 60000, overdueAccountsCount: 1 }).checks.exposure.salaryCap, 20000, '10% of 200,000')

// Payday ladder: repayment record of small, short loans on the bureau file earns exposure-ladder steps.
// SHADOW (the schema default) must not change an amount; LIVE applies the steps; a decline is never overridden.
const shadowSchema = JSON.parse(JSON.stringify(SCHEMA_V3))
shadowSchema.globalPolicies.paydayLadder.mode = 'SHADOW'
const liveSchema = SCHEMA_V3
assert.equal(SCHEMA_V3.globalPolicies.paydayLadder.mode, 'LIVE', 'the shipped schema applies the payday ladder')
const paydayInput = (extra = {}) => snap({ ...clean, cibilScore: 760, ...aaSalary(100000), paydayCleanRepaidCount: 12, paydayCleanRate: 1, paydayRecentLateCount: 0, paydayLateCount: 0, activeSmallLoansCount: 5, ...extra })
const shadow = (extra) => evalSchema(paydayInput(extra), shadowSchema)
const liveRun = (extra) => evalSchema(paydayInput(extra), liveSchema)
assert.equal(shadow().amount, 20000, 'shadow: the amount is unchanged (20% of 100,000 is the first-loan amount)')
assert.equal(shadow().checks.exposure.payday.shadowAmount, 30000, 'shadow: reports what 2 steps would give (20,000 -> 30,000 -> 45,000, bounded by 30% of salary)')
assert.equal(shadow().checks.exposure.payday.steps, 2, 'shadow: 12 clean loans at 5 per step, capped at 2 steps')
assert.equal(liveRun().amount, 30000, 'live: the steps are applied up to the 30% salary cap')
assert.equal(liveRun({ priorLoansClosedOnTime: 1 }).amount, 30000, 'live: payday steps and own closed loans do not add up, the larger wins')
assert.equal(shadow({ priorLoansClosedOnTime: 1 }).amount, 30000, 'shadow: own ladder unchanged (20,000 x 1.5)')
assert.equal(liveRun({ monthlySalary: 30000, totalSalary: 30000 }).amount, 10000, 'live: still bounded by 30% of salary and the band minimum')
for (const [label, extra, blocker] of [
  ['no payday data', { paydayCleanRepaidCount: null, paydayCleanRate: null, activeSmallLoansCount: null }, 'NO_PAYDAY_HISTORY_DATA'],
  ['too few clean loans', { paydayCleanRepaidCount: 7 }, 'TOO_FEW_CLEAN_PAYDAY_LOANS'],
  ['clean rate below 95%', { paydayCleanRate: 0.9 }, 'PAYDAY_CLEAN_RATE_LOW'],
  ['a recent late payday repayment', { paydayRecentLateCount: 1 }, 'RECENT_PAYDAY_LATE'],
  ['too many active small loans', { activeSmallLoansCount: 21 }, 'TOO_MANY_ACTIVE_SMALL_LOANS'],
  ['overdue on the bureau file', { overdueAmountLast3Months: 5000, overdueAccountsCount: 1 }, 'OVERDUE_ON_FILE']
]) {
  assert.deepEqual(liveRun(extra).checks.exposure.payday.blockedBy.includes(blocker), true, `payday blocker ${label}`)
  // A file with overdue also loses the salary-linked first loan and keeps the flat 10,000.
  assert.equal(liveRun(extra).amount, blocker === 'OVERDUE_ON_FILE' ? 10000 : 20000, `payday blocked (${label}): no step-up even in live mode (stays at the first-loan amount)`)
}
for (const [label, extra, rule] of [
  ['score below 610', { cibilScore: 560 }, 'CIBIL_BELOW_610'],
  ['overdue above 5 lakh', { overdueAmountLast3Months: 600000, overdueAccountsCount: 1 }, 'OVERDUE_AMOUNT_OVER_5L'],
  ['DPD above 60', { maxDpdLast3Months: 61 }, 'DPD_3M_OVER_60']
]) {
  const declined = liveRun(extra)
  assert.equal(declined.decisionStatus, 'DECLINED', `payday never overrides a decline (${label})`)
  assert.equal(declined.ruleCode, rule, `payday never overrides a decline (${label}): rule`)
  assert.equal(declined.amount, 0, `payday never overrides a decline (${label}): amount`)
}

// A review case (12 enquiries) is auto-approved at the review cap (8% of salary, 10,000 floor). A clean payday record lifts
// that cap when paydayLadder.liftsReviewCap is on (on in the shipped schema); with it off the cap stays.
assert.equal(SCHEMA_V3.globalPolicies.paydayLadder.liftsReviewCap, true, 'the shipped schema lifts the review cap for a clean payday record')
const reviewCase = { enquiriesLast6Months: 12 }
const keepSchema = JSON.parse(JSON.stringify(SCHEMA_V3))
keepSchema.globalPolicies.paydayLadder.liftsReviewCap = false
assert.equal(evalSchema(paydayInput(reviewCase), keepSchema).amount, 10000, 'liftsReviewCap off: payday steps alone do not lift the review cap')
assert.equal(evalSchema(paydayInput(reviewCase), keepSchema).flags.includes('AUTO_REVIEW_CAP'), true, 'liftsReviewCap off: the review cap is reported')
const liftSchema = SCHEMA_V3
const lifted = evalSchema(paydayInput(reviewCase), liftSchema)
assert.equal(lifted.amount, 30000, 'review case with liftsReviewCap: the payday ladder sets the ticket')
assert.equal(lifted.checks.exposure.payday.liftedReviewCap, true, 'the lift is recorded')
assert.equal(lifted.flags.includes('AUTO_REVIEW_CAP'), false, 'the review cap is not applied when lifted')
assert.equal(evalSchema(paydayInput({ ...reviewCase, activeSmallLoansCount: 21 }), liftSchema).amount, 10000, 'a blocked payday record does not lift the review cap')
assert.equal(evalSchema(paydayInput({ ...reviewCase, cibilScore: 560 }), liftSchema).decisionStatus, 'DECLINED', 'lifting the review cap never overrides a decline')

// Salary-linked first loan: a flat 10,000 is only the floor. >700 gives 20% of salary, 600-700 gives 15%, both up to the
// band maximum; payday proof then climbs the ladder towards the 30% salary cap. (Rupali: 721, salary 1,82,854.)
const rupali = { ...clean, cibilScore: 721, ...aaSalary(182854) }
check('no payday record, strong profile: first loan is 20% of salary, not the flat 10,000', v3(rupali), { status: 'APPROVED', ruleCode: 'CIBIL_GT_700', amount: 36000 })
const rupaliPayday = { ...rupali, paydayCleanRepaidCount: 12, paydayCleanRate: 1, paydayRecentLateCount: 0, activeSmallLoansCount: 5 }
check('same profile with a clean payday record: ladder to the 30% salary cap', v3(rupaliPayday), { status: 'APPROVED', amount: 54000 })
assert.ok(v3(rupaliPayday).amount > v3(rupali).amount, 'a payday record always earns more than no record')
check('first loan never exceeds the band maximum', v3({ ...clean, cibilScore: 780, ...aaSalary(1000000) }), { status: 'APPROVED', amount: 80000 })
check('600-700: 15% of salary', v3({ ...clean, cibilScore: 650, ...aaSalary(150000) }), { status: 'APPROVED', ruleCode: 'CIBIL_600_700', amount: 22000 })
check('overdue on the file: no salary-linked first loan (flat 10,000)', v3({ ...clean, cibilScore: 780, overdueAmountLast3Months: 20000, overdueAccountsCount: 1, ...aaSalary(200000) }), { status: 'APPROVED', amount: 10000 })
check('review case is capped at 8% of salary, not at the first-loan or ladder amount', v3({ ...clean, cibilScore: 760, enquiriesLast6Months: 12, ...aaSalary(200000) }), { status: 'APPROVED', amount: 16000 })
check('no verified salary still holds for proof', v3({ ...clean, cibilScore: 780 }), { status: 'HOLD_INCOME_PROOF' })

// CRIF leaves a file unscored when it holds more than 50 active accounts. That is not a new-to-credit customer, so the
// live-loan ceiling must apply; a genuine no-score applicant (no hit, or too little history) stays in the NTC band.
const unscored = { ...clean, cibilScore: null, ...aaSalary(80000) }
check('unscored because of 50+ active accounts → declined by the live-loan ceiling', v3({ ...unscored, bureauNotScoredCode: 'MORE_THAN_50_ACTIVE', activeLoansCount: 323 }), { status: 'DECLINED', ruleCode: 'ACTIVE_LOANS_OVER_50', amount: 0 })
check('CRIF says 50+ active even when our own count is lower → still declined', v3({ ...unscored, bureauNotScoredCode: 'MORE_THAN_50_ACTIVE', activeLoansCount: 3 }), { status: 'DECLINED', ruleCode: 'ACTIVE_LOANS_OVER_50', amount: 0 })
check('unscored with no reason (a no-hit) stays a new-to-credit applicant', v3({ ...unscored, activeLoansCount: 0 }), { status: 'APPROVED', ruleCode: 'NTC_10K' })
check('unscored for too little history stays a new-to-credit applicant', v3({ ...unscored, bureauNotScoredCode: 'INSUFFICIENT_HISTORY', activeLoansCount: 4 }), { status: 'APPROVED', ruleCode: 'NTC_10K' })
check('a scored applicant is unaffected by the not-scored code', v3({ ...clean, cibilScore: 720, ...aaSalary(80000), bureauNotScoredCode: null, activeLoansCount: 20 }), { status: 'APPROVED' })

results['invariants'] = `${invariantChecks} band x rule checks passed`

console.log(JSON.stringify(results, null, 2))
console.log('finncube v3: all checks passed')

const assert = require('assert')
const { deriveCrifUnderwritingSignals } = require('../services/underwritingSignals')
const { extractRecentDpdSignals, normalizeTradeline } = require('../services/crifService')
const { evaluateFinncubeV2 } = require('../businessRules/eligibilityRuleEngine')

const parseNumberLike = (value) => {
  if (value === null || typeof value === 'undefined' || value === '') return null
  const numeric = Number(String(value).replace(/[^0-9.-]/g, ''))
  return Number.isFinite(numeric) ? numeric : null
}

// --- 1. Non-DPD fields must never be read as DPD -----------------------------

const crifReport = {
  creditScore: 731,
  goodRepaymentHistoryRecently: true,
  accountSummary: {
    'PERFORM-ATTRIBUTES': [
      {
        'ATTR-NAME': 'NEW-DELINQ-ACCOUNT-IN-LAST-SIX-MONTHS',
        'ATTR-VALUE': '0'
      },
      {
        'ATTR-NAME': 'NUMBER-OF-LOANS-DELINQUENT-IN-LAST-12-MONTHS',
        'ATTR-VALUE': '0'
      },
      {
        'ATTR-NAME': 'MAX-DELINQ-INCREASE-12-MONTHS',
        'ATTR-VALUE': '0'
      },
      {
        'ATTR-NAME': 'TOTAL-DELINQ-INCREASE-12-MONTHS',
        'ATTR-VALUE': '0'
      }
    ]
  },
  normalizedTradelines: [
    {
      typeText: 'education loan',
      amount: 370000,
      currentBalance: 325564,
      accountStatus: 'active',
      isClosed: false,
      dpdSource: 'REPAYMENT-TENURE',
      maxDpdLast3Months: 236
    }
  ]
}

const derived = deriveCrifUnderwritingSignals(crifReport)
assert.strictEqual(derived.maxDpdLast3Months, 0, 'repayment tenure must not be treated as DPD')

// --- 2. Stale history must not leak into the 3-month window ------------------

// Real shape from bureau report PAWA260817CR396325263: a personal loan closed on
// 31-07-2024 whose payment history still carries a 811-day counter for Jun 2024.
const staleClosedPersonalLoan = {
  'ACCT-TYPE': 'PERSONAL LOAN',
  'ACCOUNT-STATUS': 'Closed',
  'CLOSED-DT': '31-07-2024',
  'DISBURSED-DT': '22-12-2021',
  'REPORTED-DT': '15-04-2025',
  'OVERDUE-AMT': 0,
  'CURRENT-BAL': 0,
  HISTORY: [
    {
      NAME: 'COMBINED-PAYMENT-HISTORY',
      DATES: 'Jul:2024|Jun:2024|May:2024|Apr:2024|Mar:2024|Feb:2024|Jan:2024|',
      VALUES: '000/STD|811/STD|780/STD|751/STD|720/STD|687/STD|658/STD|'
    }
  ]
}

const staleSignals = extractRecentDpdSignals(
  staleClosedPersonalLoan,
  parseNumberLike,
  new Date('2026-08-17T00:00:00Z')
)
assert.strictEqual(
  staleSignals.maxDpdLast3Months,
  null,
  'history from Jun 2024 must not count as DPD in the last 3 months of Aug 2026'
)

// Same tradeline evaluated while Jun 2024 really was inside the window.
const inWindowSignals = extractRecentDpdSignals(
  staleClosedPersonalLoan,
  parseNumberLike,
  new Date('2024-08-15T00:00:00Z')
)
assert.strictEqual(
  inWindowSignals.maxDpdLast3Months,
  811,
  'a genuinely recent 811-day delinquency must still be reported'
)

// The whole applicant profile is clean once stale buckets stop contributing.
const cleanProfile = deriveCrifUnderwritingSignals({
  creditScore: 694,
  goodRepaymentHistoryRecently: false,
  accountSummary: null,
  normalizedTradelines: [
    {
      typeText: 'personal loan',
      accountStatus: 'closed',
      isClosed: true,
      dpdSource: null,
      maxDpdLast3Months: null
    }
  ]
})
assert.strictEqual(
  cleanProfile.maxDpdLast3Months,
  0,
  'bureau history with no in-window delinquency must read as 0, not missing'
)

// --- 3. Month buckets must align to months, not to token positions -----------

const recentlyDelinquentTradeline = {
  'ACCT-TYPE': 'CONSUMER LOAN',
  'ACCOUNT-STATUS': 'Active',
  'REPORTED-DT': '31-07-2026',
  HISTORY: [
    {
      NAME: 'COMBINED-PAYMENT-HISTORY',
      DATES: 'Jul:2026|Jun:2026|May:2026|Apr:2026|',
      VALUES: '000/STD|015/STD|120/SUB|090/STD|'
    }
  ]
}

const recentSignals = extractRecentDpdSignals(
  recentlyDelinquentTradeline,
  parseNumberLike,
  new Date('2026-08-17T00:00:00Z')
)
assert.strictEqual(
  recentSignals.maxDpdLast3Months,
  15,
  'only Jul/Jun 2026 are inside the window, so May 2026 (120) must be ignored'
)
assert.strictEqual(
  recentSignals.dpdSource,
  'HISTORY:COMBINED-PAYMENT-HISTORY',
  'dpd source must name the payment-history bucket it came from'
)

// Undated history falls back to walking back from the reported date.
const undatedHistoryTradeline = {
  'REPORTED-DT': '31-07-2026',
  HISTORY: [
    {
      NAME: 'COMBINED-PAYMENT-HISTORY',
      VALUES: '000/STD|008/STD|400/STD|'
    }
  ]
}
assert.strictEqual(
  extractRecentDpdSignals(
    undatedHistoryTradeline,
    parseNumberLike,
    new Date('2026-08-17T00:00:00Z')
  ).maxDpdLast3Months,
  8,
  'undated buckets anchor to the reported month and still respect the window'
)

// --- 3b. Only live accounts carry DPD ----------------------------------------

const dpdOf = (tradelines) => deriveCrifUnderwritingSignals({
  creditScore: 700,
  accountSummary: null,
  normalizedTradelines: tradelines
}).maxDpdLast3Months

const activeTradeline = (dpd) => ({
  typeText: 'personal loan',
  accountStatus: 'active',
  isClosed: false,
  dpdSource: 'HISTORY',
  maxDpdLast3Months: dpd
})
const closedTradeline = (dpd) => ({
  typeText: 'personal loan',
  accountStatus: 'closed',
  isClosed: true,
  dpdSource: 'HISTORY',
  maxDpdLast3Months: dpd
})

assert.strictEqual(
  dpdOf([closedTradeline(90), activeTradeline(0)]),
  0,
  'a closed account cannot be delinquent today, however late it ran before closing'
)
assert.strictEqual(
  dpdOf([closedTradeline(90)]),
  0,
  'a profile of only closed accounts carries no current delinquency'
)
assert.strictEqual(
  dpdOf([activeTradeline(45), closedTradeline(90)]),
  45,
  'the worst live account sets the figure, not the worse closed one'
)

// --- 4. PR_005 threshold: over 10 declines, 10 or under passes ---------------

const baseSnapshot = {
  cibilScore: 694,
  monthlySalary: 38970,
  incomeValidationStatus: 'AA_SALARY_VERIFIED',
  recentPersonalLoanAmountLast3Months: 25000,
  totalBorrowingLast24Months: 60000,
  overdueAmountLast3Months: 0,
  overdueAmountLast6Months: 0,
  writeOffLast3Months: 0,
  defaultLast3Months: 0,
  settlementLast3Months: 0,
  aaBounceCountLast1Month: 0,
  aaBounceCountLast3Months: 0
}

const declined = evaluateFinncubeV2({ ...baseSnapshot, maxDpdLast3Months: 11 })
assert.strictEqual(declined.decisionStatus, 'DECLINED', 'DPD 11 must decline')
assert.strictEqual(declined.ruleCode, 'PR_005', 'DPD 11 must fail on PR_005')

const atLimit = evaluateFinncubeV2({ ...baseSnapshot, maxDpdLast3Months: 10 })
assert.notStrictEqual(atLimit.ruleCode, 'PR_005', 'DPD 10 must not fail PR_005')

const clean = evaluateFinncubeV2({ ...baseSnapshot, maxDpdLast3Months: 0 })
assert.notStrictEqual(clean.ruleCode, 'PR_005', 'DPD 0 must not fail PR_005')

// --- 5. Tradeline dates must be read from the real CRIF field names ----------

// Dates are built relative to today so the window assertions stay stable.
const daysAgo = (days) => {
  const date = new Date()
  date.setUTCDate(date.getUTCDate() - days)
  const pad = (value) => String(value).padStart(2, '0')
  return `${pad(date.getUTCDate())}-${pad(date.getUTCMonth() + 1)}-${date.getUTCFullYear()}`
}

const liveRecentPersonalLoan = normalizeTradeline({
  'ACCT-TYPE': 'PERSONAL LOAN',
  'ACCOUNT-STATUS': 'Active',
  'DISBURSED-AMT': 50000,
  'DISBURSED-DT': daysAgo(60),
  'REPORTED-DT': daysAgo(10)
}, parseNumberLike)

assert.ok(liveRecentPersonalLoan.disbursedDate, 'DISBURSED-DT must be parsed into disbursedDate')
assert.strictEqual(liveRecentPersonalLoan.isClosed, false, 'an active loan must not read as closed')

const oldClosedPersonalLoan = normalizeTradeline({
  'ACCT-TYPE': 'PERSONAL LOAN',
  'ACCOUNT-STATUS': 'Closed',
  'DISBURSED-AMT': 90000,
  'DISBURSED-DT': daysAgo(1100),
  'CLOSED-DT': daysAgo(900)
}, parseNumberLike)

assert.ok(oldClosedPersonalLoan.closedDate, 'CLOSED-DT must be parsed into closedDate')
assert.strictEqual(oldClosedPersonalLoan.isClosed, true, 'a closed loan must read as closed')

// --- 6. PR_001 counts live loans, not just closed payday-style ones ----------

const loanSignals = deriveCrifUnderwritingSignals({
  creditScore: 694,
  accountSummary: null,
  normalizedTradelines: [liveRecentPersonalLoan, oldClosedPersonalLoan]
})

assert.strictEqual(
  loanSignals.recentPersonalLoanAmountLast3Months,
  50000,
  'a live personal loan disbursed inside the window must satisfy PR_001'
)
assert.strictEqual(
  loanSignals.totalBorrowingLast24Months,
  50000,
  'only the loan with an event date inside 24 months may be summed'
)

const staleOnlySignals = deriveCrifUnderwritingSignals({
  creditScore: 694,
  accountSummary: null,
  normalizedTradelines: [oldClosedPersonalLoan]
})
assert.strictEqual(
  staleOnlySignals.recentPersonalLoanAmountLast3Months,
  null,
  'a personal loan closed years ago must not satisfy PR_001'
)

console.log(JSON.stringify({
  ok: true,
  repaymentTenureNotDpd: derived.maxDpdLast3Months,
  staleClosedAccountDpd: staleSignals.maxDpdLast3Months,
  sameAccountWhenRecent: inWindowSignals.maxDpdLast3Months,
  inWindowDpd: recentSignals.maxDpdLast3Months,
  declinedAt11: declined.ruleCode,
  approvedAt10: atLimit.decisionStatus,
  recentPersonalLoanFromLiveLoan: loanSignals.recentPersonalLoanAmountLast3Months,
  borrowing24m: loanSignals.totalBorrowingLast24Months
}, null, 2))

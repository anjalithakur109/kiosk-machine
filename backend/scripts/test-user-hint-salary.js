const assert = require('assert')
const {
  MAX_SALARY_LOOKBACK_MONTHS,
  buildMonthlySalaryBreakdown,
  medianMonthlySalary
} = require('../businessRules/salaryRuleEngine')

assert.strictEqual(MAX_SALARY_LOOKBACK_MONTHS, 6, 'salary lookback is a 6-month window')

const referenceDate = new Date('2026-08-18T00:00:00Z')

// Real employer credits for the applicant whose declared band was 25K-40K.
// Amounts are the `NEFT Cr-...PAYTM SERVICES` credits from their AA data.
const employerCredits = [
  { transactionDate: '2026-08-06 16:32:50', amount: 16568 },
  { transactionDate: '2026-06-30 13:03:23', amount: 23748 },
  { transactionDate: '2026-06-22 10:00:00', amount: 1000 },
  { transactionDate: '2026-05-30 10:00:00', amount: 5216 },
  { transactionDate: '2026-04-30 10:00:00', amount: 9831 },
  // Older than the window — a job or a good month long past must not count as income now.
  { transactionDate: '2026-03-31 10:00:00', amount: 12420 },
  { transactionDate: '2026-02-27 17:04:45', amount: 22946 },
  { transactionDate: '2025-11-29 09:31:39', amount: 25486 }
]

const breakdown = buildMonthlySalaryBreakdown(employerCredits, referenceDate)

assert.strictEqual(breakdown.length, 6, 'breakdown covers exactly the lookback window')
assert.deepStrictEqual(
  breakdown.map((item) => item.month),
  ['2026-08', '2026-07', '2026-06', '2026-05', '2026-04', '2026-03'],
  'months run newest first across the window'
)

// A month with no employer credit is evidence, not missing data.
const july = breakdown.find((item) => item.month === '2026-07')
assert.strictEqual(july.total, 0, 'July paid nothing and must be carried as zero')
assert.strictEqual(july.hasCredit, false, 'July must not read as a month with income')

// Credits inside one month are summed, not treated as separate salaries.
assert.strictEqual(
  breakdown.find((item) => item.month === '2026-06').total,
  24748,
  'two June credits sum into one monthly total'
)

// Nothing outside the window leaks in.
assert.ok(
  !breakdown.some((item) => ['2026-02', '2025-11'].includes(item.month)),
  'months beyond the lookback are excluded entirely'
)

assert.strictEqual(
  medianMonthlySalary(breakdown),
  11125.5,
  'median of the six monthly totals, so one strong month cannot carry the figure'
)

// The old derivation averaged the top three individual credits regardless of date,
// which is what produced 21087.33 for this applicant.
const legacyTop3 = Number(((16568 + 23748 + 22946) / 3).toFixed(2))
assert.strictEqual(legacyTop3, 21087.33, 'reproduces the figure the old method produced')
assert.ok(
  medianMonthlySalary(breakdown) < legacyTop3,
  'the corrected figure must not inherit the old upward bias'
)

// A steady earner is unaffected by the change.
const steadyBreakdown = buildMonthlySalaryBreakdown([
  { transactionDate: '2026-08-01 10:00:00', amount: 42000 },
  { transactionDate: '2026-07-01 10:00:00', amount: 42000 },
  { transactionDate: '2026-06-01 10:00:00', amount: 42000 },
  { transactionDate: '2026-05-01 10:00:00', amount: 42000 },
  { transactionDate: '2026-04-01 10:00:00', amount: 42000 }
], referenceDate)
assert.strictEqual(medianMonthlySalary(steadyBreakdown), 42000, 'a stable salary reads unchanged')

// No credits at all in the window means no income signal, not a zero salary to act on.
const emptyBreakdown = buildMonthlySalaryBreakdown([
  { transactionDate: '2025-01-01 10:00:00', amount: 50000 }
], referenceDate)
assert.strictEqual(medianMonthlySalary(emptyBreakdown), 0, 'all-stale credits leave every month at zero')

console.log(JSON.stringify({
  ok: true,
  lookbackMonths: MAX_SALARY_LOOKBACK_MONTHS,
  breakdown,
  median: medianMonthlySalary(breakdown),
  legacyTop3Average: legacyTop3
}, null, 2))

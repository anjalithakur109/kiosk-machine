'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { parseCrifDate, extractRawTradelines, derivePaydayRepaymentSignals } = require('../services/paydaySignals')

const NOW = new Date(Date.UTC(2026, 10, 6)) // 6 Nov 2026
const fmt = (date) => `${String(date.getUTCDate()).padStart(2, '0')}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${date.getUTCFullYear()}`
const daysAgo = (days) => new Date(NOW.getTime() - days * 86400000)

// A closed small personal loan: opened `openedDaysAgo`, closed `tenure` days later.
const closedLoan = ({ amount = 10000, openedDaysAgo = 60, tenure = 20, values = '000/STD|', extra = {} } = {}) => ({
  'ACCT-TYPE': 'Personal Loan',
  'ACCOUNT-STATUS': 'Closed',
  'DISBURSED-AMT': String(amount),
  'DISBURSED-DT': fmt(daysAgo(openedDaysAgo)),
  'CLOSED-DT': fmt(daysAgo(openedDaysAgo - tenure)),
  'WRITTEN-OFF-SETTLED-STATUS': '',
  'SUIT-FILED-WILFUL-DEFAULT-STATUS': 'No Suit filed',
  'WRITE-OFF-AMT': '0',
  'SETTLEMENT-AMT': '0',
  HISTORY: [{ NAME: 'COMBINED-PAYMENT-HISTORY', DATES: 'Oct:2026|', VALUES: values }],
  ...extra
})

test('dd-mm-yyyy dates are read day-first, including days of 12 or less', () => {
  assert.equal(parseCrifDate('05-10-2026').toISOString().slice(0, 10), '2026-10-05') // new Date('05-10-2026') gives May 9th
  assert.equal(parseCrifDate('12-03-2026').toISOString().slice(0, 10), '2026-03-12')
  assert.equal(parseCrifDate('24-09-2026').toISOString().slice(0, 10), '2026-09-24')
  assert.equal(parseCrifDate('2026-10-05').toISOString().slice(0, 10), '2026-10-05')
  assert.equal(parseCrifDate('31-02-2026'), null)
  assert.equal(parseCrifDate(''), null)
})

test('no raw tradelines means every signal is null, not zero', () => {
  const signals = derivePaydayRepaymentSignals(undefined)
  assert.equal(signals.paydayCleanRepaidCount, null)
  assert.equal(signals.activeSmallLoansCount, null)
  assert.equal(extractRawTradelines('not json'), null)
  assert.equal(extractRawTradelines({}), null)
})

test('counts clean, late and recent-late payday loans, and active small loans', () => {
  const tradelines = [
    closedLoan({ openedDaysAgo: 100 }), // clean
    closedLoan({ openedDaysAgo: 80, amount: 20000 }), // clean
    closedLoan({ openedDaysAgo: 400, values: '000/STD|015/STD|' }), // late, but long ago
    closedLoan({ openedDaysAgo: 40, values: '000/STD|010/STD|' }), // late and recent
    closedLoan({ openedDaysAgo: 90, tenure: 120 }), // too slow to be a payday loan
    closedLoan({ openedDaysAgo: 30, amount: 90000 }), // too large
    closedLoan({ openedDaysAgo: 30, extra: { 'ACCT-TYPE': 'Gold Loan' } }), // not personal
    closedLoan({ openedDaysAgo: 30, values: '' }), // no month record: cannot tell
    closedLoan({ openedDaysAgo: 30, extra: { 'WRITTEN-OFF-SETTLED-STATUS': 'Settled' } }), // troubled
    { ...closedLoan(), 'ACCOUNT-STATUS': 'Active', 'CLOSED-DT': '' } // active small
  ]
  const signals = derivePaydayRepaymentSignals(tradelines, {}, NOW)
  assert.equal(signals.paydayCleanRepaidCount, 2)
  assert.equal(signals.paydayLateCount, 3) // two late + the settled one
  assert.equal(signals.paydayRecentLateCount, 2) // the 40-day-old late loan and the settled one
  assert.equal(signals.activeSmallLoansCount, 1)
  assert.equal(signals.paydayMaxCleanTicket, 20000)
  assert.equal(signals.paydayCleanRate, 0.4)
})

test('"No Suit filed" is not a flag, but a real suit-filed status is', () => {
  const clean = derivePaydayRepaymentSignals([closedLoan()], {}, NOW)
  assert.equal(clean.paydayCleanRepaidCount, 1)
  const suit = derivePaydayRepaymentSignals([closedLoan({ extra: { 'SUIT-FILED-WILFUL-DEFAULT-STATUS': 'Suit Filed' } })], {}, NOW)
  assert.equal(suit.paydayCleanRepaidCount, 0)
  assert.equal(suit.paydayLateCount, 1)
})

test('loans closed outside the window are ignored', () => {
  const old = derivePaydayRepaymentSignals([closedLoan({ openedDaysAgo: 900 })], {}, NOW)
  assert.equal(old.paydayClosedCount, 0)
  assert.equal(old.paydayCleanRepaidCount, 0)
})

test('relaxed salary estimate needs 3 recent clean loans but no 45-day gaps between them', () => {
  // Five loans in six weeks (a "churner"): the live heuristic needs 45 days between loans and returns nothing.
  const churner = [10, 20, 30, 40, 50].map((openedDaysAgo) => closedLoan({ openedDaysAgo, amount: 12000 }))
  assert.equal(derivePaydayRepaymentSignals(churner, {}, NOW).paydayEstimatedSalaryRelaxed, 30000) // 12,000 / 0.4
  assert.equal(derivePaydayRepaymentSignals(churner.slice(0, 2), {}, NOW).paydayEstimatedSalaryRelaxed, null)
  // Uses the median, so one outsized ticket does not move the estimate.
  const skewed = [10, 20, 30, 40, 50].map((openedDaysAgo, index) => closedLoan({ openedDaysAgo, amount: index === 0 ? 50000 : 10000 }))
  assert.equal(derivePaydayRepaymentSignals(skewed, {}, NOW).paydayEstimatedSalaryRelaxed, 25000)
})

'use strict'

// Repayment record of the small, short "payday" loans on a CRIF bureau file.
//
// Works on the RAW CRIF tradelines (CIR-REPORT-FILE.REPORT-DATA.STANDARD-DATA.TRADELINES), not on the
// normalized ones, for two reasons: the month-by-month payment history only exists in the raw
// tradeline, and crifService.normalizeCrifDate reads dd-mm-yyyy dates with a day of 12 or less as
// mm-dd-yyyy (05-10-2026 becomes 2026-05-09). Dates are parsed here with the dd-mm-yyyy format first.

const DEFAULT_POLICY = {
  maxTicket: 50000, // a "payday" loan is a personal loan sanctioned for no more than this
  maxTenureDays: 45, // and closed within this many days of disbursal
  windowMonths: 24, // only loans closed inside this window count
  recentLateMonths: 6, // a late repayment this recent blocks a step-up
  relaxedSalaryLoans: 5, // the relaxed salary estimate looks at this many of the newest clean loans
  relaxedSalaryMinLoans: 3,
  relaxedSalaryWindowMonths: 6,
  salaryToTicketRatio: 0.4 // same assumption as the live heuristic: a payday ticket is ~40% of salary
}

const DAY_MS = 86400000

function toNumber(value) {
  if (value === null || value === undefined || value === '') return null
  const parsed = Number(String(value).replace(/[^\d.-]/g, ''))
  return Number.isFinite(parsed) ? parsed : null
}

// dd-mm-yyyy first (what CRIF ships), then ISO. Returns a UTC Date or null.
function parseCrifDate(value) {
  const raw = String(value ?? '').trim()
  if (!raw) return null
  const dashed = raw.match(/^(\d{1,2})-(\d{1,2})-(\d{4})$/)
  if (dashed) {
    const date = new Date(Date.UTC(Number(dashed[3]), Number(dashed[2]) - 1, Number(dashed[1])))
    return date.getUTCDate() === Number(dashed[1]) ? date : null
  }
  const iso = raw.match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (iso) {
    const date = new Date(Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3])))
    return Number.isNaN(date.getTime()) ? null : date
  }
  return null
}

const monthsBetween = (earlier, later) => (earlier && later ? (later.getTime() - earlier.getTime()) / (DAY_MS * 30.4) : null)

// Accepts the stored response_payload (JSON string or object) and returns the raw tradelines, or null.
function extractRawTradelines(responsePayload) {
  let payload = responsePayload
  if (typeof payload === 'string') {
    try { payload = JSON.parse(payload) } catch (_error) { return null }
  }
  const tradelines = payload?.['CIR-REPORT-FILE']?.['REPORT-DATA']?.['STANDARD-DATA']?.TRADELINES
  return Array.isArray(tradelines) ? tradelines : null
}

// Worst DPD across the months of the tradeline's combined payment history, or null when it has none.
function worstDpdInHistory(tradeline) {
  const histories = Array.isArray(tradeline?.HISTORY) ? tradeline.HISTORY : []
  const history = histories.find((entry) => /COMBINED-PAYMENT-HISTORY/i.test(String(entry?.NAME || ''))) || histories[0]
  const values = String(history?.VALUES || '').split('|').filter(Boolean)
  const dpds = values.map((value) => {
    const match = value.match(/^(\d{1,3})/)
    return match ? Number(match[1]) : null
  }).filter((dpd) => dpd !== null)
  return dpds.length ? Math.max(...dpds) : null
}

const BAD_STATUS = /written|loss|settle|restructur|doubt|sub-?standard/i

function isTroubledAccount(tradeline, statusText) {
  const writtenOffSettled = String(tradeline?.['WRITTEN-OFF-SETTLED-STATUS'] ?? '')
  const suitFiled = String(tradeline?.['SUIT-FILED-WILFUL-DEFAULT-STATUS'] ?? '').trim()
  return BAD_STATUS.test(`${statusText} ${writtenOffSettled}`)
    // "No Suit filed" is the normal value; anything else is a flag.
    || (suitFiled !== '' && !/^no\s+suit/i.test(suitFiled))
    || (toNumber(tradeline?.['WRITE-OFF-AMT']) || 0) > 0
    || (toNumber(tradeline?.['SETTLEMENT-AMT']) || 0) > 0
}

function median(values) {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

const EMPTY = Object.freeze({
  paydayClosedCount: null,
  paydayCleanRepaidCount: null,
  paydayLateCount: null,
  paydayRecentLateCount: null,
  paydayCleanRate: null,
  paydayMaxCleanTicket: null,
  paydayMedianCleanTicket: null,
  activeSmallLoansCount: null,
  paydayEstimatedSalaryRelaxed: null
})

function derivePaydayRepaymentSignals(rawTradelines, policyOverrides = {}, now = new Date()) {
  if (!Array.isArray(rawTradelines)) return { ...EMPTY }
  const policy = { ...DEFAULT_POLICY, ...policyOverrides }

  let late = 0
  let recentLate = 0
  let closedCount = 0
  let activeSmall = 0
  const clean = []

  for (const tradeline of rawTradelines) {
    const type = String(tradeline?.['ACCT-TYPE'] ?? '').toLowerCase()
    const amount = toNumber(tradeline?.['DISBURSED-AMT'] ?? tradeline?.['CREDIT-LIMIT'])
    if (!type.includes('personal') || amount === null || amount <= 0 || amount > policy.maxTicket) continue

    const statusText = String(tradeline?.['ACCOUNT-STATUS'] ?? '').toLowerCase()
    const openedAt = parseCrifDate(tradeline?.['DISBURSED-DT'])
    const closedAt = parseCrifDate(tradeline?.['CLOSED-DT'] ?? tradeline?.['CLOSED-DATE'])
    const closed = statusText.includes('closed') || Boolean(closedAt)
    if (!closed) { activeSmall += 1; continue }

    const tenureDays = openedAt && closedAt ? Math.round((closedAt.getTime() - openedAt.getTime()) / DAY_MS) : null
    if (tenureDays === null || tenureDays < 0 || tenureDays > policy.maxTenureDays) continue
    if (monthsBetween(closedAt, now) > policy.windowMonths) continue
    closedCount += 1

    const worstDpd = worstDpdInHistory(tradeline)
    if (worstDpd === null) continue // no month-by-month record: cannot tell if it was on time
    if (!isTroubledAccount(tradeline, statusText) && worstDpd === 0) {
      clean.push({ amount, openedAt, closedAt })
    } else {
      late += 1
      if (monthsBetween(closedAt, now) <= policy.recentLateMonths) recentLate += 1
    }
  }

  const verifiable = clean.length + late
  const relaxedPool = clean
    .filter((loan) => monthsBetween(loan.closedAt, now) <= policy.relaxedSalaryWindowMonths)
    .sort((a, b) => (b.openedAt?.getTime() ?? 0) - (a.openedAt?.getTime() ?? 0))
    .slice(0, policy.relaxedSalaryLoans)
  const relaxedTicket = relaxedPool.length >= policy.relaxedSalaryMinLoans ? median(relaxedPool.map((loan) => loan.amount)) : null

  return {
    paydayClosedCount: closedCount,
    paydayCleanRepaidCount: clean.length,
    paydayLateCount: late,
    paydayRecentLateCount: recentLate,
    paydayCleanRate: verifiable ? Number((clean.length / verifiable).toFixed(4)) : null,
    paydayMaxCleanTicket: clean.length ? Math.max(...clean.map((loan) => loan.amount)) : null,
    paydayMedianCleanTicket: clean.length ? median(clean.map((loan) => loan.amount)) : null,
    activeSmallLoansCount: activeSmall,
    paydayEstimatedSalaryRelaxed: relaxedTicket === null ? null : Number((relaxedTicket / policy.salaryToTicketRatio).toFixed(2))
  }
}

module.exports = {
  DEFAULT_PAYDAY_POLICY: DEFAULT_POLICY,
  parseCrifDate,
  extractRawTradelines,
  worstDpdInHistory,
  derivePaydayRepaymentSignals
}

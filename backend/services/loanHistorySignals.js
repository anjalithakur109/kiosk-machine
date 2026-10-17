// Repayment history of a customer's earlier Finncube loans, as the BRE v3 exposure ladder
// reads it: how many loans closed on time (each one raises the ticket cap), how many closed
// late (no step-up), and whether any loan ran 30+ days past due in the last 6 months (hard
// decline, rule PRIOR_LOAN_DPD_30).
//
// loan_journeys.repayment_date is stored as DD-MM-YYYY text, so the due date is parsed here
// and falls back to disbursed_at + tenure when the text is unusable.

const DAY_MS = 24 * 60 * 60 * 1000
const ON_TIME_GRACE_DAYS = 3
const DPD_30_LOOKBACK_MONTHS = 6
const CLOSED_PAYMENT_STATUSES = new Set(['PAID', 'OVERPAID', 'CLOSED'])

function parseDateOnly(value) {
  if (value === null || typeof value === 'undefined' || value === '') return null
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()))
  }
  const text = String(value).trim()
  let match = text.match(/^(\d{2})-(\d{2})-(\d{4})$/) || text.match(/^(\d{2})\/(\d{2})\/(\d{4})$/)
  if (match) {
    const date = new Date(Date.UTC(Number(match[3]), Number(match[2]) - 1, Number(match[1])))
    return Number.isNaN(date.getTime()) ? null : date
  }
  match = text.match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (match) {
    const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])))
    return Number.isNaN(date.getTime()) ? null : date
  }
  const parsed = new Date(text)
  return Number.isNaN(parsed.getTime()) ? null : new Date(Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth(), parsed.getUTCDate()))
}

function daysBetween(later, earlier) {
  return Math.round((later.getTime() - earlier.getTime()) / DAY_MS)
}

function resolveDueDate(row) {
  const disbursedOn = parseDateOnly(row.disbursed_at)
  const storedDue = parseDateOnly(row.repayment_date)
  if (storedDue && (!disbursedOn || storedDue > disbursedOn)) return storedDue
  if (!disbursedOn) return null
  const tenureDays = Number(row.selected_tenure_days) || Number(row.tenure_days) || 45
  return new Date(disbursedOn.getTime() + tenureDays * DAY_MS)
}

function classifyLoan(row, now) {
  const dueOn = resolveDueDate(row)
  if (!dueOn) return null
  const paymentStatus = String(row.payment_status || '').trim().toUpperCase()
  const closedOn = parseDateOnly(row.closed_at) || (CLOSED_PAYMENT_STATUSES.has(paymentStatus) ? parseDateOnly(row.last_payment_at) : null)
  const isClosed = Boolean(row.closed_at) || CLOSED_PAYMENT_STATUSES.has(paymentStatus)

  if (isClosed) {
    const settledOn = closedOn || dueOn
    const daysLate = daysBetween(settledOn, dueOn)
    return {
      state: daysLate <= ON_TIME_GRACE_DAYS ? 'CLOSED_ON_TIME' : 'CLOSED_LATE',
      daysLate: Math.max(0, daysLate),
      settledOn,
      dueOn
    }
  }

  const daysPastDue = daysBetween(now, dueOn)
  return {
    state: daysPastDue <= 0 ? 'OPEN_NOT_DUE' : 'OPEN_PAST_DUE',
    daysLate: Math.max(0, daysPastDue),
    settledOn: null,
    dueOn
  }
}

// Pure: rows from loan_journeys (disbursed loans only) -> snapshot fields.
function buildLoanHistorySignals(rows = [], now = new Date()) {
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
  const lookbackStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - DPD_30_LOOKBACK_MONTHS, now.getUTCDate()))
  let closedOnTime = 0
  let closedLate = 0
  let openLoans = 0
  let dpd30PlusLast6Months = 0

  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || !row.disbursed_at) continue
    const outcome = classifyLoan(row, today)
    if (!outcome) continue
    if (outcome.state === 'CLOSED_ON_TIME') closedOnTime += 1
    if (outcome.state === 'CLOSED_LATE') closedLate += 1
    if (outcome.state === 'OPEN_NOT_DUE' || outcome.state === 'OPEN_PAST_DUE') openLoans += 1
    const ranPast30 = outcome.daysLate > 30
    // A late closure counts against the customer only while its closure date is inside the
    // lookback; an open loan that is 30+ days past due always counts.
    const inLookback = outcome.state === 'OPEN_PAST_DUE' || (outcome.settledOn && outcome.settledOn >= lookbackStart)
    if (ranPast30 && inLookback) dpd30PlusLast6Months += 1
  }

  return {
    priorLoansDisbursed: closedOnTime + closedLate + openLoans,
    priorLoansClosedOnTime: closedOnTime,
    priorLoansClosedLate: closedLate,
    priorLoanDpd30PlusLast6Months: dpd30PlusLast6Months,
    hasOpenLoan: openLoans > 0
  }
}

async function getCustomerLoanHistorySignals({ db, userId = null, mobileNumber = null, now = new Date() } = {}) {
  const normalizedMobile = String(mobileNumber || '').trim()
  const numericUserId = Number.isFinite(Number(userId)) && Number(userId) > 0 ? Number(userId) : null
  if (!db || (!normalizedMobile && numericUserId === null)) return buildLoanHistorySignals([], now)

  const clauses = []
  const params = []
  if (numericUserId !== null) { clauses.push('user_id = ?'); params.push(numericUserId) }
  if (normalizedMobile) { clauses.push('mobile_number = ?'); params.push(normalizedMobile) }

  const rows = await db.query(
    `SELECT id, disbursed_at, repayment_date, tenure_days, selected_tenure_days, closed_at, last_payment_at, payment_status
     FROM loan_journeys
     WHERE disbursed_at IS NOT NULL AND (${clauses.join(' OR ')})
     ORDER BY disbursed_at ASC`,
    params
  )
  const resultRows = Array.isArray(rows) && Array.isArray(rows[0]) ? rows[0] : rows
  return buildLoanHistorySignals(resultRows, now)
}

module.exports = {
  ON_TIME_GRACE_DAYS,
  DPD_30_LOOKBACK_MONTHS,
  parseDateOnly,
  resolveDueDate,
  classifyLoan,
  buildLoanHistorySignals,
  getCustomerLoanHistorySignals
}

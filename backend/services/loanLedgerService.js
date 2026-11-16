/**
 * Loan ledger synchronization helpers.
 *
 * Purpose:
 * - keep repayment totals, payment status, and collection cases in sync
 * - recompute derived values from the canonical loan and payment records
 * - allow routes to refresh one loan or a batch of active loans consistently
 */

// Reducing-balance, payment-date-aware interest accrual. Walks each successful payment in
// chronological order: whatever interest had accrued on the principal outstanding *as of that
// payment's date* is deducted first (capped at the payment amount), and the remainder reduces
// principal, so interest for every day after that accrues only on the new, smaller principal.
// This replaces the old flat "sanctioned_amount + total_interest_charge is always fully due"
// assumption, which incorrectly left a loan showing a small "due" balance forever whenever a
// customer repaid before the full tenure's interest had actually accrued (e.g. a same-day payoff).
function computeReducingBalanceOutstanding({
  principal,
  ratePercent,
  tenureDays,
  disbursedAt,
  dueAt = null,
  penaltyRatePerDay = 0,
  paymentEvents = [],
  asOfAt = new Date()
}) {
  const toNum = (value) => {
    const n = Number(value)
    return Number.isFinite(n) ? n : 0
  }
  const principalAmt = toNum(principal)
  const dailyRatePercent = toNum(ratePercent) / 100
  const tenureDaysNum = toNum(tenureDays)
  const penaltyRate = Math.max(0, toNum(penaltyRatePerDay))
  const totalInterest = (principalAmt > 0 && dailyRatePercent > 0 && tenureDaysNum > 0)
    ? Number((principalAmt * dailyRatePercent * tenureDaysNum).toFixed(2))
    : 0
  const toDate = (value) => {
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value
    const parsed = new Date(value)
    return Number.isNaN(parsed.getTime()) ? null : parsed
  }
  const disbursalDate = toDate(disbursedAt)
  const asOfDate = toDate(asOfAt) || new Date()
  const dueDate = toDate(dueAt)
  const toIstDayStartMs = (date) => {
    const ist = new Date(date.getTime() + (330 * 60000))
    return Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate())
  }

  const events = (paymentEvents || [])
    .map((event) => ({ at: toDate(event?.at), amount: Math.max(0, toNum(event?.amount)) }))
    .filter((event) => event.at && event.amount > 0)
    .sort((a, b) => a.at.getTime() - b.at.getTime())
  const totalEventAmount = events.reduce((sum, event) => sum + event.amount, 0)

  if (!disbursalDate || dailyRatePercent <= 0 || principalAmt <= 0) {
    const interestReceived = Math.min(totalInterest, totalEventAmount)
    const principalReceived = Math.max(0, totalEventAmount - interestReceived)
    return { totalInterest, principal: principalAmt, interestReceived, principalReceived, penaltyReceived: 0, interestAccrued: interestReceived, penaltyAccrued: 0 }
  }

  // Penalty for being past due accrues INSIDE the day-by-day walk on the principal
  // still actually outstanding at that point (runningPrincipal) — not as a flat
  // sanctionedAmount * rate * daysPastDue liability computed purely from calendar
  // dates. A loan settled on/before its due date has runningPrincipal 0 by the
  // time the due date arrives, so it never accrues penalty no matter how many
  // calendar days have since passed. Mirrors computeReducingBalanceLedger (used
  // for the customer-facing repayment breakdown) so both agree.
  const dueMs = dueDate ? toIstDayStartMs(dueDate) : null

  let runningPrincipal = principalAmt
  let cursorMs = toIstDayStartMs(disbursalDate)
  let accruedInterest = 0
  let accruedPenalty = 0
  let interestReceived = 0
  let principalReceived = 0
  let penaltyReceived = 0
  const asOfMs = toIstDayStartMs(asOfDate)

  const daysBetween = (fromMs, toMs) => Math.max(0, Math.floor((toMs - fromMs) / 86400000))
  const accrueBetween = (fromMs, toMs) => {
    if (toMs <= fromMs || runningPrincipal <= 0) return
    const interestUntilMs = dueMs != null ? Math.min(toMs, dueMs) : toMs
    const interestDays = daysBetween(fromMs, interestUntilMs)
    if (interestDays > 0) accruedInterest += runningPrincipal * dailyRatePercent * interestDays
    if (dueMs != null && penaltyRate > 0) {
      const penaltyDays = daysBetween(Math.max(fromMs, dueMs), toMs)
      if (penaltyDays > 0) accruedPenalty += runningPrincipal * penaltyRate * penaltyDays
    }
  }

  for (const event of events) {
    const eventMs = toIstDayStartMs(event.at)
    if (eventMs > asOfMs) break
    accrueBetween(cursorMs, eventMs)

    // Interest first, then principal, then penalty — mirrors the allocation
    // order in rebuildPaymentAllocationsForLoan so the collections/repayment
    // breakdown and the actual ledger allocation rows always agree.
    let usableAmount = event.amount
    const interestOwed = Math.max(0, accruedInterest - interestReceived)
    const interestPortion = Math.min(interestOwed, usableAmount)
    interestReceived += interestPortion
    usableAmount -= interestPortion

    const principalPortion = Math.min(runningPrincipal, usableAmount)
    principalReceived += principalPortion
    runningPrincipal -= principalPortion
    usableAmount -= principalPortion

    const penaltyOwed = Math.max(0, accruedPenalty - penaltyReceived)
    const penaltyPortion = Math.min(penaltyOwed, usableAmount)
    penaltyReceived += penaltyPortion
    usableAmount -= penaltyPortion

    // True overpayment beyond interest + outstanding principal + penalty owed
    // is credited as extra principal so totalPaid still reconciles.
    principalReceived += usableAmount
    cursorMs = eventMs
  }
  accrueBetween(cursorMs, asOfMs)
  accruedInterest = Math.min(totalInterest, accruedInterest)

  return {
    totalInterest: Number(totalInterest.toFixed(2)),
    principal: principalAmt,
    interestReceived: Number(interestReceived.toFixed(2)),
    principalReceived: Number(principalReceived.toFixed(2)),
    penaltyReceived: Number(penaltyReceived.toFixed(2)),
    interestAccrued: Number(accruedInterest.toFixed(2)),
    penaltyAccrued: Number(accruedPenalty.toFixed(2))
  }
}

function createLoanLedgerService({
  db,
  defaultPenalInterestRate = 0.01,
  appendLoanLedgerEntry = null
} = {}) {
  if (!db) {
    throw new Error('Database instance is required for loan ledger synchronization')
  }

  const safeNumber = (value) => Math.max(0, Number(value || 0))
  const toCleanText = (value, { maxLength = 255, upper = false, digitsOnly = false } = {}) => {
    let text = ''
    if (Buffer.isBuffer(value)) {
      text = value.toString('utf8')
    } else if (value == null) {
      text = ''
    } else {
      text = String(value)
    }
    text = text
      .replace(/\u0000/g, '')
      .replace(/[^\x20-\x7E]/g, '')
      .trim()
    if (digitsOnly) {
      text = text.replace(/\D/g, '')
    }
    if (upper) {
      text = text.toUpperCase()
    }
    if (Number.isFinite(Number(maxLength)) && Number(maxLength) > 0) {
      text = text.slice(0, Number(maxLength))
    }
    return text || null
  }
  const normalizeEmail = (value) => {
    const text = toCleanText(value, { maxLength: 255 })
    if (!text) return null
    const lower = text.toLowerCase()
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(lower) ? lower : null
  }
  const normalizePanNumber = (value) => {
    const text = toCleanText(value, { maxLength: 10, upper: true })
    if (!text) return null
    return /^[A-Z]{5}[0-9]{4}[A-Z]$/.test(text) ? text : null
  }
  const normalizeAadhaarLast4 = (value) => {
    const text = toCleanText(value, { digitsOnly: true, maxLength: 16 })
    if (!text || text.length < 4) return null
    return text.slice(-4)
  }
  const normalizeMobileNumber = (value) => {
    const text = toCleanText(value, { digitsOnly: true, maxLength: 15 })
    if (!text || text.length < 10) return null
    return text
  }
  const recordLedgerEntry = async (entry = {}) => {
    if (typeof appendLoanLedgerEntry !== 'function') return null
    try {
      return await appendLoanLedgerEntry(entry)
    } catch (error) {
      console.warn('[LOAN_LEDGER] Failed to append ledger entry', {
        loanId: String(entry?.loanId || '').trim() || null,
        entryType: String(entry?.entryType || '').trim() || null,
        error: error.message
      })
      return null
    }
  }

  const safeDateFromRepaymentDate = (value) => {
    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? null : new Date(value)
    }

    const text = String(value || '').trim()
    if (!text) return null

    const isoMatch = text.match(/^(\d{4})[-/](\d{2})[-/](\d{2})$/)
    if (isoMatch) {
      const [, year, month, day] = isoMatch
      const parsed = new Date(Number(year), Number(month) - 1, Number(day))
      return Number.isNaN(parsed.getTime()) ? null : parsed
    }

    const dmyMatch = text.match(/^(\d{2})[-/](\d{2})[-/](\d{4})$/)
    if (dmyMatch) {
      const [, day, month, year] = dmyMatch
      const parsed = new Date(Number(year), Number(month) - 1, Number(day))
      return Number.isNaN(parsed.getTime()) ? null : parsed
    }

    const direct = new Date(text)
    if (!Number.isNaN(direct.getTime())) return direct
    return null
  }

  const formatDateForDb = (value) => {
    const date = safeDateFromRepaymentDate(value)
    if (!date) return null
    const year = date.getFullYear()
    const month = String(date.getMonth() + 1).padStart(2, '0')
    const day = String(date.getDate()).padStart(2, '0')
    return `${year}-${month}-${day}`
  }

  const formatDateForDmy = (value) => {
    const date = safeDateFromRepaymentDate(value)
    if (!date) return null
    const day = String(date.getDate()).padStart(2, '0')
    const month = String(date.getMonth() + 1).padStart(2, '0')
    const year = String(date.getFullYear())
    return `${day}-${month}-${year}`
  }

  const calculateDaysPastDue = (repaymentDate) => {
    const dueDate = safeDateFromRepaymentDate(repaymentDate)
    if (!dueDate) return 0
    const today = new Date()
    today.setHours(0, 0, 0, 0)
    dueDate.setHours(0, 0, 0, 0)
    return Math.max(0, Math.floor((today.getTime() - dueDate.getTime()) / (24 * 60 * 60 * 1000)))
  }

  const buildBucketCode = (daysPastDue) => {
    if (daysPastDue >= 90) return '90+'
    if (daysPastDue >= 60) return '60+'
    if (daysPastDue >= 30) return '30+'
    if (daysPastDue > 0) return '1-29'
    return 'CURRENT'
  }

  const resolveExpectedRepaymentAmount = (loan = {}) => {
    const storedTotalRepayment = safeNumber(loan.total_repayment_amount)
    const sanctionedAmount = safeNumber(loan.sanctioned_amount)
    const totalInterestCharge = safeNumber(loan.total_interest_charge)
    return Math.max(storedTotalRepayment, sanctionedAmount + totalInterestCharge)
  }

  const ensureLoanJourneyExists = async (loanId) => {
    const normalizedLoanId = String(loanId || '').trim()
    if (!normalizedLoanId) return null

    const existingRows = await db.query(
      `SELECT loan_id
       FROM loan_journeys
       WHERE loan_id = ?
       LIMIT 1`,
      [normalizedLoanId]
    )
    if (existingRows[0]?.loan_id) return existingRows[0]

    const collectionRows = await db.query(
      `SELECT loan_id, user_id, mobile_number, customer_name, pan_number, aadhaar_last4,
              sanctioned_amount, disbursed_amount, interest_amount, due_date, disbursed_at
       FROM collection_cases
       WHERE loan_id = ?
       LIMIT 1`,
      [normalizedLoanId]
    )
    const collectionCase = collectionRows[0] || null
    if (!collectionCase) return null

    const applicationRows = await db.query(
      `SELECT user_id, loan_amount, applied_at
       FROM loan_applications
       WHERE loan_id = ?
       LIMIT 1`,
      [normalizedLoanId]
    )
    const application = applicationRows[0] || null
    const sanctionRows = await db.query(
      `SELECT generated_at
       FROM sanction_letter_documents
       WHERE loan_id = ?
       ORDER BY id DESC
       LIMIT 1`,
      [normalizedLoanId]
    )
    const sanctionDate = sanctionRows[0]?.generated_at || application?.applied_at || new Date()

    const candidateUserId = Number(collectionCase.user_id || application?.user_id)
    const userRows = Number.isFinite(candidateUserId)
      ? await db.query(
        `SELECT id, email, pan_number, full_name
         FROM users
         WHERE id = ?
         LIMIT 1`,
        [candidateUserId]
      )
      : []
    const user = userRows[0] || null
    const resolvedUserId = Number.isFinite(Number(user?.id)) ? Number(user.id) : null

    const sanctionedAmount = safeNumber(collectionCase.sanctioned_amount || application?.loan_amount)
    const disbursedAmount = safeNumber(collectionCase.disbursed_amount || sanctionedAmount)
    const interestAmount = safeNumber(collectionCase.interest_amount)
    const totalRepaymentAmount = sanctionedAmount + interestAmount
    const inferredAdminFeeTotal = Math.max(0, sanctionedAmount - disbursedAmount)
    const inferredProcessingFee = inferredAdminFeeTotal > 0 ? Math.round(inferredAdminFeeTotal / 1.18) : 0
    const inferredGst = Math.max(0, inferredAdminFeeTotal - inferredProcessingFee)

    const disbursedAt = null
    const dueDate = safeDateFromRepaymentDate(collectionCase.due_date)
    const disbursedDate = safeDateFromRepaymentDate(application?.applied_at || collectionCase.disbursed_at)
    const tenureDays = dueDate && disbursedDate
      ? Math.max(1, Math.round((dueDate.getTime() - disbursedDate.getTime()) / (24 * 60 * 60 * 1000)) + 1)
      : 30
    const repaymentDate = formatDateForDmy(dueDate)

    const normalizedMobileNumber = normalizeMobileNumber(collectionCase.mobile_number)
    const normalizedEmail = normalizeEmail(user?.email)
    const normalizedPanNumber = normalizePanNumber(collectionCase.pan_number || user?.pan_number)
    const normalizedAadhaarLast4 = normalizeAadhaarLast4(collectionCase.aadhaar_last4)
    const normalizedCustomerName = toCleanText(collectionCase.customer_name || user?.full_name, { maxLength: 255 })

    await db.execute(
      `INSERT INTO loan_journeys
       (loan_id, user_id, mobile_number, email, pan_number, aadhaar_last4, stage,
        sanctioned_amount, processing_fee, gst_amount, final_disbursement,
        customer_name, tenure_days, selected_tenure_days, total_interest_charge, total_repayment_amount,
        repayment_date, disbursed_at, payment_status, sanction_letter_sent_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())
       ON DUPLICATE KEY UPDATE
         user_id = VALUES(user_id),
         mobile_number = VALUES(mobile_number),
         email = COALESCE(VALUES(email), email),
         pan_number = COALESCE(VALUES(pan_number), pan_number),
         aadhaar_last4 = COALESCE(VALUES(aadhaar_last4), aadhaar_last4),
         stage = CASE WHEN UPPER(COALESCE(stage, '')) = 'DISBURSED' THEN stage ELSE VALUES(stage) END,
         sanctioned_amount = CASE WHEN UPPER(COALESCE(stage, '')) = 'DISBURSED' THEN sanctioned_amount ELSE VALUES(sanctioned_amount) END,
         processing_fee = CASE WHEN UPPER(COALESCE(stage, '')) = 'DISBURSED' THEN processing_fee ELSE VALUES(processing_fee) END,
         gst_amount = CASE WHEN UPPER(COALESCE(stage, '')) = 'DISBURSED' THEN gst_amount ELSE VALUES(gst_amount) END,
         final_disbursement = CASE WHEN UPPER(COALESCE(stage, '')) = 'DISBURSED' THEN final_disbursement ELSE VALUES(final_disbursement) END,
         customer_name = COALESCE(VALUES(customer_name), customer_name),
         tenure_days = CASE WHEN UPPER(COALESCE(stage, '')) = 'DISBURSED' THEN tenure_days ELSE VALUES(tenure_days) END,
         selected_tenure_days = CASE WHEN UPPER(COALESCE(stage, '')) = 'DISBURSED' THEN selected_tenure_days ELSE VALUES(selected_tenure_days) END,
         total_interest_charge = CASE WHEN UPPER(COALESCE(stage, '')) = 'DISBURSED' THEN total_interest_charge ELSE VALUES(total_interest_charge) END,
         total_repayment_amount = CASE WHEN UPPER(COALESCE(stage, '')) = 'DISBURSED' THEN total_repayment_amount ELSE VALUES(total_repayment_amount) END,
         repayment_date = CASE WHEN UPPER(COALESCE(stage, '')) = 'DISBURSED' THEN repayment_date ELSE VALUES(repayment_date) END,
         disbursed_at = COALESCE(VALUES(disbursed_at), disbursed_at),
         payment_status = VALUES(payment_status),
         sanction_letter_sent_at = COALESCE(VALUES(sanction_letter_sent_at), sanction_letter_sent_at),
         updated_at = NOW()`,
      [
        normalizedLoanId,
        resolvedUserId,
        normalizedMobileNumber,
        normalizedEmail,
        normalizedPanNumber,
        normalizedAadhaarLast4,
        'DISBURSEMENT_READY',
        sanctionedAmount,
        inferredProcessingFee,
        inferredGst,
        disbursedAmount,
        normalizedCustomerName,
        tenureDays,
        tenureDays,
        interestAmount,
        totalRepaymentAmount,
        repaymentDate,
        disbursedAt,
        'PENDING',
        sanctionDate
      ]
    )

    const repairedRows = await db.query(
      `SELECT loan_id
       FROM loan_journeys
       WHERE loan_id = ?
       LIMIT 1`,
      [normalizedLoanId]
    )
    return repairedRows[0] || null
  }

  // One row per real payment. The same PayU payment is written to the ledger by two services --
  // the admin backend as reference_type PAYMENT_TXN and this one as PAYU_TXN -- under the same
  // payment_transaction_id. Summing every SUCCESS row counted that money twice: a customer who
  // paid Rs 10,000 of Rs 17,681 showed Rs 20,000, became OVERPAID and had the loan closed with
  // the balance written off. A payment is identified by its payment_transactions row, else by its
  // reference id (whatever the reference_type), else it stands alone.
  const loadDistinctPaymentEvents = (loanId) => db.query(
    `SELECT MAX(amount) AS amount, MIN(created_at) AS created_at
     FROM loan_ledger_entries
     WHERE loan_id = ?
       AND entry_type = 'PAYMENT_EVENT'
       AND status = 'SUCCESS'
     GROUP BY COALESCE(CONCAT('txn:', payment_transaction_id), CONCAT('ref:', NULLIF(TRIM(reference_id), '')), CONCAT('entry:', id))
     ORDER BY created_at ASC`,
    [loanId]
  )

  const loadLedgerSnapshot = async (loanId) => {
    const normalizedLoanId = String(loanId || '').trim()
    if (!normalizedLoanId) return null

    const rows = await db.query(
      `SELECT
          SUM(CASE WHEN entry_type = 'PAYMENT_EVENT' AND status = 'SUCCESS' THEN amount ELSE 0 END) AS total_paid,
          MAX(CASE WHEN entry_type = 'PAYMENT_EVENT' AND status = 'SUCCESS' THEN created_at ELSE NULL END) AS last_payment_at,
          MAX(CASE WHEN entry_type = 'COLLECTION_SNAPSHOT' THEN id ELSE NULL END) AS latest_collection_entry_id,
          MAX(CASE WHEN entry_type = 'DISBURSAL' THEN id ELSE NULL END) AS latest_disbursal_entry_id
       FROM loan_ledger_entries
       WHERE loan_id = ?`,
      [normalizedLoanId]
    )

    const latestCollectionRows = await db.query(
      `SELECT id, status, amount, metadata_json, created_at
       FROM loan_ledger_entries
       WHERE loan_id = ?
         AND entry_type = 'COLLECTION_SNAPSHOT'
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
      [normalizedLoanId]
    )

    const latestPaymentRows = await db.query(
      `SELECT id, amount, metadata_json, created_at
       FROM loan_ledger_entries
       WHERE loan_id = ?
         AND entry_type = 'PAYMENT_EVENT'
         AND status = 'SUCCESS'
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
      [normalizedLoanId]
    )

    const latestDisbursalRows = await db.query(
      `SELECT id, amount, metadata_json, created_at
       FROM loan_ledger_entries
       WHERE loan_id = ?
         AND entry_type = 'DISBURSAL'
         AND status = 'SUCCESS'
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
      [normalizedLoanId]
    )

    const paymentEventRows = await loadDistinctPaymentEvents(normalizedLoanId)

    const paymentRow = rows[0] || {}
    // total_paid from the SUM above counts a doubly-recorded payment twice; use the distinct rows.
    paymentRow.total_paid = paymentEventRows.reduce((total, row) => total + (Number(row.amount) || 0), 0)
    const collectionRow = latestCollectionRows[0] || null
    const latestPaymentRow = latestPaymentRows[0] || null
    const disbursalRow = latestDisbursalRows[0] || null

    return {
      totalPaid: safeNumber(paymentRow.total_paid),
      lastPaymentAt: paymentRow.last_payment_at || null,
      lastPaymentAmount: safeNumber(latestPaymentRow?.amount),
      paymentEvents: paymentEventRows.map((row) => ({ at: row.created_at, amount: safeNumber(row.amount) })),
      latestCollection: collectionRow
        ? {
            id: collectionRow.id,
            status: collectionRow.status || null,
            amount: safeNumber(collectionRow.amount),
            metadata: (() => {
              try {
                return JSON.parse(collectionRow.metadata_json || '{}')
              } catch (_error) {
                return {}
              }
            })(),
            createdAt: collectionRow.created_at || null
          }
        : null,
      latestDisbursal: disbursalRow
        ? {
            id: disbursalRow.id,
            amount: safeNumber(disbursalRow.amount),
            metadata: (() => {
              try {
                return JSON.parse(disbursalRow.metadata_json || '{}')
              } catch (_error) {
                return {}
              }
            })(),
            createdAt: disbursalRow.created_at || null
          }
        : null
    }
  }

  const rebuildPaymentAllocationsForLoan = async (loanId) => {
    const normalizedLoanId = String(loanId || '').trim()
    if (!normalizedLoanId) return { deleted: 0, inserted: 0 }

    const loanRows = await db.query(
      `SELECT lj.loan_id, lj.user_id, lj.sanctioned_amount, lj.total_interest_charge, lj.total_repayment_amount,
              COALESCE(
                JSON_UNQUOTE(JSON_EXTRACT(cc.metadata_json, '$.lateInterestAccrued')),
                JSON_UNQUOTE(JSON_EXTRACT(cc.metadata_json, '$.penaltyAmount')),
                cc.amount,
                0
              ) AS penalty_amount
       FROM loan_journeys lj
       LEFT JOIN (
         SELECT l1.loan_id, l1.id, l1.status, l1.amount, l1.metadata_json, l1.created_at, l1.updated_at
         FROM loan_ledger_entries l1
         INNER JOIN (
           SELECT loan_id, MAX(id) AS latest_id
           FROM loan_ledger_entries
           WHERE entry_type = 'COLLECTION_SNAPSHOT'
           GROUP BY loan_id
         ) latest ON latest.loan_id = l1.loan_id AND latest.latest_id = l1.id
         WHERE l1.entry_type = 'COLLECTION_SNAPSHOT'
       ) cc ON cc.loan_id = lj.loan_id
       WHERE lj.loan_id = ?
       LIMIT 1`,
      [normalizedLoanId]
    )

    const loan = loanRows[0]
    if (!loan?.loan_id) return { deleted: 0, inserted: 0 }

    const successfulPayments = await db.query(
      `SELECT
          pt.id AS payment_transaction_id,
          lle.reference_id AS txnid,
          lle.amount
       FROM loan_ledger_entries lle
       INNER JOIN payment_transactions pt
         ON pt.txnid = lle.reference_id
        AND pt.loan_id = lle.loan_id
       WHERE lle.loan_id = ?
         AND lle.entry_type = 'PAYMENT_EVENT'
         AND lle.status = 'SUCCESS'
       ORDER BY lle.created_at ASC, lle.id ASC`,
      [normalizedLoanId]
    )

    const allocations = []
    let remainingInterest = safeNumber(loan.total_interest_charge)
    let remainingPrincipal = safeNumber(loan.sanctioned_amount)
    let remainingPenalty = safeNumber(loan.penalty_amount)

    // A payment written to the ledger by both services (PAYMENT_TXN and PAYU_TXN rows, same txnid)
    // joins to its payment_transactions row twice; allocate it once.
    const allocatedPaymentTransactionIds = new Set()
    for (const payment of successfulPayments) {
      const paymentTransactionId = Number(payment.payment_transaction_id || 0)
      if (!paymentTransactionId || allocatedPaymentTransactionIds.has(paymentTransactionId)) {
        continue
      }
      allocatedPaymentTransactionIds.add(paymentTransactionId)

      let remaining = safeNumber(payment.amount)

      const interestAllocation = Math.min(remaining, remainingInterest)
      if (interestAllocation > 0) {
        allocations.push({
          paymentLedgerEventId: payment.payment_transaction_id,
          paymentTransactionId,
          loanId: normalizedLoanId,
          allocationType: 'INTEREST',
          amount: interestAllocation,
          txnid: payment.txnid
        })
        remaining -= interestAllocation
        remainingInterest -= interestAllocation
      }

      const principalAllocation = Math.min(remaining, remainingPrincipal)
      if (principalAllocation > 0) {
        allocations.push({
          paymentLedgerEventId: payment.payment_transaction_id,
          paymentTransactionId,
          loanId: normalizedLoanId,
          allocationType: 'PRINCIPAL',
          amount: principalAllocation,
          txnid: payment.txnid
        })
        remaining -= principalAllocation
        remainingPrincipal -= principalAllocation
      }

      const penaltyAllocation = Math.min(remaining, remainingPenalty)
      if (penaltyAllocation > 0) {
        allocations.push({
          paymentLedgerEventId: payment.payment_transaction_id,
          paymentTransactionId,
          loanId: normalizedLoanId,
          allocationType: 'PENALTY',
          amount: penaltyAllocation,
          txnid: payment.txnid
        })
        remaining -= penaltyAllocation
        remainingPenalty -= penaltyAllocation
      }

      if (remaining > 0) {
        allocations.push({
          paymentLedgerEventId: payment.payment_transaction_id,
          paymentTransactionId,
          loanId: normalizedLoanId,
          allocationType: 'EXTRA',
          amount: remaining,
          txnid: payment.txnid
        })
      }
    }

    await db.execute(
      `DELETE FROM payment_allocations
       WHERE loan_id = ?`,
      [normalizedLoanId]
    )

    await db.execute(
      `DELETE FROM loan_ledger_entries
       WHERE loan_id = ?
         AND entry_type = 'PAYMENT_ALLOCATION'`,
      [normalizedLoanId]
    )

    for (const allocation of allocations) {
      await db.execute(
        `INSERT INTO payment_allocations
         (payment_transaction_id, loan_id, allocation_type, allocated_amount)
         VALUES (?, ?, ?, ?)`,
        [
          allocation.paymentTransactionId,
          allocation.loanId,
          allocation.allocationType,
          allocation.amount
        ]
    )
    }

    for (const payment of successfulPayments) {
      const paymentTransactionId = Number(payment.payment_transaction_id || 0)
      if (!paymentTransactionId) continue
      const paymentAllocations = allocations.filter((allocation) => allocation.paymentLedgerEventId === paymentTransactionId)
      for (const allocation of paymentAllocations) {
        await recordLedgerEntry({
          loanId: normalizedLoanId,
          userId: loan.user_id || null,
          entryType: 'PAYMENT_ALLOCATION',
          allocationType: allocation.allocationType,
          direction: 'CREDIT',
          amount: allocation.amount,
          referenceType: 'PAYMENT_TRANSACTION',
          referenceId: allocation.txnid || payment.txnid || String(paymentTransactionId),
          paymentTransactionId,
          status: 'SUCCESS',
          sourceTable: 'payment_allocations',
          metadata: {
            allocatedAmount: allocation.amount
          }
        })
      }
    }

    return {
      deleted: successfulPayments.length,
      inserted: allocations.length
    }
  }

  // Nothing is owed on a loan that was never disbursed and never paid, so a collection case on it is
  // a stray. It is parked the way a pre-disbursal case with a snapshot already is (WAITING_ON_CUSTOMER,
  // LEAD bucket, nothing outstanding) rather than deleted, and a reviewer's terminal status is kept.
  // The 15-minute sweep covers every loan that has a case, so a stray is parked within one pass.
  const parkStrayCollectionCase = async (loanId) => {
    const result = await db.execute(
      `UPDATE collection_cases
       SET status = 'WAITING_ON_CUSTOMER',
           bucket_code = 'LEAD',
           days_past_due = 0,
           total_outstanding = 0,
           principal_outstanding = 0,
           interest_outstanding = 0,
           charges_outstanding = 0,
           updated_at = CURRENT_TIMESTAMP
       WHERE loan_id = ?
         AND UPPER(COALESCE(status, '')) NOT IN ('WAITING_ON_CUSTOMER', 'DISCOUNT', 'CLOSED', 'RESOLVED', 'WAIVED', 'SETTLEMENT', 'SETTLED', 'WRITEOFF', 'WRITE_OFF')`,
      [loanId]
    )
    if (Number(result?.affectedRows || 0) > 0) {
      console.warn('[loan-ledger] parked a collection case on a loan that was never disbursed', { loanId })
    }
  }

  const syncLoanOperationalState = async (loanId) => {
    const normalizedLoanId = String(loanId || '').trim()
    if (!normalizedLoanId) return null

    await ensureLoanJourneyExists(normalizedLoanId)

    const rows = await db.query(
      `SELECT lj.id, lj.loan_id, lj.user_id, lj.repayment_date, lj.stage,
              lj.sanctioned_amount, lj.total_interest_charge, lj.total_repayment_amount,
              lj.processing_fee, lj.gst_amount, lj.final_disbursement, lj.tenure_days,
              lj.customer_name, lj.mobile_number, lj.pan_number, lj.aadhaar_last4, lj.disbursed_at,
              lj.payment_status AS existing_payment_status,
              lj.last_payment_at AS existing_last_payment_at,
              lj.closed_at AS existing_closed_at,
              la.application_status,
              la.interest_rate
       FROM loan_journeys lj
       LEFT JOIN loan_applications la ON la.loan_id = lj.loan_id
       WHERE lj.loan_id = ?
       LIMIT 1`,
      [normalizedLoanId]
    )

    const loan = rows[0]
    if (!loan?.loan_id) return null

    const ledgerSnapshot = await loadLedgerSnapshot(normalizedLoanId)
    const sanctionedAmount = safeNumber(loan.sanctioned_amount)
    const totalPaid = ledgerSnapshot ? safeNumber(ledgerSnapshot.totalPaid) : 0
    const repaymentDate = loan.repayment_date || null
    // Calendar days-past-due, kept for display/bucket-code purposes only. The amount
    // actually owed no longer derives from this directly (see below).
    const daysPastDue = calculateDaysPastDue(repaymentDate)

    // Reducing-balance, payment-date-aware interest AND penalty accrual (see
    // computeReducingBalanceOutstanding above) — replaces the old flat "sanctioned_amount
    // + total_interest_charge is always fully due" assumption, which left a small "due"
    // balance forever on any early/same-day repayment (interest for days that hadn't
    // happened yet was still being counted as owed).
    //
    // Penalty in particular used to be a flat sanctionedAmount * rate * daysPastDue
    // liability computed purely from calendar dates, blind to whether the loan was
    // still actually outstanding — so a loan paid off same-day, well before its due
    // date, still accrued "10 days past due" penalty from today's date and got
    // collected against that same-day payment, permanently leaving a phantom few
    // rupees "due" and payment_status stuck at PARTIAL. Penalty is now accrued inside
    // the day-by-day walk on the principal actually still outstanding, so it is zero
    // for any loan settled on or before its due date, however many calendar days have
    // since passed.
    const paymentEventRows = await loadDistinctPaymentEvents(normalizedLoanId)
    const reducingBalance = computeReducingBalanceOutstanding({
      principal: sanctionedAmount,
      ratePercent: loan.interest_rate,
      tenureDays: loan.tenure_days,
      disbursedAt: loan.disbursed_at,
      dueAt: safeDateFromRepaymentDate(repaymentDate),
      penaltyRatePerDay: safeNumber(defaultPenalInterestRate),
      paymentEvents: paymentEventRows.map((row) => ({ at: row.created_at, amount: row.amount })),
      asOfAt: new Date()
    })
    const lateInterestAccrued = reducingBalance.penaltyAccrued
    // Fall back to the DB's stored total_interest_charge when the loan has no rate on file
    // (e.g. legacy records), rather than silently treating interest as zero.
    const totalInterestCharge = reducingBalance.totalInterest > 0
      ? reducingBalance.totalInterest
      : safeNumber(loan.total_interest_charge)
    const principalDue = Math.max(0, sanctionedAmount - reducingBalance.principalReceived)
    const interestDue = Math.max(0, reducingBalance.interestAccrued - reducingBalance.interestReceived)
    const penaltyDue = Math.max(0, lateInterestAccrued - reducingBalance.penaltyReceived)
    const expectedRepaymentAmount = sanctionedAmount + totalInterestCharge
    let dueAmount = Number((principalDue + interestDue + penaltyDue).toFixed(2))
    const overpaidAmount = Math.max(0, totalPaid - (expectedRepaymentAmount + lateInterestAccrued))
    let paymentStatus = overpaidAmount > 0
      ? 'OVERPAID'
      : dueAmount > 0
        ? (totalPaid > 0 ? 'PARTIAL' : 'UNPAID')
        : 'PAID'

    const loanTotalRepaymentAmount = expectedRepaymentAmount
    const loanStage = String(loan.stage || '').trim().toUpperCase()
    const disbursalMetadata = ledgerSnapshot?.latestDisbursal?.metadata || {}
    const disbursalAmountFromLedger = safeNumber(
      ledgerSnapshot?.latestDisbursal?.amount
      || disbursalMetadata.disbursedAmount
      || disbursalMetadata.finalDisbursement
    )
    const hasSuccessfulDisbursal = disbursalAmountFromLedger > 0
    // Money left the company only if the loan's own records say so. A collection snapshot or case
    // is not proof: cases get opened on pending journeys (an older backend copy did that to 15
    // never-disbursed loans on 22 Oct 2026), and counting them here turned those leads into
    // "disbursed" loans with an outstanding balance. Same rule as the customer-app's loan ID reuse.
    const isDisbursedLoan = loanStage === 'DISBURSED'
      || Boolean(loan.disbursed_at)
      || hasSuccessfulDisbursal
      || String(loan.application_status || '').trim().toUpperCase() === 'DISBURSED'
    const shouldMaintainCollectionCase = Boolean(ledgerSnapshot?.latestCollection)
      || isDisbursedLoan
      || totalPaid > 0

    // A collection action can settle the residual through an approved discount. That settlement
    // is authoritative: do not keep the loan at PARTIAL merely because the payment event alone
    // is smaller than the contractual amount. Restrict this override to CLOSED/RESOLVED cases
    // with an auditable manual or payment-date settlement note; a terminal status by itself is
    // not sufficient, since other workflows may use one without writing off the balance.
    const collectionCaseRows = shouldMaintainCollectionCase
      ? await db.query(
        `SELECT status, notes
         FROM collection_cases
         WHERE loan_id = ?
         LIMIT 1`,
        [normalizedLoanId]
      )
      : []
    const collectionCase = collectionCaseRows[0] || null
    const collectionCaseStatus = String(collectionCase?.status || '').trim().toUpperCase()
    const collectionCaseNotes = String(collectionCase?.notes || '')
    const hasApprovedCollectionSettlement = ['CLOSED', 'RESOLVED'].includes(collectionCaseStatus)
      && (
        /Collection action by [^\n]*status=(CLOSED|RESOLVED)/i.test(collectionCaseNotes)
        || /Auto-closed from payment-date settlement\./i.test(collectionCaseNotes)
      )

    if (hasApprovedCollectionSettlement) {
      dueAmount = 0
      paymentStatus = 'PAID'
    }

    await db.execute(
      `UPDATE loan_journeys
       SET total_repayment_amount = ?,
           payment_status = ?,
           last_payment_at = ?,
           -- A loan closes with its final payment. Stamping NOW() dated the closure by whenever
           -- this sync first noticed it (and re-dated it each time the status flipped and came back):
           -- 14 of 19 closed loans carried a closure date after their last payment, up to 41 days.
           -- last_payment_at is the value just assigned above; an existing later stamp is pulled back.
           closed_at = CASE WHEN ? IN ('PAID', 'OVERPAID')
                            THEN COALESCE(LEAST(closed_at, last_payment_at), closed_at, last_payment_at, NOW())
                            ELSE NULL END,
           updated_at = CURRENT_TIMESTAMP
       WHERE loan_id = ?`,
      [
        loanTotalRepaymentAmount,
        paymentStatus,
        ledgerSnapshot?.lastPaymentAt || loan.existing_last_payment_at || null,
        paymentStatus,
        normalizedLoanId
      ]
    )

    if (shouldMaintainCollectionCase) {
      let latestCollectionStatus = collectionCaseStatus || String(ledgerSnapshot?.latestCollection?.status || '').trim().toUpperCase()
      // Undo a stray close. The status is carried forward from the last ledger snapshot, and the
      // UPDATE below never overwrites CLOSED/RESOLVED (it normally means an agent decided it), so a
      // case closed by mistake stays closed for the life of the loan and the admin's Collections
      // screen hides it -- 30 unpaid loans were hidden this way in Oct 2026, and one more was
      // closed on a payment that had been counted twice. A loan that still owes principal or
      // interest cannot be closed unless an agent closed it through the admin's Collection Action,
      // which leaves its audit line in the case notes. Penalty alone does not reopen a case: the
      // admin's payment flow resolves a loan once principal and interest are covered.
      if (isDisbursedLoan && ['CLOSED', 'RESOLVED'].includes(latestCollectionStatus) && (principalDue + interestDue) > 1) {
        const closedByAuthorizedSettlement = hasApprovedCollectionSettlement
          || /Collection action by [^\n]*status=(CLOSED|RESOLVED)/i.test(collectionCaseNotes)
        if (!closedByAuthorizedSettlement) {
          await db.execute(
            `UPDATE collection_cases SET status = 'OPEN'
             WHERE loan_id = ? AND UPPER(COALESCE(status, '')) IN ('CLOSED', 'RESOLVED')`,
            [normalizedLoanId]
          )
          console.warn('[loan-ledger] reopened a collection case that was closed while money is still owed', { loanId: normalizedLoanId, dueAmount, totalPaid, previousStatus: latestCollectionStatus })
          latestCollectionStatus = ''
        }
      }
      if (hasApprovedCollectionSettlement) {
        // Keep the collection case internally consistent with the loan closure. The generic
        // reconciliation below intentionally preserves terminal cases, so it cannot clear an
        // old residual on its own.
        await db.execute(
          `UPDATE collection_cases
           SET total_outstanding = 0,
               principal_outstanding = 0,
               interest_outstanding = 0,
               charges_outstanding = 0,
               updated_at = CURRENT_TIMESTAMP
           WHERE loan_id = ?
             AND UPPER(COALESCE(status, '')) IN ('CLOSED', 'RESOLVED')`,
          [normalizedLoanId]
        )
      }
      const collectionStatus = isDisbursedLoan
        ? ((latestCollectionStatus && latestCollectionStatus !== 'WAITING_ON_CUSTOMER')
          ? latestCollectionStatus
          : (
            dueAmount > 0
              ? 'OPEN'
              : (paymentStatus === 'OVERPAID' ? 'CLOSED' : 'RESOLVED')
          ))
        : 'WAITING_ON_CUSTOMER'
      // Use the reducing-balance walk's actual principal/interest split rather than
      // re-deriving an approximation from the combined dueAmount.
      const principalOutstanding = principalDue
      const interestOutstanding = interestDue
      const chargesOutstanding = lateInterestAccrued
      const collectionMeta = ledgerSnapshot?.latestCollection?.metadata || {}
      const collectionCustomerName = collectionMeta.customerName || loan.customer_name || null
      const collectionMobileNumber = collectionMeta.mobileNumber || loan.mobile_number || null
      const collectionPanNumber = collectionMeta.panNumber || loan.pan_number || null
      const collectionAadhaarLast4 = collectionMeta.aadhaarLast4 || loan.aadhaar_last4 || null
      const collectionDisbursedAt = collectionMeta.disbursedAt
        || loan.disbursed_at
        || ledgerSnapshot?.latestDisbursal?.createdAt
        || null
      const collectionDueDate = formatDateForDb(repaymentDate)
      const canonicalRepaymentDate = formatDateForDmy(collectionDueDate)
      const bucketCode = collectionMeta.bucketCode || buildBucketCode(daysPastDue)
      const disbursedAmount = safeNumber(
        collectionMeta.disbursedAmount
        || disbursalAmountFromLedger
        || loan.final_disbursement
        || loan.sanctioned_amount
      )

      if (ledgerSnapshot?.latestCollection) {
        // An agent (or a prior automated close) may have deliberately set the case to a terminal
        // status — discount/write-off/settlement/closed/resolved — with its own outstanding figures.
        // A later payment webhook or reconcile pass must not silently recompute and overwrite those
        // financial columns, or a manually-closed case reopens itself the next time any payment
        // event fires for the loan. Mirrors the same guard used by the collection-cases reconcile
        // job elsewhere.
        const manuallyManagedStatusList = ['DISCOUNT', 'CLOSED', 'RESOLVED', 'WAIVED', 'SETTLEMENT', 'SETTLED', 'WRITEOFF', 'WRITE_OFF']
        await db.execute(
          `UPDATE collection_cases
           SET status = CASE WHEN UPPER(COALESCE(status, '')) IN (${manuallyManagedStatusList.map(() => '?').join(', ')}) THEN status ELSE ? END,
               bucket_code = ?,
               days_past_due = ?,
               total_outstanding = CASE WHEN UPPER(COALESCE(status, '')) IN (${manuallyManagedStatusList.map(() => '?').join(', ')}) THEN total_outstanding ELSE ? END,
               principal_outstanding = CASE WHEN UPPER(COALESCE(status, '')) IN (${manuallyManagedStatusList.map(() => '?').join(', ')}) THEN principal_outstanding ELSE ? END,
               interest_outstanding = CASE WHEN UPPER(COALESCE(status, '')) IN (${manuallyManagedStatusList.map(() => '?').join(', ')}) THEN interest_outstanding ELSE ? END,
               charges_outstanding = CASE WHEN UPPER(COALESCE(status, '')) IN (${manuallyManagedStatusList.map(() => '?').join(', ')}) THEN charges_outstanding ELSE ? END,
               customer_name = COALESCE(?, customer_name),
               mobile_number = COALESCE(?, mobile_number),
               pan_number = COALESCE(?, pan_number),
               aadhaar_last4 = COALESCE(?, aadhaar_last4),
               disbursed_at = COALESCE(?, disbursed_at),
               disbursed_amount = ?,
               sanctioned_amount = ?,
               interest_amount = ?,
               penalty_amount = ?,
               due_date = COALESCE(?, due_date),
               updated_at = CURRENT_TIMESTAMP
           WHERE loan_id = ?`,
          [
            ...manuallyManagedStatusList, collectionStatus,
            isDisbursedLoan ? bucketCode : 'LEAD',
            isDisbursedLoan ? daysPastDue : 0,
            ...manuallyManagedStatusList, (isDisbursedLoan ? dueAmount : 0),
            ...manuallyManagedStatusList, (isDisbursedLoan ? principalOutstanding : 0),
            ...manuallyManagedStatusList, (isDisbursedLoan ? interestOutstanding : 0),
            ...manuallyManagedStatusList, (isDisbursedLoan ? chargesOutstanding : 0),
            collectionCustomerName,
            collectionMobileNumber,
            collectionPanNumber,
            collectionAadhaarLast4,
            collectionDisbursedAt,
            isDisbursedLoan ? disbursedAmount : 0,
            sanctionedAmount,
            isDisbursedLoan ? totalInterestCharge : 0,
            isDisbursedLoan ? lateInterestAccrued : 0,
            collectionDueDate,
            normalizedLoanId
          ]
        )
      } else {
        if (!isDisbursedLoan && totalPaid <= 0) {
          return {
            paymentStatus,
            dueAmount: 0,
            overpaidAmount,
            totalRepaymentAmount: loanTotalRepaymentAmount,
            skippedCollectionCase: true
          }
        }
        await db.execute(
          `INSERT INTO collection_cases
           (user_id, loan_id, status, bucket_code, days_past_due, total_outstanding, principal_outstanding, interest_outstanding, charges_outstanding, customer_name, mobile_number, pan_number, aadhaar_last4, disbursed_at, due_date, sanctioned_amount, disbursed_amount, interest_amount, penalty_amount, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
           ON DUPLICATE KEY UPDATE
             status = VALUES(status),
             bucket_code = VALUES(bucket_code),
             days_past_due = VALUES(days_past_due),
             total_outstanding = VALUES(total_outstanding),
             principal_outstanding = VALUES(principal_outstanding),
             interest_outstanding = VALUES(interest_outstanding),
             charges_outstanding = VALUES(charges_outstanding),
             customer_name = VALUES(customer_name),
             mobile_number = VALUES(mobile_number),
             pan_number = VALUES(pan_number),
             aadhaar_last4 = VALUES(aadhaar_last4),
             disbursed_at = VALUES(disbursed_at),
             due_date = COALESCE(VALUES(due_date), due_date),
             sanctioned_amount = VALUES(sanctioned_amount),
             disbursed_amount = VALUES(disbursed_amount),
             interest_amount = VALUES(interest_amount),
             penalty_amount = VALUES(penalty_amount),
             updated_at = CURRENT_TIMESTAMP`,
          [
            loan.user_id || null,
            normalizedLoanId,
            collectionStatus,
            bucketCode,
            daysPastDue,
            dueAmount,
            principalOutstanding,
            interestOutstanding,
            chargesOutstanding,
            collectionCustomerName,
            collectionMobileNumber,
            collectionPanNumber,
            collectionAadhaarLast4,
            collectionDisbursedAt,
            collectionDueDate,
            sanctionedAmount,
            disbursedAmount,
            totalInterestCharge,
            lateInterestAccrued
          ]
        )
      }

      await recordLedgerEntry({
        loanId: normalizedLoanId,
        userId: loan.user_id || null,
        entryType: 'COLLECTION_SNAPSHOT',
        direction: 'INFO',
        amount: dueAmount,
        referenceType: 'COLLECTION_CASE',
        referenceId: normalizedLoanId,
        status: collectionStatus,
        sourceTable: 'collection_cases',
        metadata: {
          bucketCode,
          daysPastDue,
          dueAmount,
          principalOutstanding,
          interestOutstanding,
          chargesOutstanding,
          disbursedAt: collectionDisbursedAt,
          dueDate: collectionDueDate,
          disbursedAmount,
          sanctionedAmount,
          totalInterestCharge,
          lateInterestAccrued,
          // Backward-compatible aliases for older readers.
          collectionDueDate,
          collectionStatus
        }
      })

      // Canonicalize date fields across loan_journeys from collection snapshot source.
      const currentRepaymentDbDate = formatDateForDb(loan.repayment_date)
      // Freeze repayment_date once a loan is DISBURSED.
      // For disbursed loans we only allow a one-time backfill when the field is empty.
      const shouldUpdateRepaymentDate = Boolean(canonicalRepaymentDate)
        && (
          isDisbursedLoan
            ? !currentRepaymentDbDate
            : (!currentRepaymentDbDate || currentRepaymentDbDate !== collectionDueDate)
        )
      if (collectionDisbursedAt || shouldUpdateRepaymentDate) {
        await db.execute(
          `UPDATE loan_journeys
           SET disbursed_at = COALESCE(disbursed_at, ?),
               repayment_date = CASE
                 WHEN ? THEN ?
                 ELSE repayment_date
               END,
               updated_at = CURRENT_TIMESTAMP
           WHERE loan_id = ?`,
          [
            collectionDisbursedAt,
            shouldUpdateRepaymentDate ? 1 : 0,
            canonicalRepaymentDate,
            normalizedLoanId
          ]
        )
      }
    } else {
      await parkStrayCollectionCase(normalizedLoanId)
    }

    await rebuildPaymentAllocationsForLoan(normalizedLoanId)

    return {
      loanId: normalizedLoanId,
      sanctionedAmount,
      totalInterestCharge,
      totalRepaymentAmount: loanTotalRepaymentAmount,
      totalPaid,
      dueAmount,
      overpaidAmount,
      paymentStatus
    }
  }

  const syncEligibleLoanStates = async () => {
    const rows = await db.query(
      `SELECT DISTINCT loan_id
       FROM (
         SELECT loan_id
         FROM loan_journeys
         WHERE stage IN ('SUMMARY_CONFIRMED', 'DISBURSEMENT_READY', 'DISBURSED')
            OR EXISTS (
              SELECT 1
              FROM loan_ledger_entries lle
              WHERE lle.loan_id = loan_journeys.loan_id
                AND lle.entry_type = 'PAYMENT_EVENT'
                AND lle.status = 'SUCCESS'
            )
         UNION
         SELECT cc.loan_id
         FROM collection_cases cc
         WHERE cc.loan_id IS NOT NULL
           AND COALESCE(cc.loan_id, '') <> ''
         UNION
         SELECT la.loan_id
         FROM loan_applications la
         WHERE la.application_status = 'DISBURSED'
           AND la.loan_id IS NOT NULL
           AND COALESCE(la.loan_id, '') <> ''
       ) eligible_loans`
    )

    const results = []
    for (const row of rows) {
      const loanId = String(row.loan_id || '').trim()
      if (!loanId) continue
      try {
        const result = await syncLoanOperationalState(loanId)
        results.push(result)
      } catch (error) {
        results.push({ loanId, success: false, error: error.message })
      }
    }

    return results
  }

  const rebuildPaymentAllocationsForTransaction = async (txnid) => {
    const normalizedTxnId = String(txnid || '').trim()
    if (!normalizedTxnId) return null

    const rows = await db.query(
      `SELECT loan_id
       FROM loan_ledger_entries
       WHERE reference_type = 'PAYU_TXN'
         AND reference_id = ?
         AND entry_type = 'PAYMENT_EVENT'
         AND status = 'SUCCESS'
       LIMIT 1`,
      [normalizedTxnId]
    )

    const loanId = String(rows[0]?.loan_id || '').trim()
    if (!loanId) return null

    return rebuildPaymentAllocationsForLoan(loanId)
  }

  return {
    calculateDaysPastDue,
    formatDateForDb,
    rebuildPaymentAllocationsForLoan,
    rebuildPaymentAllocationsForTransaction,
    loadLedgerSnapshot,
    resolveExpectedRepaymentAmount,
    syncEligibleLoanStates,
    syncLoanOperationalState
  }
}

module.exports = {
  createLoanLedgerService,
  computeReducingBalanceOutstanding
}

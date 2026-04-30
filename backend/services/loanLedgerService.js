/**
 * Loan ledger synchronization helpers.
 *
 * Purpose:
 * - keep repayment totals, payment status, and collection cases in sync
 * - recompute derived values from the canonical loan and payment records
 * - allow routes to refresh one loan or a batch of active loans consistently
 */

function createLoanLedgerService({
  db,
  defaultPenalInterestRate = 0.01
} = {}) {
  if (!db) {
    throw new Error('Database instance is required for loan ledger synchronization')
  }

  const safeNumber = (value) => Math.max(0, Number(value || 0))

  const safeDateFromRepaymentDate = (value) => {
    const text = String(value || '').trim()
    if (!text) return null
    const direct = new Date(text)
    if (!Number.isNaN(direct.getTime())) return direct
    const [day, month, year] = text.split(/[/-]/).map((item) => Number(item))
    if (day && month && year) {
      const parsed = new Date(year, month - 1, day)
      return Number.isNaN(parsed.getTime()) ? null : parsed
    }
    return null
  }

  const formatDateForDb = (value) => {
    const date = safeDateFromRepaymentDate(value)
    return date ? date.toISOString().slice(0, 10) : null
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

  const rebuildPaymentAllocationsForLoan = async (loanId) => {
    const normalizedLoanId = String(loanId || '').trim()
    if (!normalizedLoanId) return { deleted: 0, inserted: 0 }

    const loanRows = await db.query(
      `SELECT lj.loan_id, lj.sanctioned_amount, lj.total_interest_charge, lj.total_repayment_amount,
              COALESCE(cc.charges_outstanding, cc.penalty_amount, 0) AS penalty_amount
       FROM loan_journeys lj
       LEFT JOIN collection_cases cc ON cc.loan_id = lj.loan_id
       WHERE lj.loan_id = ?
       LIMIT 1`,
      [normalizedLoanId]
    )

    const loan = loanRows[0]
    if (!loan?.loan_id) return { deleted: 0, inserted: 0 }

    const successfulPayments = await db.query(
      `SELECT id, amount
       FROM payment_transactions
       WHERE loan_id = ?
         AND status = 'SUCCESS'
       ORDER BY created_at ASC, id ASC`,
      [normalizedLoanId]
    )

    const allocations = []
    let remainingInterest = safeNumber(loan.total_interest_charge)
    let remainingPrincipal = safeNumber(loan.sanctioned_amount)
    let remainingPenalty = safeNumber(loan.penalty_amount)

    for (const payment of successfulPayments) {
      let remaining = safeNumber(payment.amount)

      const interestAllocation = Math.min(remaining, remainingInterest)
      if (interestAllocation > 0) {
        allocations.push([payment.id, normalizedLoanId, 'INTEREST', interestAllocation])
        remaining -= interestAllocation
        remainingInterest -= interestAllocation
      }

      const principalAllocation = Math.min(remaining, remainingPrincipal)
      if (principalAllocation > 0) {
        allocations.push([payment.id, normalizedLoanId, 'PRINCIPAL', principalAllocation])
        remaining -= principalAllocation
        remainingPrincipal -= principalAllocation
      }

      const penaltyAllocation = Math.min(remaining, remainingPenalty)
      if (penaltyAllocation > 0) {
        allocations.push([payment.id, normalizedLoanId, 'PENALTY', penaltyAllocation])
        remaining -= penaltyAllocation
        remainingPenalty -= penaltyAllocation
      }

      if (remaining > 0) {
        allocations.push([payment.id, normalizedLoanId, 'EXTRA', remaining])
      }
    }

    await db.execute(
      `DELETE FROM payment_allocations
       WHERE loan_id = ?`,
      [normalizedLoanId]
    )

    for (const allocation of allocations) {
      await db.execute(
        `INSERT INTO payment_allocations
         (payment_transaction_id, loan_id, allocation_type, allocated_amount)
         VALUES (?, ?, ?, ?)`,
        allocation
      )
    }

    return {
      deleted: successfulPayments.length,
      inserted: allocations.length
    }
  }

  const syncLoanOperationalState = async (loanId) => {
    const normalizedLoanId = String(loanId || '').trim()
    if (!normalizedLoanId) return null

    const rows = await db.query(
      `SELECT lj.id, lj.loan_id, lj.user_id, lj.repayment_date, lj.stage,
              lj.sanctioned_amount, lj.total_interest_charge, lj.total_repayment_amount,
              lj.processing_fee, lj.gst_amount, lj.final_disbursement,
              lj.payment_status AS existing_payment_status,
              lj.last_payment_at AS existing_last_payment_at,
              lj.closed_at AS existing_closed_at,
              COALESCE(pt.total_paid, 0) AS total_paid,
              pt.last_payment_at,
              cc.id AS collection_case_id,
              cc.status AS collection_status,
              cc.bucket_code AS collection_bucket_code,
              cc.days_past_due AS collection_days_past_due,
              cc.total_outstanding AS collection_total_outstanding,
              cc.principal_outstanding AS collection_principal_outstanding,
              cc.interest_outstanding AS collection_interest_outstanding,
              cc.charges_outstanding AS collection_charges_outstanding,
              cc.customer_name AS collection_customer_name,
              cc.mobile_number AS collection_mobile_number,
              cc.pan_number AS collection_pan_number,
              cc.aadhaar_last4 AS collection_aadhaar_last4,
              cc.disbursed_at AS collection_disbursed_at,
              cc.due_date AS collection_due_date,
              cc.sanctioned_amount AS collection_sanctioned_amount,
              cc.disbursed_amount AS collection_disbursed_amount,
              cc.interest_amount AS collection_interest_amount,
              cc.penalty_amount AS collection_penalty_amount
       FROM loan_journeys lj
       LEFT JOIN (
         SELECT loan_id,
                SUM(CASE WHEN status = 'SUCCESS' THEN amount ELSE 0 END) AS total_paid,
                MAX(CASE WHEN status = 'SUCCESS' THEN updated_at ELSE NULL END) AS last_payment_at
         FROM payment_transactions
         GROUP BY loan_id
       ) pt ON pt.loan_id = lj.loan_id
       LEFT JOIN collection_cases cc ON cc.loan_id = lj.loan_id
       WHERE lj.loan_id = ?
       LIMIT 1`,
      [normalizedLoanId]
    )

    const loan = rows[0]
    if (!loan?.loan_id) return null

    const sanctionedAmount = safeNumber(loan.sanctioned_amount)
    const totalInterestCharge = safeNumber(loan.total_interest_charge)
    const totalPaid = safeNumber(loan.total_paid)
    const repaymentDate = loan.repayment_date || loan.collection_due_date || null
    const daysPastDue = calculateDaysPastDue(repaymentDate)
    const lateInterestAccrued = daysPastDue > 0
      ? Math.round(sanctionedAmount * safeNumber(defaultPenalInterestRate) * daysPastDue)
      : 0
    const expectedRepaymentAmount = sanctionedAmount + totalInterestCharge
    const dueAmount = Math.max(0, expectedRepaymentAmount + lateInterestAccrued - totalPaid)
    const overpaidAmount = Math.max(0, totalPaid - (expectedRepaymentAmount + lateInterestAccrued))
    const paymentStatus = overpaidAmount > 0
      ? 'OVERPAID'
      : dueAmount > 0
        ? (totalPaid > 0 ? 'PARTIAL' : 'UNPAID')
        : 'PAID'

    const loanTotalRepaymentAmount = expectedRepaymentAmount
    const shouldMaintainCollectionCase = Boolean(loan.collection_case_id)
      || ['DISBURSEMENT_READY', 'DISBURSED', 'SUMMARY_CONFIRMED'].includes(String(loan.stage || '').trim().toUpperCase())
      || totalPaid > 0
      || dueAmount > 0

    await db.execute(
      `UPDATE loan_journeys
       SET total_repayment_amount = ?,
           payment_status = ?,
           last_payment_at = ?,
           closed_at = CASE WHEN ? IN ('PAID', 'OVERPAID') THEN COALESCE(closed_at, NOW()) ELSE NULL END,
           updated_at = CURRENT_TIMESTAMP
       WHERE loan_id = ?`,
      [
        loanTotalRepaymentAmount,
        paymentStatus,
        loan.last_payment_at || loan.existing_last_payment_at || null,
        paymentStatus,
        normalizedLoanId
      ]
    )

    if (shouldMaintainCollectionCase) {
      const collectionStatus = dueAmount > 0
        ? 'OPEN'
        : (paymentStatus === 'OVERPAID' ? 'CLOSED' : 'RESOLVED')
      const principalOutstanding = Math.max(0, dueAmount - Math.max(0, totalInterestCharge + lateInterestAccrued - totalPaid))
      const interestOutstanding = Math.max(0, Math.min(totalInterestCharge + lateInterestAccrued, dueAmount))
      const chargesOutstanding = lateInterestAccrued
      const collectionDueDate = formatDateForDb(repaymentDate)
      const bucketCode = buildBucketCode(daysPastDue)
      const disbursedAmount = safeNumber(loan.collection_disbursed_amount || loan.final_disbursement || loan.sanctioned_amount)

      if (loan.collection_case_id) {
        await db.execute(
          `UPDATE collection_cases
           SET status = ?,
               bucket_code = ?,
               days_past_due = ?,
               total_outstanding = ?,
               principal_outstanding = ?,
               interest_outstanding = ?,
               charges_outstanding = ?,
               customer_name = COALESCE(?, customer_name),
               mobile_number = COALESCE(?, mobile_number),
               pan_number = COALESCE(?, pan_number),
               aadhaar_last4 = COALESCE(?, aadhaar_last4),
               disbursed_amount = ?,
               sanctioned_amount = ?,
               interest_amount = ?,
               penalty_amount = ?,
               due_date = ?,
               updated_at = CURRENT_TIMESTAMP
           WHERE loan_id = ?`,
          [
            collectionStatus,
            bucketCode,
            daysPastDue,
            dueAmount,
            principalOutstanding,
            interestOutstanding,
            chargesOutstanding,
            loan.collection_customer_name || null,
            loan.collection_mobile_number || null,
            loan.collection_pan_number || null,
            loan.collection_aadhaar_last4 || null,
            disbursedAmount,
            sanctionedAmount,
            totalInterestCharge,
            lateInterestAccrued,
            collectionDueDate,
            normalizedLoanId
          ]
        )
      } else {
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
             due_date = VALUES(due_date),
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
            loan.collection_customer_name || null,
            loan.collection_mobile_number || null,
            loan.collection_pan_number || null,
            loan.collection_aadhaar_last4 || null,
            loan.collection_disbursed_at || null,
            collectionDueDate,
            sanctionedAmount,
            disbursedAmount,
            totalInterestCharge,
            lateInterestAccrued
          ]
        )
      }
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
      `SELECT loan_id
       FROM loan_journeys
       WHERE stage IN ('SUMMARY_CONFIRMED', 'DISBURSEMENT_READY', 'DISBURSED')
          OR EXISTS (
            SELECT 1
            FROM payment_transactions pt
            WHERE pt.loan_id = loan_journeys.loan_id
              AND pt.status = 'SUCCESS'
          )`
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
       FROM payment_transactions
       WHERE txnid = ?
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
    resolveExpectedRepaymentAmount,
    syncEligibleLoanStates,
    syncLoanOperationalState
  }
}

module.exports = {
  createLoanLedgerService
}

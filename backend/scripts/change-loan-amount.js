#!/usr/bin/env node
/*
 * Change the loan amount for a specific loan and keep the main loan tables in sync.
 *
 * Usage:
 *   node backend/scripts/change-loan-amount.js --loan-id FC123 --amount 75000 --dry-run
 *   node backend/scripts/change-loan-amount.js --loan-id FC123 --amount 75000 --execute --force
 *   node backend/scripts/change-loan-amount.js --mobile 9630060842 --amount 50000 --execute --force
 *
 * Notes:
 * - dry-run is the default
 * - `--force` is required when the loan already has disbursal / payment evidence
 * - the script updates `loan_applications`, `loan_journeys`, and `collection_cases`
 * - it also refreshes operational state so repayment / collection totals stay aligned
 * - it does not rewrite historical ledger entries
 */

const db = require('../db')

const PROCESSING_FEE_RATE = 0.10
const GST_ON_FEE_RATE = 0.18

function parseArgs(argv) {
  const args = {
    loanId: '',
    mobile: '',
    amount: '',
    execute: false,
    dryRun: true,
    force: false
  }

  for (let i = 2; i < argv.length; i += 1) {
    const token = String(argv[i] || '').trim()
    if (token === '--loan-id' || token === '-l') {
      args.loanId = String(argv[i + 1] || '').trim()
      i += 1
      continue
    }
    if (token === '--mobile' || token === '-m') {
      args.mobile = String(argv[i + 1] || '').trim()
      i += 1
      continue
    }
    if (token === '--amount' || token === '--loan-amount' || token === '--new-amount') {
      args.amount = String(argv[i + 1] || '').trim()
      i += 1
      continue
    }
    if (token === '--execute') {
      args.execute = true
      args.dryRun = false
      continue
    }
    if (token === '--dry-run') {
      args.execute = false
      args.dryRun = true
      continue
    }
    if (token === '--force') {
      args.force = true
    }
  }

  return args
}

function toNumber(value, fallback = NaN) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function roundMoney(value) {
  return Math.round(toNumber(value, 0))
}

function buildLoanFinancials(requestedAmount, options = {}) {
  const sanctionedAmount = Math.max(0, Number(requestedAmount || 0))
  const processingFeeRate = Number.isFinite(Number(options.processingFeeRate)) && Number(options.processingFeeRate) >= 0
    ? Number(options.processingFeeRate)
    : PROCESSING_FEE_RATE
  const gstApplicable = options.gstApplicable !== false
  const processingFee = roundMoney(sanctionedAmount * processingFeeRate)
  const gstAmount = gstApplicable ? roundMoney(processingFee * GST_ON_FEE_RATE) : 0
  const finalDisbursement = Math.max(0, sanctionedAmount - processingFee - gstAmount)
  return {
    sanctionedAmount,
    processingFee,
    gstAmount,
    finalDisbursement,
    processingFeeRate,
    gstApplicable
  }
}

function toUpperText(value) {
  return String(value || '').trim().toUpperCase()
}

async function tableExists(tableName) {
  const rows = await db.query(
    `SELECT COUNT(*) AS total
     FROM INFORMATION_SCHEMA.TABLES
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = ?`,
    [tableName]
  )
  return Number(rows[0]?.total || 0) > 0
}

async function resolveTargetLoan({ loanId, mobile }) {
  const normalizedLoanId = String(loanId || '').trim()
  const normalizedMobile = String(mobile || '').replace(/\D/g, '')

  if (normalizedLoanId) {
    const rows = await db.query(
      `
        SELECT
          la.id AS application_id,
          la.loan_id,
          la.user_id,
          la.loan_amount,
          la.interest_rate,
          la.tenure_months,
          la.application_status,
          la.applied_at,
          lj.id AS journey_id,
          lj.stage,
          lj.payment_status,
          lj.sanctioned_amount AS journey_sanctioned_amount,
          lj.processing_fee,
          lj.gst_amount,
          lj.final_disbursement,
          lj.tenure_days,
          lj.selected_tenure_days,
          lj.total_interest_charge,
          lj.total_repayment_amount,
          lj.repayment_date,
          lj.disbursed_at,
          lj.closed_at,
          cc.id AS collection_case_id,
          cc.status AS collection_status,
          cc.total_outstanding AS collection_total_outstanding,
          cc.principal_outstanding,
          cc.interest_outstanding,
          cc.charges_outstanding,
          cc.sanctioned_amount AS collection_sanctioned_amount,
          cc.disbursed_amount AS collection_disbursed_amount,
          cc.interest_amount AS collection_interest_amount,
          cc.penalty_amount AS collection_penalty_amount
        FROM loan_applications la
        LEFT JOIN loan_journeys lj ON lj.loan_id = la.loan_id
        LEFT JOIN collection_cases cc ON cc.loan_id = la.loan_id
        WHERE la.loan_id = ?
        LIMIT 1
      `,
      [normalizedLoanId]
    )
    return rows[0] || null
  }

  if (!normalizedMobile) {
    throw new Error('Provide either --loan-id or --mobile')
  }

  const rows = await db.query(
    `
      SELECT
        la.id AS application_id,
        la.loan_id,
        la.user_id,
        la.loan_amount,
        la.interest_rate,
        la.tenure_months,
        la.application_status,
        la.applied_at,
        lj.id AS journey_id,
        lj.stage,
        lj.payment_status,
        lj.sanctioned_amount AS journey_sanctioned_amount,
        lj.processing_fee,
        lj.gst_amount,
        lj.final_disbursement,
        lj.tenure_days,
        lj.selected_tenure_days,
        lj.total_interest_charge,
        lj.total_repayment_amount,
        lj.repayment_date,
        lj.disbursed_at,
        lj.closed_at,
        cc.id AS collection_case_id,
        cc.status AS collection_status,
        cc.total_outstanding AS collection_total_outstanding,
        cc.principal_outstanding,
        cc.interest_outstanding,
        cc.charges_outstanding,
        cc.sanctioned_amount AS collection_sanctioned_amount,
        cc.disbursed_amount AS collection_disbursed_amount,
        cc.interest_amount AS collection_interest_amount,
        cc.penalty_amount AS collection_penalty_amount
      FROM loan_applications la
      LEFT JOIN loan_journeys lj ON lj.loan_id = la.loan_id
      LEFT JOIN collection_cases cc ON cc.loan_id = la.loan_id
      LEFT JOIN users u ON u.id = la.user_id
      WHERE COALESCE(lj.mobile_number, u.mobile_number) = ?
      ORDER BY COALESCE(lj.updated_at, la.updated_at, la.applied_at) DESC, la.id DESC
      LIMIT 1
    `,
    [normalizedMobile]
  )

  return rows[0] || null
}

async function getPaymentSummary(loanId) {
  const hasPaymentTransactions = await tableExists('payment_transactions')
  const hasPaymentAllocations = await tableExists('payment_allocations')

  let totalPaid = 0
  let principalPaid = 0
  let interestPaid = 0
  let chargesPaid = 0

  if (hasPaymentTransactions) {
    const paymentRows = await db.query(
      `SELECT COALESCE(SUM(amount), 0) AS total_paid
       FROM payment_transactions
       WHERE loan_id = ?
         AND UPPER(COALESCE(status, '')) = 'SUCCESS'`,
      [loanId]
    )
    totalPaid = roundMoney(paymentRows[0]?.total_paid || 0)
  }

  if (hasPaymentAllocations) {
    const allocationRows = await db.query(
      `SELECT
         COALESCE(SUM(CASE WHEN pa.allocation_type = 'PRINCIPAL' THEN pa.allocated_amount ELSE 0 END), 0) AS principal_paid,
         COALESCE(SUM(CASE WHEN pa.allocation_type = 'INTEREST' THEN pa.allocated_amount ELSE 0 END), 0) AS interest_paid,
         COALESCE(SUM(CASE WHEN pa.allocation_type IN ('PROCESSING_FEE', 'GST', 'PENALTY', 'OTHER') THEN pa.allocated_amount ELSE 0 END), 0) AS charges_paid
       FROM payment_transactions pt
       LEFT JOIN payment_allocations pa ON pa.payment_transaction_id = pt.id
       WHERE pt.loan_id = ?
         AND UPPER(COALESCE(pt.status, '')) = 'SUCCESS'`,
      [loanId]
    )
    principalPaid = roundMoney(allocationRows[0]?.principal_paid || 0)
    interestPaid = roundMoney(allocationRows[0]?.interest_paid || 0)
    chargesPaid = roundMoney(allocationRows[0]?.charges_paid || 0)
  }

  return {
    totalPaid,
    principalPaid,
    interestPaid,
    chargesPaid
  }
}

function deriveInterestRate(row) {
  const candidates = [
    row?.interest_rate,
    row?.journey_interest_rate,
    row?.daily_interest_rate
  ]
  for (const candidate of candidates) {
    const parsed = Number(candidate)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return 0.01
}

function deriveTenureDays(row) {
  const candidates = [
    row?.tenure_days,
    row?.selected_tenure_days,
    Number(row?.tenure_months || 0) > 0 ? Number(row.tenure_months) * 30 : 0
  ]
  for (const candidate of candidates) {
    const parsed = Number(candidate)
    if (Number.isFinite(parsed) && parsed > 0) return Math.max(1, Math.round(parsed))
  }
  return 30
}

function derivePaymentStatus(totalPaid, totalRepaymentAmount) {
  if (totalPaid > totalRepaymentAmount) return 'OVERPAID'
  if (totalPaid >= totalRepaymentAmount) return 'PAID'
  if (totalPaid > 0) return 'PARTIAL'
  return 'UNPAID'
}

function deriveCollectionStatus(previousStatus, outstandingAmount) {
  const normalizedPreviousStatus = toUpperText(previousStatus)
  if (normalizedPreviousStatus === 'LEGAL') return 'LEGAL'
  if (outstandingAmount <= 0) {
    return normalizedPreviousStatus === 'CLOSED' ? 'CLOSED' : 'RESOLVED'
  }
  if (normalizedPreviousStatus === 'RESOLVED' || normalizedPreviousStatus === 'CLOSED') {
    return 'OPEN'
  }
  return normalizedPreviousStatus || 'OPEN'
}

async function main() {
  const args = parseArgs(process.argv)
  const newAmount = roundMoney(args.amount)

  if (!Number.isFinite(newAmount) || newAmount <= 0) {
    throw new Error('Provide a valid amount with --amount <number>')
  }

  const target = await resolveTargetLoan({ loanId: args.loanId, mobile: args.mobile })
  if (!target?.loan_id) {
    throw new Error('Target loan not found')
  }

  const paymentSummary = await getPaymentSummary(target.loan_id)
  const interestRate = deriveInterestRate(target)
  const tenureDays = deriveTenureDays(target)
  const financials = buildLoanFinancials(newAmount, {})
  const computedInterest = roundMoney(newAmount * interestRate * tenureDays)
  const computedRepayment = roundMoney(newAmount + computedInterest)
  const totalOutstanding = Math.max(0, computedRepayment - paymentSummary.totalPaid)
  const paymentStatus = derivePaymentStatus(paymentSummary.totalPaid, computedRepayment)
  const collectionStatus = deriveCollectionStatus(target.collection_status, totalOutstanding)

  const currentLoanAmount = roundMoney(target.loan_amount || 0)
  const currentJourneyAmount = roundMoney(target.journey_sanctioned_amount || target.final_disbursement || 0)
  const currentProcessingFee = roundMoney(target.processing_fee || 0)
  const currentGstAmount = roundMoney(target.gst_amount || 0)
  const currentInterest = roundMoney(target.total_interest_charge || 0)
  const currentRepayment = roundMoney(target.total_repayment_amount || 0)
  const currentCollectionAmount = roundMoney(target.collection_sanctioned_amount || 0)

  const disbursedEvidence = [
    toUpperText(target.stage) === 'DISBURSED',
    toUpperText(target.application_status) === 'DISBURSED',
    Boolean(target.disbursed_at),
    Boolean(target.collection_case_id),
    paymentSummary.totalPaid > 0
  ].some(Boolean)

  const updates = {
    loanApplications: {
      loan_amount: { before: currentLoanAmount, after: newAmount }
    },
    loanJourneys: target.journey_id
      ? {
          sanctioned_amount: { before: currentJourneyAmount, after: financials.sanctionedAmount },
          processing_fee: { before: currentProcessingFee, after: financials.processingFee },
          gst_amount: { before: currentGstAmount, after: financials.gstAmount },
          final_disbursement: { before: currentJourneyAmount, after: financials.finalDisbursement },
          total_interest_charge: { before: currentInterest, after: computedInterest },
          total_repayment_amount: { before: currentRepayment, after: computedRepayment },
          payment_status: { before: target.payment_status || null, after: paymentStatus },
          closed_at: {
            before: target.closed_at || null,
            after: totalOutstanding <= 0 ? (target.closed_at || new Date().toISOString()) : null
          }
        }
      : null,
    collectionCases: target.collection_case_id
      ? {
          sanctioned_amount: { before: currentCollectionAmount, after: financials.sanctionedAmount },
          disbursed_amount: { before: roundMoney(target.collection_disbursed_amount || 0), after: financials.finalDisbursement },
          interest_amount: { before: roundMoney(target.collection_interest_amount || 0), after: computedInterest },
          total_outstanding: { before: roundMoney(target.collection_total_outstanding || 0), after: totalOutstanding },
          principal_outstanding: {
            before: roundMoney(target.principal_outstanding || 0),
            after: Math.max(0, financials.finalDisbursement - paymentSummary.principalPaid)
          },
          interest_outstanding: {
            before: roundMoney(target.interest_outstanding || 0),
            after: Math.max(0, computedInterest - paymentSummary.interestPaid)
          },
          charges_outstanding: {
            before: roundMoney(target.charges_outstanding || 0),
            after: Math.max(0, totalOutstanding - Math.max(0, financials.finalDisbursement - paymentSummary.principalPaid) - Math.max(0, computedInterest - paymentSummary.interestPaid))
          },
          status: { before: target.collection_status || null, after: collectionStatus }
        }
      : null
  }

  const summary = {
    loanId: target.loan_id,
    mobileNumber: args.mobile ? String(args.mobile).replace(/\D/g, '') : null,
    execute: args.execute,
    force: args.force,
    disbursedEvidence,
    interestRate,
    tenureDays,
    paymentSummary,
    current: {
      loanAmount: currentLoanAmount,
      journeyAmount: currentJourneyAmount,
      processingFee: currentProcessingFee,
      gstAmount: currentGstAmount,
      interestCharge: currentInterest,
      totalRepaymentAmount: currentRepayment,
      collectionAmount: currentCollectionAmount,
      collectionStatus: target.collection_status || null
    },
    next: {
      loanAmount: newAmount,
      journeyAmount: newAmount,
      processingFee: financials.processingFee,
      gstAmount: financials.gstAmount,
      finalDisbursement: financials.finalDisbursement,
      interestCharge: computedInterest,
      totalRepaymentAmount: computedRepayment,
      totalOutstanding,
      paymentStatus,
      collectionStatus
    },
    updates
  }

  if (!args.execute) {
    console.log(JSON.stringify({ mode: 'dry-run', summary }, null, 2))
    return
  }

  if (disbursedEvidence && !args.force) {
    throw new Error('This loan has disbursal / payment evidence. Re-run with --force if you really want to change it.')
  }

  await db.execute(
    `UPDATE loan_applications
     SET loan_amount = ?,
         updated_at = CURRENT_TIMESTAMP
     WHERE loan_id = ?`,
    [newAmount, target.loan_id]
  )

  if (target.journey_id) {
    await db.execute(
      `UPDATE loan_journeys
       SET sanctioned_amount = ?,
           processing_fee = ?,
           gst_amount = ?,
           final_disbursement = ?,
           total_interest_charge = ?,
           total_repayment_amount = ?,
           payment_status = ?,
           closed_at = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE loan_id = ?`,
      [
        financials.sanctionedAmount,
        financials.processingFee,
        financials.gstAmount,
        financials.finalDisbursement,
        computedInterest,
        computedRepayment,
        paymentStatus,
        totalOutstanding <= 0 ? (target.closed_at || new Date()) : null,
        target.loan_id
      ]
    )
  }

  if (target.collection_case_id) {
    await db.execute(
      `UPDATE collection_cases
       SET sanctioned_amount = ?,
           disbursed_amount = ?,
           interest_amount = ?,
           total_outstanding = ?,
           principal_outstanding = ?,
           interest_outstanding = ?,
           charges_outstanding = ?,
           status = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE loan_id = ?`,
      [
        financials.sanctionedAmount,
        financials.finalDisbursement,
        computedInterest,
        totalOutstanding,
        Math.max(0, financials.finalDisbursement - paymentSummary.principalPaid),
        Math.max(0, computedInterest - paymentSummary.interestPaid),
        Math.max(0, totalOutstanding - Math.max(0, financials.finalDisbursement - paymentSummary.principalPaid) - Math.max(0, computedInterest - paymentSummary.interestPaid)),
        collectionStatus,
        target.loan_id
      ]
    )
  }

  const refreshed = await resolveTargetLoan({ loanId: target.loan_id })
  console.log(JSON.stringify({
    mode: 'execute',
    summary,
    refreshed: {
      loanId: refreshed?.loan_id || target.loan_id,
      loanAmount: roundMoney(refreshed?.loan_amount || newAmount),
      journeyAmount: roundMoney(refreshed?.journey_sanctioned_amount || refreshed?.final_disbursement || newAmount),
      processingFee: roundMoney(refreshed?.processing_fee || financials.processingFee),
      gstAmount: roundMoney(refreshed?.gst_amount || financials.gstAmount),
      finalDisbursement: roundMoney(refreshed?.final_disbursement || financials.finalDisbursement),
      totalRepaymentAmount: roundMoney(refreshed?.total_repayment_amount || computedRepayment),
      collectionOutstanding: roundMoney(refreshed?.collection_total_outstanding || totalOutstanding),
      collectionStatus: refreshed?.collection_status || collectionStatus
    }
  }, null, 2))
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error.stack || error.message || String(error))
    process.exit(1)
  })

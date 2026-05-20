const db = require('../db')

function toNumber(value, fallback = 0) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function roundMoney(value) {
  return Math.round(toNumber(value, 0))
}

function bucketForDays(daysPastDue) {
  const days = Math.max(0, toNumber(daysPastDue, 0))
  if (days >= 90) return '90+'
  if (days >= 60) return '60+'
  if (days >= 30) return '30+'
  if (days > 0) return '1-29'
  return 'CURRENT'
}

function addDaysToDateOnly(value, days) {
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return null
  const normalized = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()))
  normalized.setUTCDate(normalized.getUTCDate() + Math.max(0, toNumber(days, 0)))
  return normalized
}

async function recreateCollectionViews() {
  const legacyInterestExpr = `COALESCE(
    NULLIF(lj.total_interest_charge, 0),
    CASE
      WHEN la.loan_id IS NOT NULL AND COALESCE(NULLIF(lj.tenure_days, 0), 0) > 0 THEN ROUND(COALESCE(la.loan_amount, 0) * 0.01 * lj.tenure_days)
      ELSE 0
    END,
    0
  )`

  const legacyRepaymentExpr = `COALESCE(
    NULLIF(lj.total_repayment_amount, 0),
    ROUND(COALESCE(NULLIF(lj.sanctioned_amount, 0), la.loan_amount, 0) + ${legacyInterestExpr})
  )`

  await db.execute(`
    CREATE OR REPLACE VIEW vw_collections_balance AS
    SELECT
      la.id AS loan_application_id,
      lj.id AS loan_journey_id,
      la.loan_id AS loan_id,
      la.user_id AS user_id,
      u.full_name AS full_name,
      u.full_name AS customer_name,
      u.mobile_number AS mobile_number,
      COALESCE(lj.stage, 'DISBURSED') AS stage,
      COALESCE(lj.payment_status, 'UNPAID') AS payment_status,
      COALESCE(lj.sanctioned_amount, la.loan_amount) AS sanctioned_amount,
      COALESCE(lj.final_disbursement, la.loan_amount) AS disbursed_amount,
      lj.final_disbursement AS final_disbursement,
      lj.tenure_days AS tenure_days,
      lj.tenure_days AS collection_tenure_days,
      ${legacyInterestExpr} AS total_interest_charge,
      ${legacyRepaymentExpr} AS total_repayment_amount,
      COALESCE(lj.disbursed_at, la.applied_at) AS disbursed_at,
      COALESCE(
        lj.repayment_date,
        DATE_FORMAT(
              CASE
                WHEN COALESCE(lj.tenure_days, 0) > 0
                  THEN COALESCE(lj.disbursed_at, la.applied_at) + INTERVAL lj.tenure_days DAY
                ELSE NULL
              END,
          '%Y-%m-%d'
        )
      ) AS repayment_date,
      COALESCE(
        lj.repayment_date,
        DATE_FORMAT(
              CASE
                WHEN COALESCE(lj.tenure_days, 0) > 0
                  THEN COALESCE(lj.disbursed_at, la.applied_at) + INTERVAL lj.tenure_days DAY
                ELSE NULL
              END,
          '%Y-%m-%d'
        )
      ) AS due_date,
      COALESCE(
        lj.repayment_date,
        DATE_FORMAT(
              CASE
                WHEN COALESCE(lj.tenure_days, 0) > 0
                  THEN COALESCE(lj.disbursed_at, la.applied_at) + INTERVAL lj.tenure_days DAY
                ELSE NULL
              END,
          '%Y-%m-%d'
        )
      ) AS repayment_due_date,
      lj.bank_name AS bank_name,
      lj.account_last4 AS account_last4,
      lj.ifsc_code AS ifsc_code,
      COALESCE(SUM(CASE WHEN pt.status = 'SUCCESS' THEN pt.amount ELSE 0 END), 0) AS total_paid,
      COALESCE(SUM(CASE WHEN pa.allocation_type = 'PRINCIPAL' THEN pa.allocated_amount ELSE 0 END), 0) AS principal_paid,
      COALESCE(SUM(CASE WHEN pa.allocation_type = 'INTEREST' THEN pa.allocated_amount ELSE 0 END), 0) AS interest_paid,
      COALESCE(SUM(CASE WHEN pa.allocation_type IN ('PROCESSING_FEE', 'GST', 'PENALTY', 'OTHER') THEN pa.allocated_amount ELSE 0 END), 0) AS charges_paid,
      COALESCE(SUM(CASE WHEN pa.allocation_type = 'EXTRA' THEN pa.allocated_amount ELSE 0 END), 0) AS extra_paid,
      GREATEST(${legacyRepaymentExpr} - COALESCE(SUM(CASE WHEN pt.status = 'SUCCESS' THEN pt.amount ELSE 0 END), 0), 0) AS total_outstanding,
      GREATEST(
        DATEDIFF(
          CURDATE(),
          STR_TO_DATE(
            COALESCE(
              lj.repayment_date,
              DATE_FORMAT(
                CASE
                  WHEN COALESCE(lj.tenure_days, 0) > 0
                    THEN COALESCE(lj.disbursed_at, la.applied_at) + INTERVAL lj.tenure_days DAY
                  ELSE NULL
                END,
                '%Y-%m-%d'
              )
            ),
            '%Y-%m-%d'
          )
        ),
        0
      ) AS days_past_due,
      lj.last_payment_at AS last_payment_at,
      lj.closed_at AS closed_at
    FROM loan_applications la
    LEFT JOIN loan_journeys lj ON lj.loan_id = la.loan_id
    LEFT JOIN users u ON u.id = la.user_id
    LEFT JOIN payment_transactions pt ON pt.loan_id = la.loan_id
    LEFT JOIN payment_allocations pa ON pa.payment_transaction_id = pt.id
    WHERE la.application_status = 'DISBURSED'
    GROUP BY
      la.id,
      lj.id,
      la.loan_id,
      la.user_id,
      u.full_name,
      u.mobile_number,
      la.loan_amount,
      la.tenure_months,
      la.applied_at,
      lj.stage,
      lj.payment_status,
      lj.sanctioned_amount,
      lj.final_disbursement,
      lj.total_interest_charge,
      lj.total_repayment_amount,
      lj.tenure_days,
      lj.disbursed_at,
      lj.repayment_date,
      lj.bank_name,
      lj.account_last4,
      lj.ifsc_code,
      lj.last_payment_at,
      lj.closed_at
  `)

  await db.execute(`
    CREATE OR REPLACE VIEW vw_collection_queue AS
    SELECT
      b.loan_application_id,
      b.loan_journey_id,
      b.loan_id,
      b.user_id,
      b.full_name,
      b.customer_name,
      b.mobile_number,
      b.stage,
      b.payment_status,
      b.sanctioned_amount,
      b.disbursed_amount,
      b.final_disbursement,
      b.tenure_days,
      b.collection_tenure_days,
      b.total_interest_charge,
      b.total_repayment_amount,
      b.disbursed_at,
      b.repayment_date,
      b.due_date,
      b.bank_name,
      b.account_last4,
      b.ifsc_code,
      b.total_paid,
      b.principal_paid,
      b.interest_paid,
      b.charges_paid,
      b.extra_paid,
      b.total_outstanding,
      b.days_past_due,
      cc.id AS collection_case_id,
      COALESCE(cc.status, CASE WHEN b.total_outstanding <= 0 THEN 'RESOLVED' ELSE 'OPEN' END) AS case_status,
      COALESCE(cc.bucket_code, CASE
        WHEN b.total_outstanding <= 0 THEN 'CURRENT'
        WHEN b.days_past_due >= 90 THEN '90+'
        WHEN b.days_past_due >= 60 THEN '60+'
        WHEN b.days_past_due >= 30 THEN '30+'
        WHEN b.days_past_due > 0 THEN '1-29'
        ELSE 'CURRENT'
      END) AS collection_bucket,
      cc.assigned_to AS assigned_to,
      cc.last_contact_at AS last_contact_at,
      cc.next_follow_up_at AS next_follow_up_at,
      cc.notes AS notes,
      CASE
        WHEN b.total_outstanding <= 0 THEN 'PAID'
        WHEN b.total_paid > 0 THEN 'PARTIAL'
        ELSE 'UNPAID'
      END AS payment_state
    FROM vw_collections_balance b
    LEFT JOIN collection_cases cc ON cc.loan_id = b.loan_id
  `)
}

async function backfillLoanInterest(loanId) {
  const normalizedLoanId = String(loanId || '').trim()
  if (!normalizedLoanId) {
    throw new Error('loanId is required')
  }

  const rows = await db.query(
    `
      SELECT
        la.loan_id,
        la.loan_amount,
        la.interest_rate,
        la.tenure_months,
        lj.tenure_days,
        la.application_status,
        la.applied_at,
        u.full_name,
        u.mobile_number,
        u.pan_number,
        u.email
      FROM loan_applications la
      LEFT JOIN loan_journeys lj ON lj.loan_id = la.loan_id
      INNER JOIN users u ON u.id = la.user_id
      WHERE la.loan_id = ?
      LIMIT 1
    `,
    [normalizedLoanId]
  )

  const loan = rows[0]
  if (!loan) {
    throw new Error(`Loan application not found for loan ID ${normalizedLoanId}`)
  }
  if (String(loan.application_status || '').trim().toUpperCase() !== 'DISBURSED') {
    throw new Error(`Loan ${normalizedLoanId} is not disbursed, so backfill was skipped`)
  }

  const sanctionedAmount = roundMoney(loan.loan_amount)
  const tenureDays = Math.max(0, toNumber(loan.tenure_days, 0))
  if (tenureDays <= 0) {
    throw new Error(`Loan ${normalizedLoanId} does not have a valid selected tenure_days`)
  }
  const dailyInterestRate = sanctionedAmount > 0 ? 0.01 : 0
  const interestCharge = roundMoney(sanctionedAmount * dailyInterestRate * tenureDays)
  const totalRepaymentAmount = sanctionedAmount + interestCharge
  const appliedAt = loan.applied_at ? new Date(loan.applied_at) : new Date()
  const dueDate = addDaysToDateOnly(appliedAt, tenureDays)
  const dueDateIso = dueDate.toISOString().slice(0, 10)

  await db.execute(
    `
      UPDATE collection_cases
      SET
        status = 'DUE',
        bucket_code = ?,
        days_past_due = GREATEST(DATEDIFF(CURDATE(), ?), 0),
        total_outstanding = ?,
        principal_outstanding = ?,
        interest_outstanding = ?,
        charges_outstanding = 0,
        customer_name = ?,
        mobile_number = ?,
        pan_number = ?,
        aadhaar_last4 = COALESCE(aadhaar_last4, NULL),
        disbursed_at = ?,
        due_date = ?,
        sanctioned_amount = ?,
        disbursed_amount = ?,
        interest_rate_value = ?,
        interest_rate_unit = ?,
        interest_amount = ?,
        penalty_rate_value = ?,
        penalty_rate_unit = ?,
        penalty_amount = ?,
        updated_at = NOW()
      WHERE loan_id = ?
    `,
    [
      bucketForDays(0),
      dueDateIso,
      totalRepaymentAmount,
      sanctionedAmount,
      interestCharge,
      loan.full_name || null,
      loan.mobile_number || null,
      loan.pan_number || null,
      appliedAt.toISOString().slice(0, 19).replace('T', ' '),
      dueDateIso,
      sanctionedAmount,
      sanctionedAmount,
      dailyInterestRate,
      'PER_DAY',
      interestCharge,
      0.01,
      'PER_DAY',
      0,
      normalizedLoanId
    ]
  )

  const refreshedCase = await db.query(
    `
      SELECT
        cc.loan_id,
        cc.status,
        cc.bucket_code,
        cc.days_past_due,
        cc.total_outstanding,
        cc.principal_outstanding,
        cc.interest_outstanding,
        cc.charges_outstanding
      FROM collection_cases cc
      WHERE cc.loan_id = ?
      LIMIT 1
    `,
    [normalizedLoanId]
  )

  return {
    loanId: normalizedLoanId,
    fullName: loan.full_name || null,
    mobileNumber: loan.mobile_number || null,
    email: loan.email || null,
    loanAmount: sanctionedAmount,
    interestRate: dailyInterestRate,
    tenureMonths,
    interestCharge,
    totalRepaymentAmount,
    dueDate: dueDate.toISOString().slice(0, 10),
    collectionCase: refreshedCase[0] || null
  }
}

async function main() {
  const loanId = process.argv[2] || process.env.LOAN_ID || 'FC202604241225491119'
  await recreateCollectionViews()
  const result = await backfillLoanInterest(loanId)
  console.log(JSON.stringify(result, null, 2))
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error.stack || error.message || String(error))
    process.exit(1)
  })

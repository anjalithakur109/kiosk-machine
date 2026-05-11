const db = require('../db')
const { createLoanLedgerService } = require('../services/loanLedgerService')

const DEFAULT_DAILY_INTEREST_RATE = 0.01

function toMoney(value) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? Math.round(parsed) : 0
}

function toTenureDays(row = {}) {
  const explicit = Number(row.tenure_days || row.selected_tenure_days || 0)
  if (Number.isFinite(explicit) && explicit > 0) {
    return Math.max(1, Math.round(explicit))
  }
  return 30
}

async function main() {
  const loanIdFilter = String(process.argv[2] || process.env.LOAN_ID || '').trim()
  const loanLedgerService = createLoanLedgerService({
    db,
    defaultPenalInterestRate: DEFAULT_DAILY_INTEREST_RATE
  })

  const conditions = ["UPPER(COALESCE(stage, '')) = 'DISBURSED'"]
  const params = []
  if (loanIdFilter) {
    conditions.push('loan_id = ?')
    params.push(loanIdFilter)
  } else {
    conditions.push('COALESCE(total_interest_charge, 0) = 0')
    conditions.push('COALESCE(total_repayment_amount, 0) = COALESCE(sanctioned_amount, 0)')
  }

  const rows = await db.query(
    `SELECT loan_id, customer_name, sanctioned_amount, total_interest_charge, total_repayment_amount,
            tenure_days, selected_tenure_days, repayment_date, stage, payment_status, final_disbursement
     FROM loan_journeys
     WHERE ${conditions.join(' AND ')}
     ORDER BY created_at ASC, id ASC`,
    params
  )

  const results = []
  for (const row of rows) {
    const sanctionedAmount = toMoney(row.sanctioned_amount)
    const tenureDays = toTenureDays(row)
    const computedInterest = toMoney(sanctionedAmount * DEFAULT_DAILY_INTEREST_RATE * tenureDays)
    const computedRepayment = sanctionedAmount + computedInterest

    await db.execute(
      `UPDATE loan_journeys
       SET total_interest_charge = ?,
           total_repayment_amount = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE loan_id = ?`,
      [computedInterest, computedRepayment, row.loan_id]
    )

    const syncResult = await loanLedgerService.syncLoanOperationalState(row.loan_id)
    results.push({
      loanId: row.loan_id,
      customerName: row.customer_name || null,
      sanctionedAmount,
      tenureDays,
      computedInterest,
      computedRepayment,
      syncResult
    })
  }

  console.log(JSON.stringify({
    loanIdFilter: loanIdFilter || null,
    processedCount: results.length,
    results
  }, null, 2))
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error.stack || error.message || String(error))
    process.exit(1)
  })

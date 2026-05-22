const db = require('../db')
const { createLoanLedgerService } = require('../services/loanLedgerService')

function parseLoanDate(value) {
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
  return Number.isNaN(direct.getTime()) ? null : direct
}

function inferTenureDays(disbursedAt, repaymentDate) {
  const disbursed = parseLoanDate(disbursedAt)
  const repayment = parseLoanDate(repaymentDate)
  if (!disbursed || !repayment) return null
  const d0 = new Date(disbursed.getFullYear(), disbursed.getMonth(), disbursed.getDate())
  const d1 = new Date(repayment.getFullYear(), repayment.getMonth(), repayment.getDate())
  const diff = Math.floor((d1.getTime() - d0.getTime()) / (24 * 60 * 60 * 1000))
  return Number.isFinite(diff) && diff > 0 ? diff : null
}

async function main() {
  const rows = await db.query(
    `SELECT loan_id, stage, sanctioned_amount, selected_tenure_days, tenure_days, disbursed_at, repayment_date
     FROM loan_journeys
     WHERE stage IN ('DISBURSED', 'SUMMARY_CONFIRMED', 'DISBURSEMENT_READY')`
  )

  let updated = 0
  let skipped = 0
  let synced = 0
  let syncFailed = 0

  const loanLedgerService = createLoanLedgerService({
    db,
    defaultPenalInterestRate: 0.01,
    appendLoanLedgerEntry: null
  })

  for (const row of rows) {
    const explicitSelected = Number(row.selected_tenure_days || 0)
    const explicitTenure = Number(row.tenure_days || 0)
    const inferred = inferTenureDays(row.disbursed_at, row.repayment_date)

    const resolvedTenure = Number.isFinite(inferred) && inferred > 0
      ? inferred
      : (Number.isFinite(explicitSelected) && explicitSelected > 0
        ? explicitSelected
        : (Number.isFinite(explicitTenure) && explicitTenure > 0 ? explicitTenure : null))

    if (!resolvedTenure) {
      skipped += 1
      continue
    }

    const sanctioned = Math.max(0, Number(row.sanctioned_amount || 0))
    const totalInterestCharge = Math.round(sanctioned * 0.01 * resolvedTenure)
    const totalRepaymentAmount = Math.round(sanctioned + totalInterestCharge)

    await db.execute(
      `UPDATE loan_journeys
       SET selected_tenure_days = ?,
           tenure_days = ?,
           total_interest_charge = ?,
           total_repayment_amount = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE loan_id = ?`,
      [resolvedTenure, resolvedTenure, totalInterestCharge, totalRepaymentAmount, row.loan_id]
    )
    try {
      await loanLedgerService.syncLoanOperationalState(row.loan_id)
      synced += 1
    } catch (_syncError) {
      syncFailed += 1
    }
    updated += 1
  }

  const syncResults = await loanLedgerService.syncEligibleLoanStates()
  const batchSyncFailed = syncResults.filter((entry) => entry && entry.success === false).length

  console.log(JSON.stringify({
    totalRows: rows.length,
    updated,
    skipped,
    synced,
    syncFailed,
    batchSynced: syncResults.length,
    batchSyncFailed
  }, null, 2))
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error.stack || error.message || String(error))
    process.exit(1)
  })

const db = require('../db')

function toNumber(value, fallback = 0) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function roundMoney(value) {
  return Math.round(toNumber(value, 0))
}

function parseLooseDate(value) {
  const text = String(value || '').trim()
  if (!text) return null
  const direct = new Date(text)
  if (!Number.isNaN(direct.getTime())) return direct
  const parts = text.split(/[-/]/).map((item) => Number(item))
  if (parts.length === 3 && parts[0] && parts[1] && parts[2]) {
    const [day, month, year] = parts
    const parsed = new Date(year, month - 1, day)
    return Number.isNaN(parsed.getTime()) ? null : parsed
  }
  return null
}

function toMysqlDatetime(value) {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return null
  return date.toISOString().slice(0, 19).replace('T', ' ')
}

function toMysqlDate(value) {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return null
  return date.toISOString().slice(0, 10)
}

async function ensureColumn(tableName, columnName, definitionSql) {
  const rows = await db.query(
    `SELECT COUNT(*) AS total
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = ?
       AND COLUMN_NAME = ?`,
    [tableName, columnName]
  )
  if (Number(rows[0]?.total || 0) > 0) return false
  await db.execute(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${definitionSql}`)
  return true
}

async function ensureCollectionColumns() {
  const columns = [
    ['customer_name', 'VARCHAR(255) NULL'],
    ['mobile_number', 'VARCHAR(20) NULL'],
    ['pan_number', 'VARCHAR(10) NULL'],
    ['aadhaar_last4', 'VARCHAR(4) NULL'],
    ['disbursed_at', 'DATETIME NULL'],
    ['due_date', 'DATE NULL'],
    ['sanctioned_amount', 'DECIMAL(15,2) NULL'],
    ['disbursed_amount', 'DECIMAL(15,2) NULL'],
    ['interest_rate_value', 'DECIMAL(8,5) NULL'],
    ['interest_rate_unit', 'VARCHAR(16) NULL'],
    ['interest_amount', 'DECIMAL(15,2) NULL'],
    ['penalty_rate_value', 'DECIMAL(8,5) NULL'],
    ['penalty_rate_unit', 'VARCHAR(16) NULL'],
    ['penalty_amount', 'DECIMAL(15,2) NULL']
  ]

  for (const [columnName, definitionSql] of columns) {
    await ensureColumn('collection_cases', columnName, definitionSql)
  }
}

async function main() {
  await ensureCollectionColumns()

  const rows = await db.query(
    `
      SELECT
        cc.loan_id,
        cc.user_id AS collection_user_id,
        cc.total_outstanding,
        cc.principal_outstanding,
        cc.interest_outstanding,
        cc.charges_outstanding,
        cc.days_past_due,
        la.id AS application_id,
        la.user_id AS application_user_id,
        la.loan_amount,
        la.interest_rate AS application_interest_rate,
        la.tenure_months,
        la.application_status,
        la.applied_at,
        lj.id AS journey_id,
        lj.user_id AS journey_user_id,
        lj.customer_name,
        lj.mobile_number AS journey_mobile_number,
        lj.pan_number AS journey_pan_number,
        lj.aadhaar_last4,
        lj.sanctioned_amount AS journey_sanctioned_amount,
        lj.final_disbursement,
        lj.tenure_days,
        lj.total_interest_charge,
        lj.total_repayment_amount,
        lj.repayment_date,
        lj.disbursed_at,
        u.full_name,
        u.mobile_number AS user_mobile_number,
        u.pan_number AS user_pan_number
      FROM collection_cases cc
      LEFT JOIN loan_applications la ON la.loan_id = cc.loan_id
      LEFT JOIN loan_journeys lj ON lj.loan_id = cc.loan_id
      LEFT JOIN users u ON u.id = COALESCE(cc.user_id, la.user_id, lj.user_id)
      ORDER BY cc.id ASC
    `
  )

  for (const row of rows) {
    const sanctionedAmount = roundMoney(row.journey_sanctioned_amount || row.loan_amount || 0)
    const disbursedAmount = roundMoney(row.final_disbursement || sanctionedAmount)
    const tenureDays = Math.max(1, toNumber(row.tenure_days, Math.max(1, toNumber(row.tenure_months, 1) * 30)))
    const applicationStatus = String(row.application_status || '').trim().toUpperCase()
    const sourceDisbursedAt = row.disbursed_at
      ? parseLooseDate(row.disbursed_at)
      : parseLooseDate(row.applied_at)
    const dueDate = parseLooseDate(row.repayment_date)
      || (sourceDisbursedAt
        ? new Date(sourceDisbursedAt.getTime() + tenureDays * 24 * 60 * 60 * 1000)
        : null)
    const totalInterestCharge = row.total_interest_charge != null && Number(row.total_interest_charge) > 0
      ? roundMoney(row.total_interest_charge)
      : roundMoney(sanctionedAmount * (toNumber(row.application_interest_rate, 0) / 100) * Math.max(1, toNumber(row.tenure_months, 1)))
    const interestRateValue = row.total_interest_charge != null && sanctionedAmount > 0 && tenureDays > 0
      ? Number((totalInterestCharge / (sanctionedAmount * tenureDays)).toFixed(5))
      : (row.application_interest_rate != null ? Number(row.application_interest_rate) : null)
    const interestRateUnit = row.total_interest_charge != null && sanctionedAmount > 0 && tenureDays > 0
      ? 'PER_DAY'
      : (row.application_interest_rate != null ? 'PER_MONTH' : null)
    const penaltyRateValue = 0.01
    const penaltyRateUnit = 'PER_DAY'
    const penaltyAmount = roundMoney(row.charges_outstanding || 0)
    const customerName = String(row.customer_name || row.full_name || '').trim() || null
    const mobileNumber = String(row.journey_mobile_number || row.user_mobile_number || row.mobile_number || '').trim() || null
    const panNumber = String(row.journey_pan_number || row.user_pan_number || '').trim().toUpperCase() || null

    await db.execute(
      `
        UPDATE collection_cases
        SET
          customer_name = ?,
          mobile_number = ?,
          pan_number = ?,
          aadhaar_last4 = ?,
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
        customerName,
        mobileNumber,
        panNumber,
        row.aadhaar_last4 || null,
        toMysqlDatetime(sourceDisbursedAt),
        toMysqlDate(dueDate),
        sanctionedAmount || null,
        disbursedAmount || null,
        interestRateValue,
        interestRateUnit,
        totalInterestCharge,
        penaltyRateValue,
        penaltyRateUnit,
        penaltyAmount,
        row.loan_id
      ]
    )
  }

  console.log(JSON.stringify({ updated: rows.length }, null, 2))
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error.stack || error.message || String(error))
    process.exit(1)
  })

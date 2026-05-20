const db = require('../db')

async function main() {
  const result = await db.execute(
    `
      UPDATE collection_cases cc
      LEFT JOIN loan_applications la ON la.loan_id = cc.loan_id
      LEFT JOIN loan_journeys lj ON lj.loan_id = cc.loan_id
      SET cc.due_date = COALESCE(
            STR_TO_DATE(lj.repayment_date, '%d-%m-%Y'),
            STR_TO_DATE(lj.repayment_date, '%Y-%m-%d'),
            CASE
              WHEN COALESCE(lj.tenure_days, 0) > 0 THEN DATE_ADD(
                DATE(COALESCE(lj.disbursed_at, cc.disbursed_at, la.applied_at)),
                INTERVAL lj.tenure_days DAY
              )
              ELSE NULL
            END
          ),
          cc.updated_at = NOW()
      WHERE la.loan_id IS NOT NULL
    `
  )

  const affectedRows = Array.isArray(result) ? result[0]?.affectedRows : result?.affectedRows
  console.log(JSON.stringify({ affectedRows: Number(affectedRows || 0) }, null, 2))
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error.stack || error.message || String(error))
    process.exit(1)
  })

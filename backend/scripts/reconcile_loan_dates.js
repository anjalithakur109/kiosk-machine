const { loadEnv } = require('../loadEnv');
loadEnv();

const db = require('../db');
const { createLoanLedgerService } = require('../services/loanLedgerService');

async function main() {
  const argLoanId = String(process.argv[2] || '').trim();
  const service = createLoanLedgerService({
    db,
    defaultPenalInterestRate: 0.02
  });

  const loanIds = [];
  if (argLoanId) {
    loanIds.push(argLoanId);
  } else {
    const rows = await db.query(
      `SELECT loan_id
       FROM loan_journeys
       WHERE stage = 'DISBURSED'
       ORDER BY updated_at DESC, id DESC
       LIMIT 500`
    );
    for (const row of rows) {
      const loanId = String(row.loan_id || '').trim();
      if (loanId) loanIds.push(loanId);
    }
  }

  const results = [];
  for (const loanId of loanIds) {
    try {
      const result = await service.syncLoanOperationalState(loanId);
      results.push({ loanId, ok: true, result });
    } catch (error) {
      results.push({ loanId, ok: false, error: error.message });
    }
  }

  const summary = {
    total: results.length,
    ok: results.filter((item) => item.ok).length,
    failed: results.filter((item) => !item.ok).length
  };

  console.log(JSON.stringify({ summary, results }, null, 2));
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error.stack || error.message);
    process.exit(1);
  });


// Re-runs the current salary engine over stored AA batches and refreshes cams_salary_profiles.
//
// Rows written by the old engine carry figures the BRE no longer stands behind (a single bare
// transfer, a year-old credit, a UPI credit), and no detection mode / confidence / rejection
// reason. The admin "Salary" listing and the BRE's no-statement fallback both read this table,
// so it has to say what the engine says now.
//
//   node scripts/backfill-salary-profiles.js            # dry run, last 90 days, prints a summary
//   node scripts/backfill-salary-profiles.js --days 365
//   node scripts/backfill-salary-profiles.js --batch 544
//   node scripts/backfill-salary-profiles.js --apply    # actually UPDATE the profile rows
//
// Inputs mirror the live ingest: declared employer / band from user_salary_hints, the account
// holder's name from users, and the batch's created_at as the reference date. Nothing is
// printed that identifies a customer.
require('dotenv').config({ path: __dirname + '/../.env', quiet: true });
const mysql = require('mysql2/promise');
const { analyzeAaSalaryDetailed, normalizeSalaryBracketRange } = require('../businessRules/salaryRuleEngine');

const args = process.argv.slice(2);
const readArg = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] != null ? args[index + 1] : fallback;
};
const APPLY = args.includes('--apply');
const DAYS = Number(readArg('--days', 90)) || 90;
const ONLY_BATCH = Number(readArg('--batch', 0)) || null;
const CONFIDENCE_RANK = { HIGH: 3, MEDIUM: 2, LOW: 1 };

function pickBestAccount(results) {
  const found = results.filter((item) => item.detailed.salary);
  if (!found.length) {
    const explained = [...results].sort((a, b) => (b.detailed.dataCoverage?.transactionCount || 0) - (a.detailed.dataCoverage?.transactionCount || 0))[0] || null;
    return { account: explained?.account || null, salary: null, rejectionReason: explained?.detailed?.rejectionReason || 'NO_TRANSACTIONS' };
  }
  found.sort((a, b) => {
    const ca = CONFIDENCE_RANK[a.detailed.salary.confidence] || 0;
    const cb = CONFIDENCE_RANK[b.detailed.salary.confidence] || 0;
    if (cb !== ca) return cb - ca;
    const wa = Number(a.detailed.salary.salaryWindowMonths || 0);
    const wb = Number(b.detailed.salary.salaryWindowMonths || 0);
    if (wb !== wa) return wb - wa;
    const da = new Date(a.detailed.salary.latestSalaryDate || 0).getTime();
    const dbb = new Date(b.detailed.salary.latestSalaryDate || 0).getTime();
    if (dbb !== da) return dbb - da;
    return (b.detailed.salary.monthlySalary || 0) - (a.detailed.salary.monthlySalary || 0);
  });
  return { account: found[0].account, salary: found[0].detailed.salary, rejectionReason: null };
}

async function run() {
  const config = { host: process.env.DB_HOST, user: process.env.DB_USER, password: process.env.DB_PASSWORD, port: process.env.DB_PORT || 3306 };
  const app = await mysql.createConnection({ ...config, database: process.env.DB_NAME });
  const webhook = await mysql.createConnection({ ...config, database: process.env.GENERAL_WEBHOOK_DB_NAME });

  const [columns] = await webhook.query('SHOW COLUMNS FROM cams_salary_profiles');
  const columnNames = new Set(columns.map((row) => row.Field));
  for (const required of ['salary_window_months', 'salary_detection_mode', 'salary_confidence', 'salary_rejection_reason']) {
    if (!columnNames.has(required)) {
      console.error(`cams_salary_profiles.${required} is missing — start the backend once (it adds the columns) before running this.`);
      process.exit(1);
    }
  }

  const [profiles] = await webhook.query(
    `SELECT p.id, p.batch_id, p.mobile_number, p.pan_number, p.full_name, p.salary_amount, p.salary_detection_mode, p.salary_rejection_reason, b.created_at
     FROM cams_salary_profiles p
     INNER JOIN cams_processed_data_batches b ON b.id = p.batch_id
     WHERE ${ONLY_BATCH ? 'p.batch_id = ?' : 'b.created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)'}
     ORDER BY p.batch_id DESC, p.id DESC`,
    [ONLY_BATCH || DAYS]
  );
  console.log(`${APPLY ? 'APPLY' : 'DRY RUN'}: ${profiles.length} profile row(s) ${ONLY_BATCH ? `for batch ${ONLY_BATCH}` : `from the last ${DAYS} days`}`);

  const summary = { unchanged: 0, amountChanged: 0, newlyRejected: 0, newlyFound: 0, modeFilled: 0, noTransactions: 0, updated: 0 };
  const reasons = {};
  for (const profile of profiles) {
    const mobile = String(profile.mobile_number || '').trim();
    const [accounts] = await webhook.query('SELECT id, acc_type, account_number_masked, bank_name FROM cams_processed_accounts WHERE batch_id = ? ORDER BY entity_index ASC', [profile.batch_id]);
    const [hints] = mobile ? await app.query('SELECT company_name, salary_bracket FROM user_salary_hints WHERE mobile_number = ? ORDER BY updated_at DESC, id DESC LIMIT 1', [mobile]) : [[]];
    const [users] = mobile ? await app.query('SELECT full_name FROM users WHERE mobile_number = ? ORDER BY id DESC LIMIT 1', [mobile]) : [[]];
    const options = {
      hintCompanyName: hints[0]?.company_name || null,
      hintSalaryBracket: normalizeSalaryBracketRange(hints[0]?.salary_bracket),
      customerName: users[0]?.full_name || profile.full_name || null,
      referenceDate: profile.created_at
    };
    const results = [];
    for (const account of accounts) {
      const [rows] = await webhook.query(
        `SELECT transaction_timestamp, txn_type, amount, classification, counter_party, narration, purpose, txn_mode, instrument
         FROM cams_processed_transactions WHERE account_id = ? ORDER BY transaction_timestamp DESC, id DESC`,
        [account.id]
      );
      const transactions = rows.map((row) => ({
        transactionTimestamp: row.transaction_timestamp, txnType: row.txn_type, amount: row.amount, classification: row.classification,
        counterParty: row.counter_party, narration: row.narration, purpose: row.purpose, txnMode: row.txn_mode, instrument: row.instrument
      }));
      results.push({ account, detailed: analyzeAaSalaryDetailed(transactions, options) });
    }
    if (!results.length) { summary.noTransactions += 1; continue; }
    const best = pickBestAccount(results);
    const next = {
      salary_amount: best.salary ? best.salary.monthlySalary : null,
      latest_salary_amount: best.salary ? best.salary.latestSalaryAmount : null,
      latest_salary_date: best.salary ? best.salary.latestSalaryDate : null,
      latest_salary_narration: best.salary ? best.salary.latestSalaryNarration : null,
      salary_credit_count: best.salary ? (best.salary.salaryCreditCountLastWindowMonths || 0) : 0,
      salary_window_months: best.salary ? (best.salary.salaryWindowMonths || 0) : 0,
      salary_detection_mode: best.salary ? best.salary.salaryDetectionMode : null,
      salary_confidence: best.salary ? best.salary.confidence : null,
      salary_rejection_reason: best.rejectionReason
    };
    const oldAmount = profile.salary_amount != null ? Number(profile.salary_amount) : null;
    const newAmount = next.salary_amount != null ? Number(next.salary_amount) : null;
    if (oldAmount != null && newAmount == null) { summary.newlyRejected += 1; reasons[next.salary_rejection_reason] = (reasons[next.salary_rejection_reason] || 0) + 1; }
    else if (oldAmount == null && newAmount != null) summary.newlyFound += 1;
    else if (oldAmount != null && newAmount != null && Math.abs(oldAmount - newAmount) >= 1) summary.amountChanged += 1;
    else if (!profile.salary_detection_mode && next.salary_detection_mode) summary.modeFilled += 1;
    else summary.unchanged += 1;
    if (process.env.VERBOSE) {
      console.log(`batch ${profile.batch_id}: ${oldAmount ?? '-'} ${profile.salary_detection_mode || '(no mode)'} -> ${newAmount ?? '-'} ${next.salary_detection_mode || next.salary_rejection_reason}`);
    }
    if (APPLY) {
      await webhook.query(
        `UPDATE cams_salary_profiles
         SET salary_amount = ?, latest_salary_amount = ?, latest_salary_date = ?, latest_salary_narration = ?, salary_credit_count = ?,
             salary_window_months = ?, salary_detection_mode = ?, salary_confidence = ?, salary_rejection_reason = ?
         WHERE id = ?`,
        [next.salary_amount, next.latest_salary_amount, next.latest_salary_date, next.latest_salary_narration, next.salary_credit_count,
          next.salary_window_months, next.salary_detection_mode, next.salary_confidence, next.salary_rejection_reason, profile.id]
      );
      summary.updated += 1;
    }
  }
  console.log('summary:', JSON.stringify(summary));
  if (Object.keys(reasons).length) console.log('newly rejected by reason:', JSON.stringify(reasons));
  if (!APPLY) console.log('dry run — re-run with --apply to write these rows.');
  await app.end();
  await webhook.end();
}

run().catch((error) => { console.error('backfill failed:', error.message); process.exit(1); });

#!/usr/bin/env node
/*
 * Delete only loan-related data for a user by mobile number.
 * This script NEVER deletes from `users`.
 *
 * Usage:
 *   node backend/scripts/delete-user-loans-only.js --mobile 8986566181 --dry-run
 *   node backend/scripts/delete-user-loans-only.js --mobile 8986566181 --execute
 */

const db = require('../db');

function parseArgs(argv) {
  const args = { mobile: '', execute: false, dryRun: true };
  for (let i = 2; i < argv.length; i += 1) {
    const token = String(argv[i] || '').trim();
    if (token === '--mobile' || token === '-m') {
      args.mobile = String(argv[i + 1] || '').trim();
      i += 1;
      continue;
    }
    if (token === '--execute') {
      args.execute = true;
      args.dryRun = false;
      continue;
    }
    if (token === '--dry-run') {
      args.dryRun = true;
      args.execute = false;
      continue;
    }
  }
  return args;
}

function quoted(name) {
  return `\`${String(name).replace(/`/g, '``')}\``;
}

async function tableExists(table) {
  const rows = await db.query(
    `SELECT COUNT(*) AS c
     FROM INFORMATION_SCHEMA.TABLES
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
    [table]
  );
  return Number(rows?.[0]?.c || 0) > 0;
}

async function tableColumns(table) {
  const rows = await db.query(
    `SELECT COLUMN_NAME
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
    [table]
  );
  return new Set(rows.map((r) => String(r.COLUMN_NAME || '').trim()));
}

async function getUserIdsByMobile(mobile) {
  const rows = await db.query(
    `SELECT id
     FROM users
     WHERE mobile_number = ?`,
    [mobile]
  );
  return rows
    .map((r) => Number(r.id))
    .filter((id) => Number.isFinite(id) && id > 0);
}

async function getLoanIds({ mobile, userIds }) {
  const loanIds = new Set();
  const userPlaceholders = userIds.map(() => '?').join(',');

  const collect = async (sql, params) => {
    const rows = await db.query(sql, params);
    for (const row of rows) {
      const loanId = String(row.loan_id || '').trim();
      if (loanId) loanIds.add(loanId);
    }
  };

  if (userIds.length) {
    await collect(
      `SELECT loan_id FROM loan_applications WHERE user_id IN (${userPlaceholders})`,
      userIds
    );
    await collect(
      `SELECT loan_id FROM loan_journeys WHERE user_id IN (${userPlaceholders})`,
      userIds
    );
  }
  await collect(`SELECT loan_id FROM loan_journeys WHERE mobile_number = ?`, [mobile]);

  return [...loanIds];
}

function buildLoanWhere({ mobile, userIds, loanIds }, columns, options = {}) {
  const clauses = [];
  const params = [];

  if (!options.skipLoanId && columns.has('loan_id') && loanIds.length) {
    clauses.push(`loan_id IN (${loanIds.map(() => '?').join(',')})`);
    params.push(...loanIds);
  }
  if (!options.skipUserId && columns.has('user_id') && userIds.length) {
    clauses.push(`user_id IN (${userIds.map(() => '?').join(',')})`);
    params.push(...userIds);
  }
  if (!options.skipMobile && columns.has('mobile_number')) {
    clauses.push(`mobile_number = ?`);
    params.push(mobile);
  }

  return { whereSql: clauses.join(' OR '), params };
}

async function runDelete(table, whereSql, params, mode) {
  const exists = await tableExists(table);
  if (!exists) {
    return { table, skipped: true, reason: 'table_missing' };
  }
  const countSql = `SELECT COUNT(*) AS c FROM ${quoted(table)} WHERE ${whereSql}`;
  const beforeRows = await db.query(countSql, params);
  const before = Number(beforeRows?.[0]?.c || 0);

  if (before <= 0) {
    return { table, before, deleted: 0, after: 0 };
  }

  if (mode === 'dry-run') {
    return { table, before, deleted: 0, after: before, dryRun: true };
  }

  const deleteSql = `DELETE FROM ${quoted(table)} WHERE ${whereSql}`;
  const deleteResult = await db.execute(deleteSql, params);
  const deleted = Number(deleteResult?.affectedRows || 0);
  const afterRows = await db.query(countSql, params);
  const after = Number(afterRows?.[0]?.c || 0);
  return { table, before, deleted, after };
}

async function main() {
  const args = parseArgs(process.argv);
  const mobile = String(args.mobile || '').replace(/\D/g, '');
  if (mobile.length < 10) {
    throw new Error('Provide valid mobile with --mobile <10+ digits>');
  }

  const mode = args.execute ? 'execute' : 'dry-run';
  const userIds = await getUserIdsByMobile(mobile);
  const loanIds = await getLoanIds({ mobile, userIds });

  const baseScope = { mobile, userIds, loanIds };

  // Order matters for FK safety.
  const rules = [
    { table: 'payment_allocations', whereOptions: { skipMobile: true } },
    { table: 'payment_transactions', whereOptions: {} },
    { table: 'payment_link_requests', whereOptions: { skipLoanId: true } },
    { table: 'sanction_email_retry_jobs', whereOptions: { skipMobile: true } },
    { table: 'sanction_letter_documents', whereOptions: { skipMobile: true } },
    { table: 'sanction_letter_links', whereOptions: { skipMobile: true } },
    { table: 'loan_disbursals', whereOptions: {} },
    { table: 'loan_accounts', whereOptions: { skipMobile: true } },
    { table: 'collection_cases', whereOptions: {} },
    { table: 'loan_ledger_entries', whereOptions: { skipMobile: true } },
    { table: 'journey_step_events', whereOptions: {} },
    { table: 'client_communications', whereOptions: { skipLoanId: true } },
    { table: 'loan_journeys', whereOptions: {} },
    { table: 'loan_application_progress', whereOptions: { skipLoanId: true } },
    { table: 'loan_applications', whereOptions: { skipMobile: true } }
  ];

  const results = [];
  for (const rule of rules) {
    // eslint-disable-next-line no-await-in-loop
    const exists = await tableExists(rule.table);
    if (!exists) {
      results.push({ table: rule.table, skipped: true, reason: 'table_missing' });
      // eslint-disable-next-line no-continue
      continue;
    }
    // eslint-disable-next-line no-await-in-loop
    const columns = await tableColumns(rule.table);
    const where = buildLoanWhere(baseScope, columns, rule.whereOptions || {});
    if (!where.whereSql) {
      results.push({ table: rule.table, skipped: true, reason: 'no_scope' });
      // eslint-disable-next-line no-continue
      continue;
    }
    try {
      // eslint-disable-next-line no-await-in-loop
      const result = await runDelete(rule.table, where.whereSql, where.params, mode);
      results.push(result);
    } catch (error) {
      results.push({
        table: rule.table,
        error: error.message || String(error)
      });
    }
  }

  const userStillExists = await db.query(
    `SELECT id, full_name, mobile_number
     FROM users
     WHERE mobile_number = ?`,
    [mobile]
  );

  const summary = results.reduce((acc, item) => {
    acc.before += Number(item.before || 0);
    acc.deleted += Number(item.deleted || 0);
    acc.after += Number(item.after || 0);
    if (item.error) acc.errors += 1;
    return acc;
  }, { before: 0, deleted: 0, after: 0, errors: 0 });

  // eslint-disable-next-line no-console
  console.log(JSON.stringify({
    mobile,
    mode,
    userIds,
    loanIds,
    userPreserved: userStillExists.length > 0,
    summary,
    results
  }, null, 2));
}

main().catch((error) => {
  // eslint-disable-next-line no-console
  console.error(error.message || String(error));
  process.exit(1);
});

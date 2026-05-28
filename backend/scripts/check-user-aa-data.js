#!/usr/bin/env node
/*
 * Check AA-related data presence for a user by mobile number.
 *
 * Usage:
 *   node backend/scripts/check-user-aa-data.js --mobile 8890802467
 */

const db = require('../db');

function parseArgs(argv) {
  const args = { mobile: '' };
  for (let i = 2; i < argv.length; i += 1) {
    const token = String(argv[i] || '').trim();
    if (token === '--mobile' || token === '-m') {
      args.mobile = String(argv[i + 1] || '').trim();
      i += 1;
    }
  }
  return args;
}

function quoted(name) {
  return `\`${String(name).replace(/`/g, '``')}\``;
}

async function tableExists(database, table) {
  const rows = await db.queryOnDatabase(
    database,
    `SELECT COUNT(*) AS c
     FROM INFORMATION_SCHEMA.TABLES
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
    [database, table]
  );
  return Number(rows?.[0]?.c || 0) > 0;
}

async function runCountRule({ database, table, whereSql, params }) {
  const exists = await tableExists(database, table);
  if (!exists) return { database, table, exists: false, count: 0 };

  const sql = `SELECT COUNT(*) AS c FROM ${quoted(table)} WHERE ${whereSql}`;
  const rows = await db.queryOnDatabase(database, sql, params);
  return { database, table, exists: true, count: Number(rows?.[0]?.c || 0) };
}

async function main() {
  const args = parseArgs(process.argv);
  const mobile = String(args.mobile || '').replace(/\D/g, '');
  if (mobile.length < 10) {
    throw new Error('Provide valid mobile with --mobile <10+ digits>');
  }

  const mobileLike = `%${mobile}%`;
  const customerLike = `${mobile}@%`;

  const rules = [
    {
      database: 'general_webhook',
      table: 'general_webhook_logs',
      whereSql: `JSON_UNQUOTE(JSON_EXTRACT(payload, '$.customerId')) LIKE ? OR CAST(payload AS CHAR) LIKE ?`,
      params: [customerLike, mobileLike]
    },
    {
      database: 'general_webhook',
      table: 'cams_webhook_events',
      whereSql: `customer_id LIKE ? OR CAST(body_json AS CHAR) LIKE ? OR CAST(query_json AS CHAR) LIKE ?`,
      params: [customerLike, mobileLike, mobileLike]
    },
    {
      database: 'general_webhook',
      table: 'cams_salary_profiles',
      whereSql: `customer_id LIKE ? OR mobile_number = ?`,
      params: [customerLike, mobile]
    },
    {
      database: 'general_webhook',
      table: 'cams_push_data_records',
      whereSql: `customer_id LIKE ? OR mobile_number = ? OR CAST(CONCAT_WS('', consent_id, consent_handle, clienttxnid, txnid, raw_data_detail_json, json_data_json) AS CHAR) LIKE ?`,
      params: [customerLike, mobile, mobileLike]
    },
    {
      database: 'livekiosk',
      table: 'moneyone_sessions',
      whereSql: `mobile_number = ? OR CAST(CONCAT_WS('', mobile_number, consent_handle, consent_id, session_id, fi_request_id, request_payload, response_payload, analysis_payload) AS CHAR) LIKE ?`,
      params: [mobile, mobileLike]
    },
    {
      database: 'livekiosk',
      table: 'moneyone_consent_logs',
      whereSql: `mobile_number = ? OR CAST(CONCAT_WS('', mobile_number, email, consent_handle, consent_id, request_payload, response_payload) AS CHAR) LIKE ?`,
      params: [mobile, mobileLike]
    },
    {
      database: 'livekiosk',
      table: 'moneyone_fi_data_logs',
      whereSql: `mobile_number = ? OR CAST(CONCAT_WS('', mobile_number, email, consent_handle, consent_id, session_id, fi_request_id, request_payload, response_payload, analysis_payload) AS CHAR) LIKE ?`,
      params: [mobile, mobileLike]
    },
    {
      database: 'livekiosk',
      table: 'moneyone_webhook_logs',
      whereSql: `CAST(CONCAT_WS('', consent_handle, consent_id, event_type, event_status, vua, account_id, product_id, session_id, payload) AS CHAR) LIKE ?`,
      params: [mobileLike]
    },
    {
      database: 'general_webhook',
      table: 'account_aggregator',
      whereSql: `mobile_number = ? OR CAST(CONCAT_WS('', mobile_number, consent_handle, consent_id, session_id, request_payload, response_payload, headers_json, current_url, redirect_target) AS CHAR) LIKE ?`,
      params: [mobile, mobileLike]
    },
    {
      database: 'livekiosk',
      table: 'offer_decision_audit_logs',
      whereSql: `mobile_number = ? OR CAST(CONCAT_WS('', underwriting_snapshot, decision_payload, shadow_decision_payload, metadata) AS CHAR) LIKE ?`,
      params: [mobile, mobileLike]
    }
  ];

  const results = [];
  for (const rule of rules) {
    try {
      // eslint-disable-next-line no-await-in-loop
      results.push(await runCountRule(rule));
    } catch (error) {
      results.push({
        database: rule.database,
        table: rule.table,
        exists: true,
        count: 0,
        error: error.message || String(error)
      });
    }
  }

  const summary = results.reduce((acc, row) => {
    acc.total += Number(row.count || 0);
    if (row.error) acc.errors += 1;
    return acc;
  }, { total: 0, errors: 0 });

  // eslint-disable-next-line no-console
  console.log(JSON.stringify({
    mobile,
    aaDataPresent: summary.total > 0,
    summary,
    results
  }, null, 2));
}

main().catch((error) => {
  // eslint-disable-next-line no-console
  console.error(error.message || String(error));
  process.exit(1);
});


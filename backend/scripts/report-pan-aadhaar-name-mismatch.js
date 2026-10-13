#!/usr/bin/env node
/**
 * Read-only report: customers whose e-Aadhaar name does not match their PAN name.
 *
 * Uses the same strict rule the KYC gate uses (services/identityNameMatch.js namesMatch), so the
 * count is exactly the set of customers loan-initiate would reject with "Verified Aadhaar details
 * do not match this account holder".
 *
 * Usage (on the server, from kiosk-frontend/backend):
 *   node scripts/report-pan-aadhaar-name-mismatch.js                # summary + first 50 mismatches
 *   node scripts/report-pan-aadhaar-name-mismatch.js --csv out.csv  # also write every mismatch to a CSV
 *   node scripts/report-pan-aadhaar-name-mismatch.js --since 2026-09-01   # only Aadhaar verified on/after a date
 *   node scripts/report-pan-aadhaar-name-mismatch.js --show 200     # print more rows
 *
 * One pair per customer: their latest usable e-Aadhaar (name present, not the "customer"
 * placeholder) against their latest PAN record with a name. Mobiles are compared on the last 10
 * digits so +91 prefixes do not split a customer in two.
 */
require('dotenv').config({ path: __dirname + '/../.env', quiet: true });
const fs = require('fs');
const mysql = require('mysql2/promise');
const { namesMatch, identityNameWords } = require('../services/identityNameMatch');

const args = process.argv.slice(2);
const readArg = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
};
const csvPath = readArg('--csv');
const since = readArg('--since');
const showRows = Math.max(0, Number.parseInt(readArg('--show') || '50', 10) || 50);

const csvCell = (value) => {
  const text = value == null ? '' : String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

(async () => {
  const connection = await mysql.createConnection({
    host: process.env.DB_HOST,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    port: process.env.DB_PORT || 3306
  });

  const params = [];
  const sinceSql = since ? 'AND a.updated_at >= ?' : '';
  if (since) params.push(since);

  const [rows] = await connection.query(
    `SELECT
        u.id AS user_id,
        u.mobile_number,
        u.full_name AS user_name,
        p.pan,
        p.fullname AS pan_name,
        p.dob AS pan_dob,
        a.name AS aadhaar_name,
        a.dob AS aadhaar_dob,
        a.aadhaar_last4,
        a.updated_at AS aadhaar_verified_at
     FROM users u
     JOIN pan_details p ON p.id = (
        SELECT p2.id FROM pan_details p2
        WHERE (p2.user_id = u.id
               OR RIGHT(REGEXP_REPLACE(COALESCE(p2.mobile_number, ''), '[^0-9]', ''), 10)
                  = RIGHT(REGEXP_REPLACE(COALESCE(u.mobile_number, ''), '[^0-9]', ''), 10))
          AND p2.fullname IS NOT NULL AND TRIM(p2.fullname) <> ''
        ORDER BY p2.verified_at DESC, p2.id DESC
        LIMIT 1)
     JOIN e_aadhaar_verifications a ON a.id = (
        SELECT a2.id FROM e_aadhaar_verifications a2
        WHERE (a2.user_id = u.id
               OR RIGHT(REGEXP_REPLACE(COALESCE(a2.mobile_number, ''), '[^0-9]', ''), 10)
                  = RIGHT(REGEXP_REPLACE(COALESCE(u.mobile_number, ''), '[^0-9]', ''), 10))
          AND a2.aadhaar_last4 IS NOT NULL
          AND a2.name IS NOT NULL AND TRIM(a2.name) <> ''
          AND LOWER(TRIM(a2.name)) <> 'customer'
        ORDER BY a2.updated_at DESC, a2.id DESC
        LIMIT 1)
     WHERE 1 = 1 ${sinceSql}
     ORDER BY a.updated_at DESC`,
    params
  );
  await connection.end();

  const mismatches = [];
  let exact = 0;
  let matchedByRule = 0;
  for (const row of rows) {
    const panWords = identityNameWords(row.pan_name).join(' ');
    const aadhaarWords = identityNameWords(row.aadhaar_name).join(' ');
    if (panWords && panWords === aadhaarWords) {
      exact += 1;
    } else if (namesMatch(row.pan_name, row.aadhaar_name)) {
      matchedByRule += 1;
    } else {
      mismatches.push(row);
    }
  }

  console.log(`Customers with both a PAN name and an e-Aadhaar name${since ? ` (Aadhaar since ${since})` : ''}: ${rows.length}`);
  console.log(`  exact same name            : ${exact}`);
  console.log(`  different spelling, matched: ${matchedByRule}`);
  console.log(`  NAME MISMATCH (KYC blocks) : ${mismatches.length}`);
  console.log('');

  const header = ['user_id', 'mobile_number', 'pan', 'pan_name', 'aadhaar_name', 'pan_dob', 'aadhaar_dob', 'aadhaar_last4', 'aadhaar_verified_at'];
  if (mismatches.length) {
    console.log(`First ${Math.min(showRows, mismatches.length)} mismatches (user_id | mobile | PAN name | Aadhaar name | Aadhaar verified at):`);
    for (const row of mismatches.slice(0, showRows)) {
      const at = row.aadhaar_verified_at ? new Date(row.aadhaar_verified_at).toISOString().slice(0, 10) : '';
      console.log(`  ${row.user_id} | ${row.mobile_number} | ${row.pan_name} | ${row.aadhaar_name} | ${at}`);
    }
  }

  if (csvPath) {
    const lines = [header.join(',')];
    for (const row of mismatches) {
      lines.push(header.map((key) => csvCell(key === 'aadhaar_verified_at' && row[key] ? new Date(row[key]).toISOString() : row[key])).join(','));
    }
    fs.writeFileSync(csvPath, lines.join('\n') + '\n', 'utf8');
    console.log(`\nWrote ${mismatches.length} mismatch rows to ${csvPath}`);
  }
})().catch((error) => {
  console.error('Report failed:', error.message);
  process.exit(1);
});

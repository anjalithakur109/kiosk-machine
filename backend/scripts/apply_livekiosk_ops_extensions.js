const mysql = require('mysql2/promise');
const { loadEnv } = require('../loadEnv');

loadEnv();

async function createConnection() {
  let password = String(process.env.DB_PASSWORD || '').trim();
  if (password.startsWith("'") && password.endsWith("'")) password = password.slice(1, -1);
  if (password.startsWith('"') && password.endsWith('"')) password = password.slice(1, -1);

  return mysql.createConnection({
    host: String(process.env.DB_HOST || '').trim(),
    port: Number.parseInt(process.env.DB_PORT || '3306', 10) || 3306,
    user: String(process.env.DB_USER || '').trim(),
    password,
    database: String(process.env.DB_NAME || '').trim(),
    multipleStatements: true
  });
}

async function columnExists(connection, tableName, columnName) {
  const [rows] = await connection.query(
    `SELECT 1
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = ?
       AND COLUMN_NAME = ?
     LIMIT 1`,
    [tableName, columnName]
  );
  return rows.length > 0;
}

async function ensureColumn(connection, tableName, columnName, definitionSql) {
  const exists = await columnExists(connection, tableName, columnName);
  if (exists) return false;
  await connection.query(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${definitionSql}`);
  return true;
}

async function ensureIndex(connection, tableName, indexName, indexSql) {
  const [rows] = await connection.query(
    `SELECT 1
     FROM INFORMATION_SCHEMA.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = ?
       AND INDEX_NAME = ?
     LIMIT 1`,
    [tableName, indexName]
  );
  if (rows.length) return false;
  await connection.query(`ALTER TABLE ${tableName} ADD ${indexSql}`);
  return true;
}

async function ensureEnumValue(connection, tableName, columnName, enumSql, enumValue) {
  const [rows] = await connection.query(
    `SELECT COLUMN_TYPE
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = ?
       AND COLUMN_NAME = ?
     LIMIT 1`,
    [tableName, columnName]
  );
  const columnType = String(rows[0]?.COLUMN_TYPE || '').toUpperCase();
  if (columnType.includes(String(enumValue || '').toUpperCase())) return false;
  await connection.query(`ALTER TABLE ${tableName} MODIFY COLUMN ${columnName} ${enumSql}`);
  return true;
}

async function ensureTable(connection, createSql) {
  await connection.query(createSql);
}

async function ensureView(connection, viewName, viewSql) {
  await connection.query(`DROP VIEW IF EXISTS ${viewName}`);
  await connection.query(viewSql);
}

async function main() {
  const connection = await createConnection();
  const summary = {
    columnsAdded: [],
    tablesEnsured: [],
    indexesAdded: [],
    viewsRefreshed: []
  };

  try {
    await ensureTable(connection, `
      CREATE TABLE IF NOT EXISTS journey_step_events (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NULL,
        mobile_number VARCHAR(15) NULL,
        pan_number VARCHAR(10) NULL,
        loan_id VARCHAR(32) NULL,
        step_code VARCHAR(64) NOT NULL,
        step_number INT NOT NULL DEFAULT 1,
        event_type ENUM('ENTERED','SUBMITTED','VERIFIED','FAILED','SAVED','RESUMED','COMPLETED') NOT NULL,
        event_status ENUM('SUCCESS','FAILED','PENDING') NOT NULL DEFAULT 'SUCCESS',
        error_code VARCHAR(64) NULL,
        event_message VARCHAR(255) NULL,
        request_payload JSON NULL,
        response_payload JSON NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_journey_step_events_user (user_id),
        INDEX idx_journey_step_events_mobile (mobile_number),
        INDEX idx_journey_step_events_pan (pan_number),
        INDEX idx_journey_step_events_loan (loan_id),
        INDEX idx_journey_step_events_step (step_code, step_number),
        INDEX idx_journey_step_events_created (created_at)
      )
    `);
    summary.tablesEnsured.push('journey_step_events');

    await ensureTable(connection, `
      CREATE TABLE IF NOT EXISTS support_cases (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NULL,
        mobile_number VARCHAR(15) NULL,
        pan_number VARCHAR(10) NULL,
        loan_id VARCHAR(32) NULL,
        case_type ENUM('LOGIN','KYC','DIGILOCKER','FACE_MATCH','BANK_VERIFICATION','LOAN_JOURNEY','DISBURSAL','PAYMENT','COLLECTIONS','OTHER') NOT NULL DEFAULT 'OTHER',
        priority ENUM('LOW','MEDIUM','HIGH','CRITICAL') NOT NULL DEFAULT 'MEDIUM',
        status ENUM('OPEN','IN_PROGRESS','WAITING_ON_CUSTOMER','RESOLVED','CLOSED') NOT NULL DEFAULT 'OPEN',
        summary VARCHAR(255) NOT NULL,
        details TEXT NULL,
        assigned_to VARCHAR(120) NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        resolved_at DATETIME NULL,
        INDEX idx_support_cases_user (user_id),
        INDEX idx_support_cases_mobile (mobile_number),
        INDEX idx_support_cases_pan (pan_number),
        INDEX idx_support_cases_loan (loan_id),
        INDEX idx_support_cases_status (status),
        INDEX idx_support_cases_priority (priority)
      )
    `);
    summary.tablesEnsured.push('support_cases');

    await ensureTable(connection, `
      CREATE TABLE IF NOT EXISTS payment_allocations (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        payment_transaction_id INT NOT NULL,
        loan_id VARCHAR(32) NOT NULL,
        allocation_type ENUM('PRINCIPAL','INTEREST','PROCESSING_FEE','GST','PENALTY','OTHER','EXTRA') NOT NULL,
        allocated_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_payment_allocations_txn (payment_transaction_id),
        INDEX idx_payment_allocations_loan (loan_id),
        INDEX idx_payment_allocations_type (allocation_type),
        CONSTRAINT fk_payment_allocations_payment_txn
          FOREIGN KEY (payment_transaction_id) REFERENCES payment_transactions(id)
          ON DELETE CASCADE
      )
    `);
    summary.tablesEnsured.push('payment_allocations');

    if (await ensureEnumValue(
      connection,
      'payment_allocations',
      'allocation_type',
      "ENUM('PRINCIPAL','INTEREST','PROCESSING_FEE','GST','PENALTY','OTHER','EXTRA') NOT NULL",
      'EXTRA'
    )) {
      summary.columnsAdded.push('payment_allocations.allocation_type:EXTRA');
    }

    await ensureTable(connection, `
      CREATE TABLE IF NOT EXISTS collection_cases (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NULL,
        loan_id VARCHAR(32) NOT NULL,
        status ENUM('OPEN','IN_PROGRESS','PROMISE_TO_PAY','RESOLVED','CLOSED','LEGAL') NOT NULL DEFAULT 'OPEN',
        bucket_code VARCHAR(32) NULL,
        days_past_due INT NOT NULL DEFAULT 0,
        total_outstanding DECIMAL(15,2) NOT NULL DEFAULT 0,
        principal_outstanding DECIMAL(15,2) NOT NULL DEFAULT 0,
        interest_outstanding DECIMAL(15,2) NOT NULL DEFAULT 0,
        charges_outstanding DECIMAL(15,2) NOT NULL DEFAULT 0,
        customer_name VARCHAR(255) NULL,
        mobile_number VARCHAR(20) NULL,
        pan_number VARCHAR(10) NULL,
        aadhaar_last4 VARCHAR(4) NULL,
        disbursed_at DATETIME NULL,
        due_date DATE NULL,
        sanctioned_amount DECIMAL(15,2) NULL,
        disbursed_amount DECIMAL(15,2) NULL,
        interest_rate_value DECIMAL(8,5) NULL,
        interest_rate_unit VARCHAR(16) NULL,
        interest_amount DECIMAL(15,2) NULL,
        penalty_rate_value DECIMAL(8,5) NULL,
        penalty_rate_unit VARCHAR(16) NULL,
        penalty_amount DECIMAL(15,2) NULL,
        assigned_to VARCHAR(120) NULL,
        last_contact_at DATETIME NULL,
        next_follow_up_at DATETIME NULL,
        notes TEXT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uniq_collection_cases_loan (loan_id),
        INDEX idx_collection_cases_user (user_id),
        INDEX idx_collection_cases_status (status),
        INDEX idx_collection_cases_bucket (bucket_code),
        INDEX idx_collection_cases_follow_up (next_follow_up_at)
      )
    `);
    summary.tablesEnsured.push('collection_cases');

    await ensureTable(connection, `
      CREATE TABLE IF NOT EXISTS collection_interactions (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        collection_case_id BIGINT NOT NULL,
        interaction_type ENUM('CALL','SMS','EMAIL','WHATSAPP','VISIT','NOTE') NOT NULL DEFAULT 'CALL',
        interaction_status ENUM('CONNECTED','NO_ANSWER','PROMISE_TO_PAY','REFUSED','FOLLOW_UP','RECORDED') NOT NULL DEFAULT 'RECORDED',
        interaction_summary VARCHAR(255) NULL,
        promise_to_pay_date DATE NULL,
        promise_to_pay_amount DECIMAL(15,2) NULL,
        agent_name VARCHAR(120) NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_collection_interactions_case (collection_case_id),
        INDEX idx_collection_interactions_status (interaction_status),
        CONSTRAINT fk_collection_interactions_case
          FOREIGN KEY (collection_case_id) REFERENCES collection_cases(id)
          ON DELETE CASCADE
      )
    `);
    summary.tablesEnsured.push('collection_interactions');

    for (const [tableName, columnName, definitionSql] of [
      ['loan_journeys', 'disbursed_at', 'DATETIME NULL'],
      ['loan_journeys', 'last_payment_at', 'DATETIME NULL'],
      ['loan_journeys', 'closed_at', 'DATETIME NULL'],
      ['loan_journeys', 'rejection_reason', 'VARCHAR(255) NULL'],
      ['loan_journeys', 'last_error_code', 'VARCHAR(64) NULL'],
      ['loan_journeys', 'last_error_message', 'VARCHAR(255) NULL'],
      ['loan_journeys', 'payment_status', `ENUM('UNPAID','PARTIAL','PAID') NOT NULL DEFAULT 'UNPAID'`],
      ['collection_cases', 'customer_name', 'VARCHAR(255) NULL'],
      ['collection_cases', 'mobile_number', 'VARCHAR(20) NULL'],
      ['collection_cases', 'pan_number', 'VARCHAR(10) NULL'],
      ['collection_cases', 'aadhaar_last4', 'VARCHAR(4) NULL'],
      ['collection_cases', 'disbursed_at', 'DATETIME NULL'],
      ['collection_cases', 'due_date', 'DATE NULL'],
      ['collection_cases', 'sanctioned_amount', 'DECIMAL(15,2) NULL'],
      ['collection_cases', 'disbursed_amount', 'DECIMAL(15,2) NULL'],
      ['collection_cases', 'interest_rate_value', 'DECIMAL(8,5) NULL'],
      ['collection_cases', 'interest_rate_unit', 'VARCHAR(16) NULL'],
      ['collection_cases', 'interest_amount', 'DECIMAL(15,2) NULL'],
      ['collection_cases', 'penalty_rate_value', 'DECIMAL(8,5) NULL'],
      ['collection_cases', 'penalty_rate_unit', 'VARCHAR(16) NULL'],
      ['collection_cases', 'penalty_amount', 'DECIMAL(15,2) NULL']
    ]) {
      const added = await ensureColumn(connection, tableName, columnName, definitionSql);
      if (added) summary.columnsAdded.push(`${tableName}.${columnName}`);
    }

    for (const [tableName, columnName, definitionSql] of [
      ['loan_application_progress', 'last_completed_step_code', 'VARCHAR(64) NULL'],
      ['loan_application_progress', 'last_completed_step_at', 'DATETIME NULL'],
      ['loan_application_progress', 'last_error_code', 'VARCHAR(64) NULL'],
      ['loan_application_progress', 'last_error_message', 'VARCHAR(255) NULL']
    ]) {
      const added = await ensureColumn(connection, tableName, columnName, definitionSql);
      if (added) summary.columnsAdded.push(`${tableName}.${columnName}`);
    }

    for (const [tableName, indexName, indexSql] of [
      ['loan_journeys', 'idx_loan_journeys_payment_status', 'INDEX idx_loan_journeys_payment_status (payment_status)'],
      ['loan_journeys', 'idx_loan_journeys_repayment_date', 'INDEX idx_loan_journeys_repayment_date (repayment_date)'],
      ['loan_application_progress', 'idx_loan_progress_status_step', 'INDEX idx_loan_progress_status_step (status, current_step)']
    ]) {
      const added = await ensureIndex(connection, tableName, indexName, indexSql);
      if (added) summary.indexesAdded.push(`${tableName}.${indexName}`);
    }

    await ensureView(connection, 'vw_support_client_overview', `
      CREATE VIEW vw_support_client_overview AS
      SELECT
        u.id AS user_id,
        u.full_name,
        u.mobile_number,
        u.pan_number,
        u.email,
        u.is_blocked,
        u.risk_level,
        lap.current_step,
        lap.last_completed_step_code,
        lap.last_completed_step_at,
        lap.status AS journey_progress_status,
        lap.updated_at AS journey_last_updated_at,
        lj.loan_id,
        lj.stage AS loan_stage,
        lj.payment_status,
        lj.sanctioned_amount,
        lj.final_disbursement,
        lj.total_repayment_amount,
        lj.repayment_date,
        lj.last_payment_at,
        lj.closed_at
      FROM users u
      LEFT JOIN (
        SELECT p1.*
        FROM loan_application_progress p1
        INNER JOIN (
          SELECT mobile_number, MAX(updated_at) AS max_updated_at
          FROM loan_application_progress
          GROUP BY mobile_number
        ) p2
          ON p1.mobile_number = p2.mobile_number
         AND p1.updated_at = p2.max_updated_at
      ) lap
        ON lap.user_id = u.id OR lap.mobile_number = u.mobile_number
      LEFT JOIN (
        SELECT l1.*
        FROM loan_journeys l1
        INNER JOIN (
          SELECT user_id, MAX(id) AS max_id
          FROM loan_journeys
          GROUP BY user_id
        ) l2
          ON l1.user_id = l2.user_id
         AND l1.id = l2.max_id
      ) lj
        ON lj.user_id = u.id
    `);
    summary.viewsRefreshed.push('vw_support_client_overview');

    await ensureView(connection, 'vw_support_incomplete_journeys', `
      CREATE VIEW vw_support_incomplete_journeys AS
      SELECT
        lap.id AS progress_id,
        lap.user_id,
        u.full_name,
        lap.mobile_number,
        lap.pan_number,
        lap.current_step,
        lap.last_completed_step_code,
        lap.last_completed_step_at,
        lap.last_error_code,
        lap.last_error_message,
        lap.status,
        lap.created_at,
        lap.updated_at,
        TIMESTAMPDIFF(MINUTE, lap.updated_at, NOW()) AS idle_minutes
      FROM loan_application_progress lap
      LEFT JOIN users u ON u.id = lap.user_id
      WHERE lap.status IN ('ACTIVE', 'CLEARED')
    `);
    summary.viewsRefreshed.push('vw_support_incomplete_journeys');

    const legacyFallbackInterestChargeExpr = `COALESCE(
      NULLIF(lj.total_interest_charge, 0),
      CASE
        WHEN la.loan_id IS NOT NULL THEN ROUND(COALESCE(la.loan_amount, 0) * 0.01 * COALESCE(NULLIF(lj.tenure_days, 0), COALESCE(NULLIF(la.tenure_months, 0), 1) * 30))
        ELSE 0
      END,
      0
    )`;

    const legacyFallbackRepaymentAmountExpr = `COALESCE(
      NULLIF(lj.total_repayment_amount, 0),
      ROUND(COALESCE(NULLIF(lj.sanctioned_amount, 0), la.loan_amount, 0) + ${legacyFallbackInterestChargeExpr})
    )`;

    await ensureView(connection, 'vw_collections_balance', `
      CREATE VIEW vw_collections_balance AS
      SELECT
        lj.id AS loan_journey_id,
        lj.loan_id,
        lj.user_id,
        u.full_name,
        u.full_name AS customer_name,
        u.mobile_number,
        lj.stage,
        lj.payment_status,
        lj.sanctioned_amount,
        COALESCE(lj.final_disbursement, lj.sanctioned_amount) AS disbursed_amount,
        lj.final_disbursement,
        ${legacyFallbackInterestChargeExpr} AS total_interest_charge,
        ${legacyFallbackRepaymentAmountExpr} AS total_repayment_amount,
        COALESCE(lj.tenure_days, 30) AS collection_tenure_days,
        COALESCE(SUM(CASE WHEN pt.status = 'SUCCESS' THEN pt.amount ELSE 0 END), 0) AS total_paid,
        COALESCE(SUM(CASE WHEN pa.allocation_type = 'PRINCIPAL' THEN pa.allocated_amount ELSE 0 END), 0) AS principal_paid,
        COALESCE(SUM(CASE WHEN pa.allocation_type = 'INTEREST' THEN pa.allocated_amount ELSE 0 END), 0) AS interest_paid,
        COALESCE(SUM(CASE WHEN pa.allocation_type IN ('PROCESSING_FEE','GST','PENALTY','OTHER') THEN pa.allocated_amount ELSE 0 END), 0) AS charges_paid,
        COALESCE(SUM(CASE WHEN pa.allocation_type = 'EXTRA' THEN pa.allocated_amount ELSE 0 END), 0) AS extra_paid,
        GREATEST(${legacyFallbackRepaymentAmountExpr} - COALESCE(SUM(CASE WHEN pt.status = 'SUCCESS' THEN pt.amount ELSE 0 END), 0), 0) AS total_outstanding,
        GREATEST(DATEDIFF(CURDATE(), STR_TO_DATE(lj.repayment_date, '%Y-%m-%d')), 0) AS days_past_due,
        lj.repayment_date AS due_date,
        lj.last_payment_at,
        lj.closed_at
      FROM loan_journeys lj
      LEFT JOIN users u ON u.id = lj.user_id
      LEFT JOIN loan_applications la ON la.loan_id = lj.loan_id
      LEFT JOIN payment_transactions pt ON pt.loan_id = lj.loan_id
      LEFT JOIN payment_allocations pa ON pa.payment_transaction_id = pt.id
      GROUP BY
        lj.id, lj.loan_id, lj.user_id, u.full_name, u.mobile_number, lj.stage, lj.payment_status,
        lj.sanctioned_amount, lj.final_disbursement, lj.total_interest_charge, lj.total_repayment_amount,
        lj.repayment_date, lj.last_payment_at, lj.closed_at, la.loan_amount, la.interest_rate, la.tenure_months
    `);
    summary.viewsRefreshed.push('vw_collections_balance');

    await ensureView(connection, 'vw_collection_queue', `
      CREATE VIEW vw_collection_queue AS
      SELECT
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
        b.collection_tenure_days,
        b.total_interest_charge,
        b.total_repayment_amount,
        b.due_date,
        b.total_paid,
        b.principal_paid,
        b.interest_paid,
        b.charges_paid,
        b.extra_paid,
        b.total_outstanding,
        b.days_past_due,
        CASE
          WHEN b.total_outstanding <= 0 THEN 'PAID'
          WHEN b.total_paid > 0 THEN 'PARTIAL'
          ELSE 'UNPAID'
        END AS payment_state,
        CASE
          WHEN b.days_past_due >= 90 THEN '90+'
          WHEN b.days_past_due >= 60 THEN '60+'
          WHEN b.days_past_due >= 30 THEN '30+'
          WHEN b.days_past_due > 0 THEN '1-29'
          ELSE 'CURRENT'
        END AS collection_bucket
      FROM vw_collections_balance b
      WHERE b.total_outstanding > 0
    `);
    summary.viewsRefreshed.push('vw_collection_queue');

    const [tableRows] = await connection.query(
      `SELECT COUNT(*) AS total
       FROM INFORMATION_SCHEMA.TABLES
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME IN (
           'journey_step_events',
           'support_cases',
           'payment_allocations',
           'collection_cases',
           'collection_interactions'
         )`
    );

    console.log(JSON.stringify({
      success: true,
      database: String(process.env.DB_NAME || '').trim(),
      ...summary,
      ensuredTableCount: Number(tableRows[0]?.total || 0)
    }, null, 2));
  } finally {
    await connection.end();
  }
}

main().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});

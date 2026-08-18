require('dotenv').config({ path: __dirname + '/../.env' });
const mysql = require('mysql2/promise');
const { analyzeAaSalaryTransactions } = require('../businessRules/salaryRuleEngine');
const { evaluateEligibilityDecision } = require('../businessRules/eligibilityRuleEngine');

function parseJson(v) { if (!v) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch(_) { return null; } }

async function run() {
  const c = await mysql.createConnection({ host: process.env.DB_HOST, user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME, port: process.env.DB_PORT || 3306 });
  const cWebhook = await mysql.createConnection({ host: process.env.DB_HOST, user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.GENERAL_WEBHOOK_DB_NAME, port: process.env.DB_PORT || 3306 });

  // Get users who failed with SALARY_NOT_FOUND
  const [failedRows] = await c.query('SELECT pan_number, mobile_number, MAX(id) as max_id FROM offer_decision_audit_logs WHERE rule_code = "SALARY_NOT_FOUND" GROUP BY pan_number, mobile_number');
  console.log(`Found ${failedRows.length} distinct users with SALARY_NOT_FOUND`);

  let updatedCount = 0;

  for (const row of failedRows) {
    const pan = row.pan_number;
    const mobile = row.mobile_number;
    
    // Check if they already have a newer approved/SP_005 log
    const [latestLog] = await c.query('SELECT id, rule_code FROM offer_decision_audit_logs WHERE pan_number = ? ORDER BY id DESC LIMIT 1', [pan]);
    if (latestLog[0].rule_code !== 'SALARY_NOT_FOUND') {
      console.log(`Skipping ${pan} - latest rule is ${latestLog[0].rule_code}`);
      continue;
    }

    // Get their webhook data
    const [webhookRows] = await cWebhook.query(
      'SELECT id, payload, event_type FROM general_webhook_logs WHERE payload LIKE ? OR payload LIKE ? ORDER BY id DESC LIMIT 1',
      [`%${pan}%`, `%${mobile}%`]
    );

    if (!webhookRows.length) {
      console.log(`No webhook data for ${pan}`);
      continue;
    }

    const payload = parseJson(webhookRows[0].payload);
    let transactions = [];
    const txnData = parseJson(payload?.dataDetail?.txnData);
    const entities = Array.isArray(txnData?.data?.entity) ? txnData.data.entity : [];
    for (const entity of entities) {
      if (!entity) continue;
      for (const [bucketType, defaultTxnType] of [['expense','DEBIT'],['inflow','CREDIT']]) {
        const bucket = entity[bucketType];
        if (!bucket || typeof bucket !== 'object') continue;
        for (const [catName, catVal] of Object.entries(bucket)) {
          if (!catVal?.transactions) continue;
          for (const txn of catVal.transactions) {
            transactions.push({
              transactionTimestamp: txn.transactionTimestamp || txn.transactionDateTime || null,
              txnType: defaultTxnType,
              amount: txn.amount || txn.Amount || null,
              classification: txn.classification || catName || null,
              counterParty: txn.counterParty || null,
              narration: txn.narration || null,
              purpose: txn.purpose || catName || null
            });
          }
        }
      }
    }

    if (!transactions.length) {
      const jsonData = parseJson(payload?.dataDetail?.jsonData);
      function collectNested(node) {
        if (!node || typeof node !== 'object') return [];
        if (Array.isArray(node)) return node.flatMap(collectNested);
        const direct = [];
        if (Array.isArray(node.Transaction)) direct.push(...node.Transaction);
        if (Array.isArray(node.transactions)) direct.push(...node.transactions);
        return [...direct, ...Object.values(node).flatMap(collectNested)];
      }
      const accountNode = jsonData?.Account || jsonData?.account || jsonData || null;
      const rawTxns = collectNested(accountNode?.Transactions || accountNode?.transactions || accountNode);
      transactions = rawTxns.map(txn => ({
        transactionTimestamp: txn.transactionTimestamp || txn.valueDate || txn.date || null,
        txnType: (() => { const cx = String(txn.type||txn.txnType||txn.creditDebitIndicator||'CREDIT').toUpperCase(); return cx.includes('CREDIT')||cx==='CR'?'CREDIT':cx.includes('DEBIT')||cx==='DR'?'DEBIT':cx; })(),
        amount: txn.amount || txn.Amount || null,
        classification: txn.classification || null,
        counterParty: txn.counterParty || null,
        narration: txn.narration || txn.description || null,
        purpose: txn.purpose || null
      })).filter(t => t.amount && Number(t.amount) > 0);
    }

    if (!transactions.length) {
      console.log(`No valid transactions parsed for ${pan}`);
      continue;
    }

    // Get the last decision log to extract snapshot base and hints
    const [logRows] = await c.query('SELECT * FROM offer_decision_audit_logs WHERE id = ?', [row.max_id]);
    const lastLog = logRows[0];
    const oldSnapshot = parseJson(lastLog.underwriting_snapshot) || {};
    
    // We need hints (declared company and bracket). It might be in extra / reqBody
    const hintCompanyName = oldSnapshot.inferredEmployerName || '';
    // Salary engine expects a hintSalaryBracket but if we don't have it explicitly mapped, 
    // we can try running it without, or infer from old DB data if possible. We'll run without strict bracket hint if not found.
    
    const salaryResult = analyzeAaSalaryTransactions(transactions, {
      hintCompanyName: hintCompanyName
    });

    if (salaryResult && salaryResult.monthlySalary) {
      console.log(`\nFound new salary for ${pan}: ₹${salaryResult.monthlySalary} (Mode: ${salaryResult.salaryDetectionMode})`);
      
      const newSnapshot = { ...oldSnapshot };
      newSnapshot.monthlySalary = salaryResult.monthlySalary;
      newSnapshot.totalSalary = salaryResult.totalSalary;
      newSnapshot.salarySource = salaryResult.salarySource;
      newSnapshot.salaryDetectionMode = salaryResult.salaryDetectionMode;
      newSnapshot.salaryCreditCountLast3Months = salaryResult.salaryCreditCountLast3Months;
      newSnapshot.salaryCreditCountLastWindowMonths = salaryResult.salaryCreditCountLastWindowMonths;
      newSnapshot.salaryWindowMonths = salaryResult.salaryWindowMonths;
      newSnapshot.salaryMonthsWithCredit = salaryResult.matchedMonthCount;
      newSnapshot.inferredEmployerName = salaryResult.inferredEmployerName || hintCompanyName;

      const fullDecision = evaluateEligibilityDecision({ underwritingSnapshot: newSnapshot });
      const decision = fullDecision.decision;
      
      console.log(`  -> New Decision: ${decision.ruleCode} | ${decision.reason}`);
      
      if (decision.ruleCode !== 'SALARY_NOT_FOUND') {
        await c.query(`
          INSERT INTO offer_decision_audit_logs (
            user_id, mobile_number, pan_number, source_context, engine_version,
            approved, offered_amount, decision_status, rule_code, reason,
            decision_basis_summary, segment_code, product_code, credit_score,
            salary_amount, salary_source, salary_detection_mode,
            underwriting_snapshot, decision_payload, decision_explanation_title,
            decision_explanation_text, decision_method
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [
          lastLog.user_id, lastLog.mobile_number, lastLog.pan_number, 'BACKFILL_SALARY_ENGINE', decision.engineVersion,
          decision.approved ? 1 : 0, decision.offeredAmount || 0, decision.decisionStatus, decision.ruleCode, decision.reason,
          decision.reason, decision.segmentCode, decision.productCode, newSnapshot.cibilScore,
          newSnapshot.monthlySalary, newSnapshot.salarySource, newSnapshot.salaryDetectionMode,
          JSON.stringify(newSnapshot), JSON.stringify(fullDecision), 'Rule engine explanation',
          decision.reason, 'finncube_v2'
        ]);
        updatedCount++;
        console.log(`  -> Inserted updated row for ${pan}`);
      }
    }
  }

  console.log(`\nFinished processing. Updated ${updatedCount} users.`);
  await c.end();
  await cWebhook.end();
}
run().catch(console.error);

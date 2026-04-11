const db = require('../db')
const { deriveCrifUnderwritingSignals } = require('../services/underwritingSignals')
const { evaluateEligibilityDecision, ENGINE_VERSIONS } = require('../businessRules/eligibilityRuleEngine')

function parseJsonSafely(value) {
  if (!value) return null
  if (typeof value === 'object') return value
  try {
    return JSON.parse(value)
  } catch (_error) {
    return null
  }
}

function toNumber(value) {
  if (value === null || typeof value === 'undefined' || value === '') return null
  const numeric = Number(String(value).replace(/[^\d.-]/g, ''))
  return Number.isFinite(numeric) ? numeric : null
}

function formatMoney(value) {
  const numeric = toNumber(value)
  return Number.isFinite(numeric) ? `Rs.${numeric.toLocaleString('en-IN')}` : 'unknown'
}

function buildSignalSummary(snapshot = {}) {
  const parts = []
  const score = toNumber(snapshot.cibilScore ?? snapshot.creditScore)
  if (Number.isFinite(score) && score > 0) parts.push(`score ${score}`)
  const salary = toNumber(snapshot.monthlySalary ?? snapshot.totalSalary)
  if (Number.isFinite(salary) && salary > 0) parts.push(`salary ${formatMoney(salary)}`)
  if (snapshot.salarySource) parts.push(`salary source ${snapshot.salarySource}`)
  if (Number.isFinite(toNumber(snapshot.recentPersonalLoanAmountLast3Months))) {
    parts.push(`recent PL ${formatMoney(snapshot.recentPersonalLoanAmountLast3Months)}`)
  }
  if (Number.isFinite(toNumber(snapshot.totalBorrowingLast24Months))) {
    parts.push(`24M borrowing ${formatMoney(snapshot.totalBorrowingLast24Months)}`)
  }
  if (Number.isFinite(toNumber(snapshot.maxDpdLast3Months))) {
    parts.push(`max DPD ${toNumber(snapshot.maxDpdLast3Months)}`)
  }
  if (Number.isFinite(toNumber(snapshot.overdueAmountLast6Months))) {
    parts.push(`6M overdue ${formatMoney(snapshot.overdueAmountLast6Months)}`)
  }
  if (Number.isFinite(toNumber(snapshot.aaBounceCountLast1Month))) {
    parts.push(`AA bounce 1M ${toNumber(snapshot.aaBounceCountLast1Month)}`)
  }
  if (Number.isFinite(toNumber(snapshot.aaBounceCountLast3Months))) {
    parts.push(`AA bounce 3M ${toNumber(snapshot.aaBounceCountLast3Months)}`)
  }
  return parts.join(', ')
}

function buildDecisionExplanation(row = {}, decision = {}, snapshot = {}) {
  const amount = Number(decision.offeredAmount ?? decision.amount ?? 0)
  const approved = Boolean(decision.approved) && amount > 0
  const ruleCode = String(decision.ruleCode || row.rule_code || 'UNKNOWN_RULE').trim() || 'UNKNOWN_RULE'
  const score = Number(row.credit_score ?? snapshot.cibilScore ?? snapshot.creditScore)
  const salaryAmount = row.salary_amount != null ? Number(row.salary_amount) : toNumber(snapshot.monthlySalary ?? snapshot.totalSalary)
  const salarySource = String(row.salary_source || snapshot.salarySource || '').trim()
  const salaryDetectionMode = String(row.salary_detection_mode || snapshot.salaryDetectionMode || '').trim()
  const signalSummary = buildSignalSummary(snapshot)
  const lines = []
  lines.push(approved
    ? `Approved for Rs.${amount.toLocaleString('en-IN')} under rule ${ruleCode}.`
    : `Declined under rule ${ruleCode}.`)
  lines.push(Number.isFinite(score) && score > 0 ? `Credit score: ${score}.` : 'Credit score was unavailable.')
  if (Number.isFinite(salaryAmount) && salaryAmount > 0) {
    const salaryVia = [salarySource, salaryDetectionMode].filter(Boolean).join(' / ')
    lines.push(`Salary checked at Rs.${salaryAmount.toLocaleString('en-IN')}${salaryVia ? ` via ${salaryVia}` : ''}.`)
  } else {
    lines.push('No verified salary amount was available.')
  }
  if (signalSummary) lines.push(`Signals: ${signalSummary}.`)
  return lines.join(' ')
}

function buildDecisionBasisSummary(row = {}, decision = {}, metadata = {}, snapshot = {}) {
  const sourceContext = String(row.source_context || 'unknown').trim() || 'unknown'
  const engineVersion = String(row.engine_version || decision.engineVersion || 'unknown').trim() || 'unknown'
  const ruleCode = String(decision.ruleCode || row.rule_code || 'unknown').trim() || 'unknown'
  const decisionStatus = String(decision.decisionStatus || row.decision_status || (decision.approved ? 'APPROVED' : 'DECLINED')).trim() || 'DECLINED'
  const reason = String(decision.reason || row.reason || '').trim()
  const offeredAmount = formatMoney(decision.offeredAmount || decision.amount || row.offered_amount)
  const score = Number(row.credit_score ?? snapshot.cibilScore ?? snapshot.creditScore)
  const salaryAmount = row.salary_amount != null ? Number(row.salary_amount) : toNumber(snapshot.monthlySalary ?? snapshot.totalSalary)
  const salarySource = String(row.salary_source || snapshot.salarySource || '').trim()
  const salaryDetectionMode = String(row.salary_detection_mode || snapshot.salaryDetectionMode || '').trim()
  const segmentCode = String(decision.segmentCode || row.segment_code || '').trim()
  const productCode = String(decision.productCode || row.product_code || '').trim()
  const notes = []
  if (metadata?.fallbackFromEngine) notes.push(`fallback from ${metadata.fallbackFromEngine}`)
  if (Array.isArray(metadata?.finncubeMissingFields) && metadata.finncubeMissingFields.length) {
    notes.push(`missing fields: ${metadata.finncubeMissingFields.join(', ')}`)
  }
  if (metadata?.bureauStatus) notes.push(`bureau status ${metadata.bureauStatus}`)

  return [
    `From ${sourceContext} on ${engineVersion}, the decision ended as ${decisionStatus} with offer ${offeredAmount} under rule ${ruleCode}.`,
    reason ? `Reason: ${reason}.` : '',
    Number.isFinite(score) ? `Credit score: ${score}.` : 'Credit score was unavailable or not usable.',
    Number.isFinite(salaryAmount) && salaryAmount > 0
      ? `Salary checked at ${formatMoney(salaryAmount)}${[salarySource, salaryDetectionMode].filter(Boolean).length ? ` (${[salarySource, salaryDetectionMode].filter(Boolean).join(' / ')})` : ''}.`
      : 'No verified salary amount was attached to this stored decision.',
    segmentCode || productCode ? `Segment/product: ${segmentCode || 'n/a'} / ${productCode || 'n/a'}.` : '',
    notes.length ? `Notes: ${notes.join('; ')}.` : ''
  ].filter(Boolean).join(' ')
}

function buildDecisionPayload(row = {}, decision = {}) {
  return {
    ...decision,
    approved: Boolean(decision.approved),
    isEligible: Boolean(decision.approved),
    amount: Number(decision.amount || 0),
    offeredAmount: Number(decision.offeredAmount || decision.amount || 0),
    decisionStatus: decision.decisionStatus || null,
    ruleCode: decision.ruleCode || null,
    reason: decision.reason || null,
    displayReason: decision.displayReason || null,
    segmentCode: decision.segmentCode || null,
    productCode: decision.productCode || null,
    pricing: decision.pricing || null,
    maxTenureDays: decision.maxTenureDays || null,
    reasons: Array.isArray(decision.reasons) ? decision.reasons : [],
    checks: decision.checks || {},
    refreshedFromAuditBackfill: true,
    sourceAuditRowId: row.id
  }
}

async function fetchMatchedBureauRow(row) {
  const rows = await db.query(
    `SELECT id, parsed_summary, created_at, inquiry_ref_no
     FROM credit_bureau_checks
     WHERE pan_number = ?
       AND created_at <= ?
     ORDER BY created_at DESC, id DESC
     LIMIT 1`,
    [row.pan_number, row.created_at]
  )
  if (rows[0]) return rows[0]
  const fallback = await db.query(
    `SELECT id, parsed_summary, created_at, inquiry_ref_no
     FROM credit_bureau_checks
     WHERE pan_number = ?
     ORDER BY created_at DESC, id DESC
     LIMIT 1`,
    [row.pan_number]
  )
  return fallback[0] || null
}

async function main() {
  const dryRun = process.argv.includes('--dry-run')
  const rows = await db.query(
    `SELECT id, user_id, mobile_number, pan_number, source_context, engine_version, approved, offered_amount,
            decision_status, rule_code, reason, credit_score, salary_amount, salary_source, salary_detection_mode,
            segment_code, product_code, underwriting_snapshot, decision_payload, shadow_decision_payload, metadata,
            created_at
     FROM offer_decision_audit_logs
     ORDER BY created_at ASC, id ASC`
  )

  let changed = 0
  let statusChanged = 0
  let skipped = 0

  for (const row of rows) {
    const bureauRow = await fetchMatchedBureauRow(row)
    const bureauSummary = parseJsonSafely(bureauRow?.parsed_summary)
    if (!bureauSummary) {
      skipped += 1
      continue
    }

    const crifSignals = deriveCrifUnderwritingSignals(bureauSummary)
    const originalSnapshot = parseJsonSafely(row.underwriting_snapshot) || {}
    const snapshot = {
      ...originalSnapshot,
      ...crifSignals
    }
    const metadata = parseJsonSafely(row.metadata) || {}

    const recomputed = evaluateEligibilityDecision({
      creditReport: bureauSummary,
      underwritingSnapshot: snapshot,
      activeEngineVersion: ENGINE_VERSIONS.FINNCUBE_V2,
      shadowEngineVersion: '',
      fallbackToLegacyOnInsufficientData: false
    })

    const decision = recomputed.decision || {}
    const decisionPayload = buildDecisionPayload(row, decision)
    const decisionBasisSummary = buildDecisionBasisSummary(row, decision, metadata, snapshot)
    const decisionExplanationText = buildDecisionExplanation(row, decision, snapshot)
    const decisionSignalSummary = buildSignalSummary(snapshot)
    const updatedMetadata = {
      ...metadata,
      refreshedFromFullAuditBackfill: true,
      refreshedAt: new Date().toISOString(),
      bureauCheckId: bureauRow.id,
      bureauInquiryRefNo: bureauRow.inquiry_ref_no || null
    }

    const nextStatus = decision.decisionStatus || row.decision_status || null
    if (String(nextStatus || '') !== String(row.decision_status || '')) {
      statusChanged += 1
    }
    changed += 1

    if (!dryRun) {
      await db.execute(
        `UPDATE offer_decision_audit_logs
         SET approved = ?,
             offered_amount = ?,
             decision_status = ?,
             rule_code = ?,
             reason = ?,
             decision_basis_summary = ?,
             decision_explanation_title = ?,
             decision_explanation_text = ?,
             decision_method = ?,
             decision_signal_summary = ?,
             segment_code = ?,
             product_code = ?,
             credit_score = ?,
             salary_amount = ?,
             salary_source = ?,
             salary_detection_mode = ?,
             underwriting_snapshot = ?,
             decision_payload = ?,
             shadow_decision_payload = ?,
             metadata = ?
         WHERE id = ?`,
        [
          decision.approved ? 1 : 0,
          Number.isFinite(Number(decision.offeredAmount || decision.amount || 0)) ? Number(decision.offeredAmount || decision.amount || 0) : 0,
          nextStatus,
          decision.ruleCode || row.rule_code || null,
          decision.reason || row.reason || null,
          decisionBasisSummary,
          decision.displayReason || row.decision_explanation_title || null,
          decisionExplanationText,
          decision.checks?.amountCalculation || row.decision_method || 'RULE_EVALUATION',
          decisionSignalSummary,
          decision.segmentCode || row.segment_code || null,
          decision.productCode || row.product_code || null,
          row.credit_score,
          row.salary_amount,
          row.salary_source,
          row.salary_detection_mode,
          JSON.stringify(snapshot),
          JSON.stringify(decisionPayload),
          row.shadow_decision_payload == null ? null : row.shadow_decision_payload,
          JSON.stringify(updatedMetadata),
          row.id
        ]
      )
    }
  }

  console.log(JSON.stringify({
    dryRun,
    scanned: rows.length,
    changed,
    statusChanged,
    skipped
  }, null, 2))
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})

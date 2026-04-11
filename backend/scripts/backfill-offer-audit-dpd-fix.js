const db = require('../db')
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

function safeString(value, fallback = '') {
  const text = String(value ?? fallback).trim()
  return text || fallback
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

function summarizeSignals(snapshot = {}) {
  const parts = []
  const score = toNumber(snapshot.cibilScore ?? snapshot.creditScore)
  if (score !== null && score > 0) parts.push(`score ${score}`)
  const salary = toNumber(snapshot.monthlySalary ?? snapshot.totalSalary)
  if (salary !== null && salary > 0) parts.push(`salary ${formatMoney(salary)}`)
  if (snapshot.salarySource) parts.push(`salary source ${snapshot.salarySource}`)
  if (snapshot.recentPersonalLoanAmountLast3Months !== null && typeof snapshot.recentPersonalLoanAmountLast3Months !== 'undefined') {
    const value = toNumber(snapshot.recentPersonalLoanAmountLast3Months)
    if (value !== null) parts.push(`recent PL ${formatMoney(value)}`)
  }
  if (snapshot.totalBorrowingLast24Months !== null && typeof snapshot.totalBorrowingLast24Months !== 'undefined') {
    const value = toNumber(snapshot.totalBorrowingLast24Months)
    if (value !== null) parts.push(`24M borrowing ${formatMoney(value)}`)
  }
  if (snapshot.maxDpdLast3Months !== null && typeof snapshot.maxDpdLast3Months !== 'undefined') {
    const value = toNumber(snapshot.maxDpdLast3Months)
    if (value !== null) parts.push(`max DPD ${value}`)
  }
  if (snapshot.overdueAmountLast6Months !== null && typeof snapshot.overdueAmountLast6Months !== 'undefined') {
    const value = toNumber(snapshot.overdueAmountLast6Months)
    if (value !== null) parts.push(`6M overdue ${formatMoney(value)}`)
  }
  if (snapshot.aaBounceCountLast1Month !== null && typeof snapshot.aaBounceCountLast1Month !== 'undefined') {
    const value = toNumber(snapshot.aaBounceCountLast1Month)
    if (value !== null) parts.push(`AA bounce 1M ${value}`)
  }
  if (snapshot.aaBounceCountLast3Months !== null && typeof snapshot.aaBounceCountLast3Months !== 'undefined') {
    const value = toNumber(snapshot.aaBounceCountLast3Months)
    if (value !== null) parts.push(`AA bounce 3M ${value}`)
  }
  return parts.join(', ')
}

function buildDecisionBasisSummary({
  sourceContext,
  engineVersion,
  decisionStatus,
  offeredAmount,
  ruleCode,
  reason,
  creditScore,
  salaryAmount,
  salarySource,
  salaryDetectionMode,
  segmentCode,
  productCode,
  metadata
}) {
  const parts = []
  parts.push(`Decision captured from ${safeString(sourceContext, 'unknown')} using ${safeString(engineVersion, 'unknown')}.`)
  parts.push(`Final status: ${safeString(decisionStatus, 'DECLINED')}. Offered amount: ${formatMoney(offeredAmount)}. Rule code: ${safeString(ruleCode, 'unknown')}.`)
  if (reason) parts.push(`Primary reason: ${reason}.`)
  if (Number.isFinite(Number(creditScore))) {
    parts.push(`Credit score considered: ${Number(creditScore)}.`)
  } else {
    parts.push('Credit score was unavailable or not usable.')
  }
  if (salaryAmount !== null && typeof salaryAmount !== 'undefined') {
    const amount = toNumber(salaryAmount)
    const salaryVia = [salarySource, salaryDetectionMode].filter(Boolean).join(' / ')
    parts.push(`AA/Income signal used: salary ${formatMoney(amount)}${salaryVia ? ` from ${salaryVia}` : ''}.`)
  } else {
    parts.push('No verified salary amount was attached to this stored decision.')
  }
  if (segmentCode || productCode) {
    parts.push(`Matched segment/product: ${segmentCode || 'n/a'} / ${productCode || 'n/a'}.`)
  }
  if (metadata?.fallbackFromEngine) {
    parts.push(`Engine fallback applied from ${metadata.fallbackFromEngine} to ${engineVersion}.`)
  }
  if (metadata?.bureauStatus) {
    parts.push(`Bureau status at decision time: ${metadata.bureauStatus}.`)
  }
  return parts.join(' ')
}

function buildDecisionExplanation({ decision, underwritingSnapshot, creditScore, salaryAmount, salarySource, salaryDetectionMode }) {
  const normalizedDecision = decision && typeof decision === 'object' ? decision : {}
  const amount = Number(normalizedDecision?.offeredAmount ?? normalizedDecision?.amount ?? 0)
  const approved = Boolean(normalizedDecision?.approved) && amount > 0
  const segmentCode = safeString(normalizedDecision?.segmentCode || normalizedDecision?.segment, 'UNMATCHED')
  const ruleCode = safeString(normalizedDecision?.ruleCode, 'UNKNOWN_RULE')
  const method = safeString(normalizedDecision?.checks?.amountCalculation, 'RULE_EVALUATION')
  const score = Number(creditScore ?? underwritingSnapshot?.cibilScore ?? underwritingSnapshot?.creditScore)
  const resolvedSalary = Number(salaryAmount ?? underwritingSnapshot?.monthlySalary ?? underwritingSnapshot?.totalSalary)
  const resolvedSalarySource = safeString(salarySource || underwritingSnapshot?.salarySource || '', '')
  const resolvedSalaryDetectionMode = safeString(salaryDetectionMode || underwritingSnapshot?.salaryDetectionMode || '', '')
  const signalSummary = summarizeSignals({
    ...(underwritingSnapshot || {}),
    cibilScore: Number.isFinite(score) ? score : underwritingSnapshot?.cibilScore,
    monthlySalary: Number.isFinite(resolvedSalary) ? resolvedSalary : underwritingSnapshot?.monthlySalary,
    totalSalary: Number.isFinite(resolvedSalary) ? resolvedSalary : underwritingSnapshot?.totalSalary,
    salarySource: resolvedSalarySource || underwritingSnapshot?.salarySource || null
  })
  const title = approved
    ? `Offer approved under ${segmentCode}`
    : `Offer ${safeString(normalizedDecision?.decisionStatus, 'DECLINED').toUpperCase()} under ${segmentCode}`
  const lines = []
  lines.push(approved
    ? `Final eligible offer is ${formatMoney(amount)} under rule ${ruleCode}.`
    : `Offer was not approved under rule ${ruleCode}.`)
  if (Number.isFinite(score) && score > 0) {
    lines.push(`Credit score considered was ${score}.`)
  } else {
    lines.push('Credit score was unavailable or not usable.')
  }
  if (Number.isFinite(resolvedSalary) && resolvedSalary > 0) {
    const salaryVia = [resolvedSalarySource, resolvedSalaryDetectionMode].filter(Boolean).join(' / ')
    lines.push(`Income signal used was ${formatMoney(resolvedSalary)}${salaryVia ? ` via ${salaryVia}` : ''}.`)
  } else {
    lines.push('No verified salary amount was available in the final decision path.')
  }
  if (signalSummary) lines.push(`Key signals: ${signalSummary}.`)
  lines.push(`Decision method: ${method}.`)
  return {
    title,
    text: lines.join(' '),
    method,
    signalSummary: signalSummary || null
  }
}

function updateSnapshot(snapshot, decision) {
  const next = { ...(snapshot || {}) }
  next.maxDpdLast3Months = 0
  next.manualSalaryAccountMessage = next.manualSalaryAccountMessage || null
  next.fallbackFromAaToCrif = Boolean(next.fallbackFromAaToCrif)
  next.decisionRefreshedAt = new Date().toISOString()
  next.decisionRefreshedReason = 'CRIF DPD parser fix'
  if (decision?.decisionStatus) next.currentDecisionStatus = decision.decisionStatus
  if (decision?.ruleCode) next.currentDecisionRuleCode = decision.ruleCode
  return next
}

async function main() {
  const dryRun = process.argv.includes('--dry-run')
  const rows = await db.query(
    `SELECT id, user_id, mobile_number, pan_number, source_context, engine_version, approved, offered_amount, decision_status,
            rule_code, reason, decision_basis_summary, decision_explanation_title, decision_explanation_text,
            decision_method, decision_signal_summary, segment_code, product_code, credit_score, salary_amount,
            salary_source, salary_detection_mode, underwriting_snapshot, decision_payload, shadow_decision_payload,
            metadata, created_at
     FROM offer_decision_audit_logs
     WHERE source_context IN ('user_data_current_offer','check_eligibility')
       AND JSON_UNQUOTE(JSON_EXTRACT(underwriting_snapshot,'$.maxDpdLast3Months')) = '236'
     ORDER BY created_at ASC, id ASC`
  )

  let changed = 0
  let statusChanged = 0

  for (const row of rows) {
    const snapshot = parseJsonSafely(row.underwriting_snapshot) || {}
    const metadata = parseJsonSafely(row.metadata) || {}
    const salaryAmount = row.salary_amount != null ? Number(row.salary_amount) : null
    const salarySource = row.salary_source || snapshot.salarySource || null
    const salaryDetectionMode = row.salary_detection_mode || snapshot.salaryDetectionMode || null
    const correctedSnapshot = updateSnapshot(snapshot)

    const recomputed = evaluateEligibilityDecision({
      creditReport: {},
      underwritingSnapshot: correctedSnapshot,
      activeEngineVersion: ENGINE_VERSIONS.FINNCUBE_V2,
      shadowEngineVersion: '',
      fallbackToLegacyOnInsufficientData: false
    })

    const decision = recomputed.decision || {}
    const decisionPayload = {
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
      checks: decision.checks || {}
    }
    const explanation = buildDecisionExplanation({
      decision,
      underwritingSnapshot: correctedSnapshot,
      creditScore: row.credit_score,
      salaryAmount,
      salarySource,
      salaryDetectionMode
    })
    const decisionBasisSummary = buildDecisionBasisSummary({
      sourceContext: row.source_context,
      engineVersion: row.engine_version,
      decisionStatus: decision.decisionStatus || row.decision_status,
      offeredAmount: decision.offeredAmount || decision.amount || 0,
      ruleCode: decision.ruleCode || row.rule_code,
      reason: decision.reason || row.reason,
      creditScore: row.credit_score,
      salaryAmount,
      salarySource,
      salaryDetectionMode,
      segmentCode: decision.segmentCode || row.segment_code,
      productCode: decision.productCode || row.product_code,
      metadata
    })

    const updatedRow = {
      approved: Boolean(decision.approved),
      offered_amount: Number(decision.offeredAmount || decision.amount || 0),
      decision_status: decision.decisionStatus || row.decision_status,
      rule_code: decision.ruleCode || row.rule_code,
      reason: decision.reason || row.reason,
      decision_basis_summary: decisionBasisSummary,
      decision_explanation_title: explanation.title,
      decision_explanation_text: explanation.text,
      decision_method: explanation.method,
      decision_signal_summary: explanation.signalSummary,
      segment_code: decision.segmentCode || row.segment_code,
      product_code: decision.productCode || row.product_code,
      credit_score: row.credit_score,
      salary_amount: salaryAmount,
      salary_source: salarySource,
      salary_detection_mode: salaryDetectionMode,
      underwriting_snapshot: correctedSnapshot,
      decision_payload: decisionPayload,
      shadow_decision_payload: row.shadow_decision_payload,
      metadata: {
        ...metadata,
        refreshedFromDpdBackfill: true,
        refreshedAt: new Date().toISOString(),
        previousRuleCode: row.rule_code,
        previousDecisionStatus: row.decision_status
      }
    }

    changed += 1
    if (String(row.decision_status || '') !== String(updatedRow.decision_status || '')) {
      statusChanged += 1
    }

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
          updatedRow.approved ? 1 : 0,
          updatedRow.offered_amount,
          updatedRow.decision_status,
          updatedRow.rule_code,
          updatedRow.reason,
          updatedRow.decision_basis_summary,
          updatedRow.decision_explanation_title,
          updatedRow.decision_explanation_text,
          updatedRow.decision_method,
          updatedRow.decision_signal_summary,
          updatedRow.segment_code,
          updatedRow.product_code,
          updatedRow.credit_score,
          updatedRow.salary_amount,
          updatedRow.salary_source,
          updatedRow.salary_detection_mode,
          JSON.stringify(updatedRow.underwriting_snapshot),
          JSON.stringify(updatedRow.decision_payload),
          updatedRow.shadow_decision_payload == null ? null : JSON.stringify(updatedRow.shadow_decision_payload),
          JSON.stringify(updatedRow.metadata),
          row.id
        ]
      )
    }
  }

  console.log(JSON.stringify({
    dryRun,
    scanned: rows.length,
    changed,
    statusChanged
  }, null, 2))
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})

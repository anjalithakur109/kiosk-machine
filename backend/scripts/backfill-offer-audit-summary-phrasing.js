const db = require('../db')

function toNumber(value) {
  if (value === null || typeof value === 'undefined' || value === '') return null
  const numeric = Number(String(value).replace(/[^\d.-]/g, ''))
  return Number.isFinite(numeric) ? numeric : null
}

function formatMoney(value) {
  const numeric = toNumber(value)
  return Number.isFinite(numeric) ? `Rs.${numeric.toLocaleString('en-IN')}` : 'unknown'
}

function parseJsonSafely(value) {
  if (!value) return null
  if (typeof value === 'object') return value
  try {
    return JSON.parse(value)
  } catch (_error) {
    return null
  }
}

function buildOfferDecisionBasisSummary(row = {}) {
  const sourceContext = String(row.source_context || 'unknown').trim() || 'unknown'
  const engineVersion = String(row.engine_version || 'unknown').trim() || 'unknown'
  const ruleCode = String(row.rule_code || 'unknown').trim() || 'unknown'
  const decisionStatus = String(row.decision_status || (row.approved ? 'APPROVED' : 'DECLINED')).trim() || 'DECLINED'
  const reason = String(row.reason || '').trim()
  const offeredAmount = formatMoney(row.offered_amount)
  const score = Number(row.credit_score)
  const salaryAmount = row.salary_amount == null ? null : Number(row.salary_amount)
  const salarySource = String(row.salary_source || '').trim()
  const salaryDetectionMode = String(row.salary_detection_mode || '').trim()
  const segmentCode = String(row.segment_code || '').trim()
  const productCode = String(row.product_code || '').trim()
  const metadata = parseJsonSafely(row.metadata) || {}
  const extraNotes = []

  if (metadata?.fallbackFromEngine) {
    extraNotes.push(`fallback from ${metadata.fallbackFromEngine}`)
  }
  if (Array.isArray(metadata?.finncubeMissingFields) && metadata.finncubeMissingFields.length) {
    extraNotes.push(`missing fields: ${metadata.finncubeMissingFields.join(', ')}`)
  }
  if (metadata?.bureauStatus) {
    extraNotes.push(`bureau status ${metadata.bureauStatus}`)
  }

  if (salaryAmount !== null && Number.isFinite(salaryAmount)) {
    const salaryVia = [salarySource || 'unknown', salaryDetectionMode || 'unknown'].filter(Boolean).join(' / ')
    return [
      `From ${sourceContext} on ${engineVersion}, the decision ended as ${decisionStatus} with offer ${offeredAmount} under rule ${ruleCode}.`,
      reason ? `Reason: ${reason}.` : '',
      Number.isFinite(score) ? `Credit score: ${score}.` : 'Credit score was unavailable or not usable.',
      `Salary checked at ${formatMoney(salaryAmount)}${salaryVia ? ` (${salaryVia})` : ''}.`,
      segmentCode || productCode ? `Segment/product: ${segmentCode || 'n/a'} / ${productCode || 'n/a'}.` : ''
    ].filter(Boolean).join(' ')
  }

  return [
    `From ${sourceContext} on ${engineVersion}, the decision ended as ${decisionStatus} with offer ${offeredAmount} under rule ${ruleCode}.`,
    reason ? `Reason: ${reason}.` : '',
    Number.isFinite(score) ? `Credit score: ${score}.` : 'Credit score was unavailable or not usable.',
    'No verified salary amount was attached to this stored decision.',
    segmentCode || productCode ? `Segment/product: ${segmentCode || 'n/a'} / ${productCode || 'n/a'}.` : '',
    extraNotes.length ? `Notes: ${extraNotes.join('; ')}.` : ''
  ].filter(Boolean).join(' ')
}

async function main() {
  const dryRun = process.argv.includes('--dry-run')
  const rows = await db.query(
    `SELECT id, source_context, engine_version, approved, offered_amount, decision_status, rule_code, reason,
            credit_score, salary_amount, salary_source, salary_detection_mode, segment_code, product_code,
            metadata, decision_basis_summary
     FROM offer_decision_audit_logs
     ORDER BY id ASC`
  )

  let changed = 0
  for (const row of rows) {
    const nextSummary = buildOfferDecisionBasisSummary(row)
    if (String(row.decision_basis_summary || '') === nextSummary) continue
    changed += 1
    if (!dryRun) {
      await db.execute(
        'UPDATE offer_decision_audit_logs SET decision_basis_summary = ? WHERE id = ?',
        [nextSummary, row.id]
      )
    }
  }

  console.log(JSON.stringify({
    dryRun,
    scanned: rows.length,
    changed
  }, null, 2))
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})

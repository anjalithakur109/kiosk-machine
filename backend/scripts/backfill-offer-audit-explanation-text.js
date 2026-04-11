const db = require('../db')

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

function buildSignalSummary(snapshot = {}) {
  const parts = []
  const score = toNumber(snapshot.cibilScore ?? snapshot.creditScore)
  if (Number.isFinite(score) && score > 0) parts.push(`score ${score}`)
  const salary = toNumber(snapshot.monthlySalary ?? snapshot.totalSalary)
  if (Number.isFinite(salary) && salary > 0) parts.push(`salary Rs.${salary.toLocaleString('en-IN')}`)
  if (Number.isFinite(toNumber(snapshot.maxDpdLast3Months))) parts.push(`max DPD ${toNumber(snapshot.maxDpdLast3Months)}`)
  if (Number.isFinite(toNumber(snapshot.overdueAmountLast6Months))) {
    parts.push(`6M overdue Rs.${toNumber(snapshot.overdueAmountLast6Months).toLocaleString('en-IN')}`)
  }
  if (Number.isFinite(toNumber(snapshot.aaBounceCountLast1Month))) parts.push(`AA bounce 1M ${toNumber(snapshot.aaBounceCountLast1Month)}`)
  if (Number.isFinite(toNumber(snapshot.aaBounceCountLast3Months))) parts.push(`AA bounce 3M ${toNumber(snapshot.aaBounceCountLast3Months)}`)
  return parts.join(', ')
}

function buildDecisionExplanation(row = {}) {
  const decision = parseJsonSafely(row.decision_payload) || {}
  const snapshot = parseJsonSafely(row.underwriting_snapshot) || {}
  const approved = Boolean(decision.approved) && Number(decision.offeredAmount || decision.amount || 0) > 0
  const amount = Number(decision.offeredAmount || decision.amount || 0)
  const ruleCode = String(decision.ruleCode || row.rule_code || 'UNKNOWN_RULE').trim() || 'UNKNOWN_RULE'
  const score = Number(row.credit_score ?? snapshot.cibilScore ?? decision?.checks?.score)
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
  if (signalSummary) {
    lines.push(`Signals: ${signalSummary}.`)
  }
  return lines.join(' ')
}

async function main() {
  const dryRun = process.argv.includes('--dry-run')
  const rows = await db.query(
    `SELECT id, underwriting_snapshot, decision_payload, decision_explanation_text, decision_status, rule_code, credit_score,
            salary_amount, salary_source, salary_detection_mode
     FROM offer_decision_audit_logs
     ORDER BY id ASC`
  )

  let changed = 0
  for (const row of rows) {
    const nextText = buildDecisionExplanation(row)
    if (String(row.decision_explanation_text || '') === nextText) continue
    changed += 1
    if (!dryRun) {
      await db.execute(
        'UPDATE offer_decision_audit_logs SET decision_explanation_text = ? WHERE id = ?',
        [nextText, row.id]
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

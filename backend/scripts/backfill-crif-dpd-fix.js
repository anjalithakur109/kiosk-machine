const db = require('../db')
const {
  parseCrifResponseSummary,
  buildCrifSummaryForStorage
} = require('../services/crifService')

function parseJsonSafely(value) {
  if (!value) return null
  if (typeof value === 'object') return value
  try {
    return JSON.parse(value)
  } catch (_error) {
    return null
  }
}

function parseNumberLike(value) {
  if (value === null || typeof value === 'undefined' || value === '') return null
  const numeric = Number(String(value).replace(/[^\d.-]/g, ''))
  return Number.isFinite(numeric) ? numeric : null
}

function normalizeMobileForComparison(value) {
  return String(value || '').replace(/\D/g, '')
}

function findFirstNumericByKey(node, predicate) {
  const stack = [node]
  while (stack.length) {
    const current = stack.pop()
    if (current === null || typeof current === 'undefined') continue
    if (Array.isArray(current)) {
      for (const item of current) stack.push(item)
      continue
    }
    if (typeof current === 'object') {
      for (const [key, value] of Object.entries(current)) {
        if (predicate(key, value)) {
          const numeric = parseNumberLike(value)
          if (numeric !== null) return numeric
        }
        stack.push(value)
      }
      continue
    }
  }
  return null
}

function detectAndDecodeEmbeddedReport() {
  return null
}

// DPD is stored per tradeline, never as a top-level summary field, so the summary
// has to be reduced before the two runs can be compared.
function maxTradelineDpd(summary) {
  const tradelines = Array.isArray(summary?.normalizedTradelines) ? summary.normalizedTradelines : []
  const values = tradelines
    .map((tradeline) => Number(tradeline?.maxDpdLast3Months))
    .filter((value) => Number.isFinite(value))
  return values.length ? Math.max(...values) : null
}

async function main() {
  const dryRun = process.argv.includes('--dry-run')
  // Ids first, then one payload at a time. Selecting every response_payload in a
  // single query pulls tens of MB of LONGTEXT at once and stalls the connection.
  const idRows = await db.query(
    `SELECT id
     FROM credit_bureau_checks
     WHERE provider_name = 'CRIF_HIGH_MARK'
       AND response_payload IS NOT NULL
     ORDER BY id ASC`
  )

  let changed = 0
  let maxDpdFixed = 0
  let preservedReportMeta = 0

  for (const { id } of idRows) {
    const [row] = await db.query(
      `SELECT id, inquiry_ref_no, parsed_summary, response_payload
       FROM credit_bureau_checks
       WHERE id = ?`,
      [id]
    )
    if (!row) continue

    const responseJson = parseJsonSafely(row.response_payload)
    if (!responseJson) continue

    const oldSummary = parseJsonSafely(row.parsed_summary) || {}
    const parsed = parseCrifResponseSummary(
      responseJson,
      typeof row.response_payload === 'string' ? row.response_payload : JSON.stringify(row.response_payload),
      row.inquiry_ref_no || null,
      {
        detectAndDecodeEmbeddedReport,
        findFirstNumericByKey,
        normalizeMobileForComparison,
        parseNumberLike
      }
    )
    const summaryForStorage = buildCrifSummaryForStorage(parsed, parseNumberLike)
    const updatedSummary = {
      ...oldSummary,
      ...summaryForStorage
    }

    if (oldSummary.hasReportHtml === true && summaryForStorage.hasReportHtml !== true) {
      updatedSummary.hasReportHtml = true
      preservedReportMeta += 1
    }
    if (oldSummary.decodedReportType && !summaryForStorage.decodedReportType) {
      updatedSummary.decodedReportType = oldSummary.decodedReportType
      preservedReportMeta += 1
    }
    if (Number.isFinite(Number(oldSummary.decodedReportSize)) && !Number.isFinite(Number(summaryForStorage.decodedReportSize))) {
      updatedSummary.decodedReportSize = Number(oldSummary.decodedReportSize)
      preservedReportMeta += 1
    }

    const before = maxTradelineDpd(oldSummary)
    const after = maxTradelineDpd(updatedSummary)
    const summaryChanged = JSON.stringify(oldSummary) !== JSON.stringify(updatedSummary)
    const dpdChanged = before !== after

    if (summaryChanged) {
      changed += 1
      if (dpdChanged) maxDpdFixed += 1
      if (!dryRun) {
        await db.execute(
          'UPDATE credit_bureau_checks SET parsed_summary = ? WHERE id = ?',
          [JSON.stringify(updatedSummary), row.id]
        )
      }
    }
  }

  console.log(JSON.stringify({
    dryRun,
    scanned: idRows.length,
    changed,
    maxDpdFixed,
    preservedReportMeta
  }, null, 2))
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})

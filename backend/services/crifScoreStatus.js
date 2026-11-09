'use strict'

// Why a CRIF pull has no credit score.
//
// CRIF does not score every file. In that case the PERFORM score block carries a small status code in VALUE
// (for example 11) with the reason in DESCRIPTION ("Not Scored: More than 50 active Accounts found"), and no
// numeric score is available. A file that has no score is not the same as a new-to-credit customer: a borrower with
// hundreds of tradelines can be unscored precisely because of how much credit they hold.

const NOT_SCORED_CODES = [
  { code: 'MORE_THAN_50_ACTIVE', pattern: /more\s+than\s+50\s+active/i },
  { code: 'INSUFFICIENT_HISTORY', pattern: /sufficient\s+history/i },
  { code: 'NO_RECENT_UPDATE', pattern: /no\s+updates?\s+available/i },
  { code: 'DECEASED', pattern: /deceased/i }
]

function scoreEntryOf(responsePayload) {
  let payload = responsePayload
  if (typeof payload === 'string') {
    try { payload = JSON.parse(payload) } catch (_error) { return null }
  }
  const scores = payload?.['CIR-REPORT-FILE']?.['REPORT-DATA']?.['STANDARD-DATA']?.SCORE
  return Array.isArray(scores) && scores.length ? scores[0] : null
}

// -> { scored, scoreValue, notScoredReason, notScoredCode }
//    notScoredCode: null when scored or when the pull carries no score block at all (a no-hit), otherwise one of
//    NOT_SCORED_CODES or 'OTHER'.
function extractCrifScoreStatus(responsePayload) {
  const entry = scoreEntryOf(responsePayload)
  if (!entry) return { scored: false, scoreValue: null, notScoredReason: null, notScoredCode: null }
  const value = Number(String(entry.VALUE ?? '').replace(/[^\d.-]/g, ''))
  const description = String(entry.DESCRIPTION || '').trim()
  // CRIF PERFORM scores run 300-900; anything lower is a status code, not a score.
  const notScored = /^not\s+scored/i.test(description) || (Number.isFinite(value) && value < 300)
  if (!notScored) return { scored: Number.isFinite(value) && value >= 300, scoreValue: Number.isFinite(value) ? value : null, notScoredReason: null, notScoredCode: null }
  const reason = description.replace(/^not\s+scored:?\s*/i, '').trim() || null
  const matched = NOT_SCORED_CODES.find((item) => item.pattern.test(description))
  return { scored: false, scoreValue: null, notScoredReason: reason, notScoredCode: matched ? matched.code : 'OTHER' }
}

module.exports = { extractCrifScoreStatus, NOT_SCORED_CODES }

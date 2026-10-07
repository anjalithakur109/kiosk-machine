/**
 * Strict person-name matching shared by KYC checks (Aadhaar vs PAN, bank account holder vs PAN).
 *
 * Two names match when every word of the shorter name appears in the longer one (a single-letter
 * initial on either side may stand for a word starting with that letter), and at least two full
 * words match unless the shorter name is a single word. Word order, case, punctuation, spacing
 * ("RAVIKUMAR" vs "RAVI KUMAR") and honorifics (MR, SMT, ...) are ignored.
 */

const HONORIFICS = new Set(['MR', 'MRS', 'MS', 'MISS', 'SHRI', 'SHREE', 'SMT', 'SRI', 'KUM', 'KUMARI', 'DR'])

const identityNameWords = (value) => String(value || '')
  .toUpperCase()
  .replace(/[^A-Z\s]/g, ' ')
  .split(/\s+/)
  .filter((word) => word && !HONORIFICS.has(word))

const namesMatch = (left, right) => {
  const leftWords = identityNameWords(left)
  const rightWords = identityNameWords(right)
  if (!leftWords.length || !rightWords.length) return false
  if (leftWords.join('') === rightWords.join('')) return true
  const [shorter, longer] = leftWords.length <= rightWords.length ? [leftWords, rightWords] : [rightWords, leftWords]
  const pool = [...longer]
  let fullWordMatches = 0
  for (const word of shorter) {
    let index = pool.indexOf(word)
    if (index >= 0) {
      fullWordMatches += 1
    } else {
      index = pool.findIndex((candidate) => (
        word.length === 1 ? candidate.startsWith(word) : (candidate.length === 1 && word.startsWith(candidate))
      ))
    }
    if (index < 0) return false
    pool.splice(index, 1)
  }
  return fullWordMatches >= Math.min(2, shorter.length)
}

module.exports = { namesMatch, identityNameWords }

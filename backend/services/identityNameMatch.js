/**
 * Strict person-name matching shared by KYC checks (Aadhaar vs PAN, bank account holder vs PAN).
 *
 * Two names match when every word of the shorter name appears in the longer one (a single-letter
 * initial on either side may stand for a word starting with that letter), and at least two full
 * words match unless the shorter name is a single word. Word order, case, punctuation, spacing
 * ("RAVIKUMAR" vs "RAVI KUMAR") and honorifics (MR, SMT, ...) are ignored.
 *
 * A word also counts as matched when it is one character away from a word of the other name (a
 * letter missing, added, changed, or two adjacent letters swapped) and both words have at least
 * six letters: banks and PAN spell the same name differently ("RAMCHANDRA" / "RAMACHANDRA",
 * "MOHAMMED" / "MOHAMMAD"), and the penny drop was failing on exactly that. Shorter words stay
 * exact, since one letter there turns one name into another ("RAHUL" / "RAHIL").
 */

const HONORIFICS = new Set(['MR', 'MRS', 'MS', 'MISS', 'SHRI', 'SHREE', 'SMT', 'SRI', 'KUM', 'KUMARI', 'DR'])
const SPELLING_TOLERANCE_MIN_LENGTH = 6

const isOneEditApart = (left, right) => {
  if (left === right || Math.abs(left.length - right.length) > 1) return false
  let i = 0
  while (i < left.length && i < right.length && left[i] === right[i]) i += 1
  if (left.length === right.length) {
    if (left.slice(i + 1) === right.slice(i + 1)) return true
    return left[i] === right[i + 1] && left[i + 1] === right[i] && left.slice(i + 2) === right.slice(i + 2)
  }
  const [shorterWord, longerWord] = left.length < right.length ? [left, right] : [right, left]
  return shorterWord.slice(i) === longerWord.slice(i + 1)
}

const isSpellingVariant = (left, right) => (
  left.length >= SPELLING_TOLERANCE_MIN_LENGTH
  && right.length >= SPELLING_TOLERANCE_MIN_LENGTH
  && isOneEditApart(left, right)
)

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
    if (index < 0) index = pool.findIndex((candidate) => isSpellingVariant(word, candidate))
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

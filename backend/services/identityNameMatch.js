/**
 * Strict person-name matching shared by KYC checks (Aadhaar vs PAN, bank account holder vs PAN).
 *
 * Two names match when every word of the shorter name appears in the longer one (a single-letter
 * initial on either side may stand for a word starting with that letter), and at least two full
 * words match unless the shorter name is a single word. Word order, case, punctuation, spacing
 * ("RAVIKUMAR" vs "RAVI KUMAR") and honorifics (MR, SMT, ...) are ignored. A joined name is
 * also recognised after reordering ("SRI HARSHA JONNALAGADDA" / "JONNALAGADDA SRIHARSHA"), and the
 * other words of such a name get the same spelling tolerance described below.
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

// Keep honorifics for this narrow fallback: when a provider joins "SRI HARSHA"
// into "SRIHARSHA", dropping the standalone SRI would make an otherwise exact
// name impossible to reconcile. The standard matcher above still ignores a
// standalone honorific (for example, "MR RAHUL" / "RAHUL").
const rawIdentityNameWords = (value) => String(value || '')
  .toUpperCase()
  .replace(/[^A-Z\s]/g, ' ')
  .split(/\s+/)
  .filter(Boolean)

const removeIndexes = (words, indexes) => words.filter((_, index) => !indexes.includes(index))

// Finds groups of two or more complete words which concatenate exactly to target.
// The words may be in a different order because providers commonly move surnames.
const joinedWordGroups = (target, words, requiredIndex = null) => {
  const groups = []
  const visit = (offset, usedIndexes) => {
    if (offset === target.length) {
      if (usedIndexes.length > 1 && (requiredIndex === null || usedIndexes.includes(requiredIndex))) {
        groups.push(usedIndexes)
      }
      return
    }
    words.forEach((word, index) => {
      if (!usedIndexes.includes(index) && target.startsWith(word, offset)) {
        visit(offset + word.length, [...usedIndexes, index])
      }
    })
  }
  visit(0, [])
  return groups
}

const namesMatchWithJoinedWords = (leftWords, rightWords) => {
  // This is a fallback only for genuine spacing variations. Bounding the number
  // of words keeps its backtracking work predictable for untrusted input.
  if (!leftWords.length || !rightWords.length || leftWords.length > 12 || rightWords.length > 12) return false

  const matchRemaining = (left, right, usedJoinedGroup = false) => {
    if (!left.length || !right.length) return left.length === right.length && usedJoinedGroup
    const leftWord = left[0]

    for (let index = 0; index < right.length; index += 1) {
      // The same one-letter spelling tolerance as the main matcher: a bank that both splits one
      // word and misspells another ("SAIKUMAR RAMCHANDRA" / "SAI KUMAR RAMACHANDRA") is still the same person.
      const sameWord = leftWord === right[index] || isSpellingVariant(leftWord, right[index])
      if (sameWord && matchRemaining(left.slice(1), removeIndexes(right, [index]), usedJoinedGroup)) return true
    }
    for (const indexes of joinedWordGroups(leftWord, right)) {
      if (matchRemaining(left.slice(1), removeIndexes(right, indexes), true)) return true
    }
    for (let index = 0; index < right.length; index += 1) {
      for (const indexes of joinedWordGroups(right[index], left, 0)) {
        if (matchRemaining(removeIndexes(left, indexes), removeIndexes(right, [index]), true)) return true
      }
    }
    return false
  }

  return matchRemaining(leftWords, rightWords)
}

const namesMatch = (left, right) => {
  const leftWords = identityNameWords(left)
  const rightWords = identityNameWords(right)
  const joinedWordsMatch = () => (
    namesMatchWithJoinedWords(leftWords, rightWords)
    || namesMatchWithJoinedWords(rawIdentityNameWords(left), rawIdentityNameWords(right))
  )
  if (!leftWords.length || !rightWords.length) return false
  if (leftWords.join('') === rightWords.join('')) return true
  const leftFullCount = leftWords.filter((w) => w.length > 1).length
  const rightFullCount = rightWords.filter((w) => w.length > 1).length
  const isLeftShorter = leftWords.length < rightWords.length
    || (leftWords.length === rightWords.length && leftFullCount <= rightFullCount)
  const [shorter, longer] = isLeftShorter ? [leftWords, rightWords] : [rightWords, leftWords]
  const pool = [...longer]
  let fullWordMatches = 0
  let initialMatches = 0
  for (const word of shorter) {
    let index = pool.indexOf(word)
    if (index < 0) index = pool.findIndex((candidate) => isSpellingVariant(word, candidate))
    if (index >= 0) {
      fullWordMatches += 1
    } else {
      index = pool.findIndex((candidate) => (
        word.length === 1 ? candidate.startsWith(word) : (candidate.length === 1 && word.startsWith(candidate))
      ))
      if (index >= 0) initialMatches += 1
    }
    if (index < 0) {
      return joinedWordsMatch()
    }
    pool.splice(index, 1)
  }
  if (fullWordMatches >= Math.min(2, shorter.length)) return true
  if (fullWordMatches >= 1 && (fullWordMatches + initialMatches) === shorter.length) return true
  return joinedWordsMatch()
}

module.exports = { namesMatch, identityNameWords }

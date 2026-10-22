#!/usr/bin/env node
// Usage: node backend/scripts/check-name-match.js "<PAN name>" "<bank account holder name>"
// Prints whether the KYC name matcher (used by penny drop / bank verification) accepts the pair.
const { namesMatch } = require('../services/identityNameMatch')
const [, , left, right] = process.argv
if (!left || !right) {
  console.error('Usage: node backend/scripts/check-name-match.js "<PAN name>" "<bank name>"')
  process.exit(2)
}
console.log(namesMatch(left, right) ? 'MATCH' : 'NO MATCH', JSON.stringify(left), 'vs', JSON.stringify(right))

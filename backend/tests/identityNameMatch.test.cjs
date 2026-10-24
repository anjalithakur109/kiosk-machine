const { test } = require('node:test')
const assert = require('node:assert/strict')
const { namesMatch } = require('../services/identityNameMatch')

test('matches a joined first name even when the surname is reordered', () => {
  assert.equal(
    namesMatch('SRI HARSHA JONNALAGADDA', 'JONNALAGADDA SRIHARSHA'),
    true
  )
})

test('matches exact words joined by a provider', () => {
  assert.equal(namesMatch('RAVI KUMAR', 'RAVIKUMAR'), true)
})

test('matches reordered bank names with joined words, extra spaces and honorifics', () => {
  assert.equal(
    namesMatch('KIRAN KUMAR AVHAD', 'MR. AVHAD  KIRANKUMAR'),
    true
  )
})

test('does not treat a materially different name as a joined-name match', () => {
  assert.equal(
    namesMatch('SRI HARSHA JONNALAGADDA', 'JONNALAGADDA SRIKIRAN'),
    false
  )
})

test('matches a reordered name whose joined word comes with a one-letter spelling difference elsewhere', () => {
  assert.equal(
    namesMatch('SAIKUMAR RAMCHANDRA REDDY', 'REDDY SAI KUMAR RAMACHANDRA'),
    true
  )
})

test('keeps short words exact inside the joined-name fallback', () => {
  assert.equal(namesMatch('RAHULDEV SHARMA', 'SHARMA RAHIL DEV'), false)
})

test('matches full name against name with initials on either document', () => {
  assert.equal(namesMatch('PRAYAGARAJ KARIMBIL RAJAN', 'PRAYAGARAJ. K. R'), true)
  assert.equal(namesMatch('PRAYAGARAJ. K. R', 'PRAYAGARAJ KARIMBIL RAJAN'), true)
})


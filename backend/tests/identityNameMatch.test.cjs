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

test('does not treat a materially different name as a joined-name match', () => {
  assert.equal(
    namesMatch('SRI HARSHA JONNALAGADDA', 'JONNALAGADDA SRIKIRAN'),
    false
  )
})

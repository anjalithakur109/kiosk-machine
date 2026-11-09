'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { extractCrifScoreStatus } = require('../services/crifScoreStatus')

const payloadWithScore = (score) => ({ 'CIR-REPORT-FILE': { 'REPORT-DATA': { 'STANDARD-DATA': { SCORE: score === undefined ? undefined : [score] } } } })

test('a real score is reported as scored with no reason', () => {
  const status = extractCrifScoreStatus(payloadWithScore({ NAME: 'PERFORM CONSUMER 2.2', VALUE: '763', DESCRIPTION: '' }))
  assert.deepEqual(status, { scored: true, scoreValue: 763, notScoredReason: null, notScoredCode: null })
})

test('CRIF "more than 50 active accounts" is a status code, not a score', () => {
  const status = extractCrifScoreStatus(payloadWithScore({ NAME: 'PERFORM CONSUMER 2.2', VALUE: '11', DESCRIPTION: 'Not Scored: More than 50 active Accounts found' }))
  assert.equal(status.scored, false)
  assert.equal(status.scoreValue, null)
  assert.equal(status.notScoredCode, 'MORE_THAN_50_ACTIVE')
  assert.equal(status.notScoredReason, 'More than 50 active Accounts found')
})

test('other not-scored reasons are named, unknown ones are OTHER', () => {
  const code = (description) => extractCrifScoreStatus(payloadWithScore({ VALUE: '12', DESCRIPTION: description })).notScoredCode
  assert.equal(code('Not Scored: Sufficient History Not Available'), 'INSUFFICIENT_HISTORY')
  assert.equal(code('Not Scored: No Updates available in last 36 months'), 'NO_RECENT_UPDATE')
  assert.equal(code('Not Scored: Deceased Person'), 'DECEASED')
  assert.equal(code('Not Scored: Something new'), 'OTHER')
})

test('a low status code without a description is still not a score', () => {
  const status = extractCrifScoreStatus(payloadWithScore({ VALUE: '-1', DESCRIPTION: '' }))
  assert.equal(status.scored, false)
  assert.equal(status.notScoredCode, 'OTHER')
})

test('no score block at all (a no-hit) has no not-scored code, so it stays a new-to-credit case', () => {
  assert.deepEqual(extractCrifScoreStatus(payloadWithScore(undefined)), { scored: false, scoreValue: null, notScoredReason: null, notScoredCode: null })
  assert.deepEqual(extractCrifScoreStatus({}), { scored: false, scoreValue: null, notScoredReason: null, notScoredCode: null })
  assert.deepEqual(extractCrifScoreStatus('not json'), { scored: false, scoreValue: null, notScoredReason: null, notScoredCode: null })
})

test('a JSON string payload is read the same way', () => {
  const status = extractCrifScoreStatus(JSON.stringify(payloadWithScore({ VALUE: '11', DESCRIPTION: 'Not Scored: More than 50 active Accounts found' })))
  assert.equal(status.notScoredCode, 'MORE_THAN_50_ACTIVE')
})

const test = require('node:test')
const assert = require('node:assert/strict')

// Test reloan cutoff logic isolated
function simulateAaStatusFiltering({
  latestCamsProfile,
  latestCamsPushDataRecord,
  latestProcessedBatch,
  effectiveMoneyoneSession,
  latestFiDataLog,
  reloanCutoffMs = 0
}) {
  const isReloan = Number(reloanCutoffMs || 0) > 0
  const cutoffMs = Number(reloanCutoffMs || 0)

  let filteredCamsProfile = latestCamsProfile
  let filteredPushDataRecord = latestCamsPushDataRecord
  let filteredProcessedBatch = latestProcessedBatch
  let filteredMoneyoneSession = effectiveMoneyoneSession
  let filteredFiDataLog = latestFiDataLog

  const getDateValueMs = (val) => val ? new Date(val).getTime() : 0

  if (isReloan && cutoffMs > 0) {
    const profileCreatedMs = getDateValueMs(filteredCamsProfile?.created_at || filteredCamsProfile?.createdAt)
    if (profileCreatedMs > 0 && profileCreatedMs <= cutoffMs) {
      filteredCamsProfile = null
    }

    const pushDataCreatedMs = getDateValueMs(filteredPushDataRecord?.created_at || filteredPushDataRecord?.createdAt)
    if (pushDataCreatedMs > 0 && pushDataCreatedMs <= cutoffMs) {
      filteredPushDataRecord = null
    }

    const batchCreatedMs = getDateValueMs(filteredProcessedBatch?.created_at || filteredProcessedBatch?.createdAt)
    if (batchCreatedMs > 0 && batchCreatedMs <= cutoffMs) {
      filteredProcessedBatch = null
    }

    const sessionUpdatedMs = getDateValueMs(filteredMoneyoneSession?.updated_at || filteredMoneyoneSession?.created_at)
    if (sessionUpdatedMs > 0 && sessionUpdatedMs <= cutoffMs) {
      filteredMoneyoneSession = null
    }

    const fiDataCreatedMs = getDateValueMs(filteredFiDataLog?.created_at || filteredFiDataLog?.createdAt)
    if (fiDataCreatedMs > 0 && fiDataCreatedMs <= cutoffMs) {
      filteredFiDataLog = null
    }
  }

  const hasFreshProfile = Boolean(filteredCamsProfile?.created_at && (Date.now() - getDateValueMs(filteredCamsProfile.created_at)) < 24 * 3600 * 1000)
  const hasPushData = Boolean(filteredPushDataRecord?.created_at)
  const hasStatementOnFile = Boolean(filteredProcessedBatch?.created_at && (!isReloan || getDateValueMs(filteredProcessedBatch.created_at) > cutoffMs))

  const isVerified = Boolean(hasFreshProfile || hasPushData || hasStatementOnFile)
  const aaVerifiedForReloan = isReloan && isVerified

  return {
    isReloan,
    filteredCamsProfile,
    hasFreshProfile,
    hasPushData,
    hasStatementOnFile,
    phase: isVerified ? 'VERIFIED' : 'NOT_VERIFIED',
    label: isVerified ? 'Verified' : 'Not Verified',
    aaVerifiedForReloan
  }
}

test('reloan filters out old CAMS profile created before or at closed loan cutoff', () => {
  const cutoff = new Date('2026-11-01T12:00:00Z').getTime()
  const oldProfile = { created_at: '2026-10-25T10:00:00Z', full_name: 'Test Borrower' }
  const oldPushData = { created_at: '2026-10-25T09:30:00Z' }

  const res = simulateAaStatusFiltering({
    latestCamsProfile: oldProfile,
    latestCamsPushDataRecord: oldPushData,
    reloanCutoffMs: cutoff
  })

  assert.equal(res.isReloan, true)
  assert.equal(res.filteredCamsProfile, null)
  assert.equal(res.hasFreshProfile, false)
  assert.equal(res.phase, 'NOT_VERIFIED')
  assert.equal(res.label, 'Not Verified')
  assert.equal(res.aaVerifiedForReloan, false)
})

test('reloan accepts fresh CAMS profile created after closed loan cutoff', () => {
  const cutoff = new Date('2026-11-01T12:00:00Z').getTime()
  // Fresh profile created 1 minute ago (now)
  const freshProfile = { created_at: new Date(Date.now() - 60000).toISOString(), full_name: 'Test Borrower' }

  const res = simulateAaStatusFiltering({
    latestCamsProfile: freshProfile,
    reloanCutoffMs: cutoff
  })

  assert.equal(res.isReloan, true)
  assert.notEqual(res.filteredCamsProfile, null)
  assert.equal(res.hasFreshProfile, true)
  assert.equal(res.phase, 'VERIFIED')
  assert.equal(res.label, 'Verified')
  assert.equal(res.aaVerifiedForReloan, true)
})

test('first-time borrower (no closed loan cutoff) is not filtered', () => {
  const freshProfile = { created_at: new Date(Date.now() - 60000).toISOString(), full_name: 'Test Borrower' }

  const res = simulateAaStatusFiltering({
    latestCamsProfile: freshProfile,
    reloanCutoffMs: 0
  })

  assert.equal(res.isReloan, false)
  assert.notEqual(res.filteredCamsProfile, null)
  assert.equal(res.hasFreshProfile, true)
  assert.equal(res.phase, 'VERIFIED')
  assert.equal(res.label, 'Verified')
  assert.equal(res.aaVerifiedForReloan, false)
})


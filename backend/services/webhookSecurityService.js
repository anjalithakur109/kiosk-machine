/**
 * Webhook security and normalization helpers.
 *
 * Purpose:
 * - verify provider webhook signatures in one reusable place
 * - normalize MoneyOne callback payloads for routes and background flows
 * - keep allowlist/IP checks out of `server.js`
 *
 * Design notes:
 * - crypto and client-IP lookup are injected from the caller
 * - secrets come from a small config object so routes stay framework-agnostic
 * - functions here are pure or near-pure except for injected request inspection
 */

function createWebhookSecurityService({
  crypto,
  getClientIp,
  hubbleWebhookIpAllowlist = '',
  moneyoneWebhookSecret = '',
  generalWebhookSecret = '',
  camsWebhookSecret = ''
} = {}) {
  function getHubbleWebhookAllowlist() {
    return String(hubbleWebhookIpAllowlist || '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)
  }

  function parseIpAllowlist(value) {
    return String(value || '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)
  }

  function isRequestFromAllowedIp(req, allowlist = []) {
    if (!allowlist.length) return true
    const clientIp = String(typeof getClientIp === 'function' ? getClientIp(req) : req?.ip || '').trim()
    if (!clientIp) return false
    return allowlist.some((allowedIp) => clientIp === allowedIp || clientIp.endsWith(`:${allowedIp}`))
  }

  function normalizeMoneyoneEventPayload(payload = {}) {
    return {
      timestamp: String(payload.timestamp || '').trim() || null,
      consentHandle: String(payload.consentHandle || '').trim() || null,
      eventType: String(payload.eventType || '').trim() || null,
      eventStatus: String(payload.eventStatus || payload.consentStatus || '').trim() || null,
      consentId: String(payload.consentId || '').trim() || null,
      vua: String(payload.vua || '').trim() || null,
      eventMessage: String(payload.eventMessage || '').trim() || null,
      productId: String(payload.productID || payload.productId || '').trim() || null,
      accountId: String(payload.accountID || payload.accountId || '').trim() || null,
      fetchType: String(payload.fetchType || '').trim() || null,
      consentExpiry: String(payload.consentExpiry || '').trim() || null,
      dataExpiry: String(payload.dataExpiry || '').trim() || null,
      sessionId: String(payload.sessionId || '').trim() || null,
      clientTxnId: String(payload.clienttxnid || payload.clientTxnId || '').trim() || null
    }
  }

  function getNestedTransactions(node) {
    if (!node || typeof node !== 'object') return []
    if (Array.isArray(node)) return node.flatMap((item) => getNestedTransactions(item))

    const directTransactions = Array.isArray(node.Transaction) ? node.Transaction : []
    const nested = Object.values(node).flatMap((value) => getNestedTransactions(value))
    return [...directTransactions, ...nested]
  }

  function analyzeMoneyoneFiData(payload = {}) {
    const dataItems = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.data?.data) ? payload.data.data : []
    const allTransactions = dataItems.flatMap((item) => getNestedTransactions(item?.Transactions || item))

    const normalizedCredits = allTransactions
      .map((txn) => {
        const amount = Number.parseFloat(String(txn?.amount || txn?.Amount || '0').replace(/,/g, ''))
        const narration = String(txn?.narration || txn?.description || txn?.type || '').trim()
        return {
          amount: Number.isFinite(amount) ? amount : 0,
          narration,
          transactionDateTime: txn?.transactionDateTime || txn?.valueDate || null
        }
      })
      .filter((txn) => txn.amount > 0)

    const salaryCredits = normalizedCredits.filter((txn) => {
      const text = txn.narration.toLowerCase()
      return text.includes('salary') || text.includes('sal') || text.includes('payroll') || text.includes('salary credit')
    })

    const averageSalaryCredit = salaryCredits.length
      ? Number((salaryCredits.reduce((sum, item) => sum + item.amount, 0) / salaryCredits.length).toFixed(2))
      : 0

    return {
      accountsDetected: dataItems.length,
      transactionCount: allTransactions.length,
      salaryCreditCount: salaryCredits.length,
      averageSalaryCredit,
      latestSalaryCredit: salaryCredits[0] || null,
      salaryCredits: salaryCredits.slice(0, 10)
    }
  }

  function computeSignature(rawBody, secret) {
    return crypto.createHmac('sha256', secret).update(rawBody).digest('base64')
  }

  function verifySignature(rawBody, providedSignature, secret) {
    if (!secret || !rawBody || !providedSignature) return false
    const expectedSignature = computeSignature(rawBody, secret)
    const expectedBuffer = Buffer.from(expectedSignature)
    const providedBuffer = Buffer.from(String(providedSignature).trim())
    if (expectedBuffer.length !== providedBuffer.length) return false
    return crypto.timingSafeEqual(expectedBuffer, providedBuffer)
  }

  function buildVerification(rawBody, providedSignature, secret) {
    const signatureRequired = Boolean(secret)
    if (!signatureRequired) {
      return {
        signatureRequired: false,
        verified: true,
        reason: 'signature_not_configured'
      }
    }

    if (!rawBody) {
      return {
        signatureRequired: true,
        verified: false,
        reason: 'missing_raw_body'
      }
    }

    if (!providedSignature) {
      return {
        signatureRequired: true,
        verified: false,
        reason: 'missing_signature'
      }
    }

    return {
      signatureRequired: true,
      verified: verifySignature(rawBody, providedSignature, secret),
      reason: 'checked'
    }
  }

  function getMoneyoneWebhookVerification(rawBody, providedSignature) {
    return buildVerification(rawBody, providedSignature, moneyoneWebhookSecret)
  }

  function getGeneralWebhookVerification(rawBody, providedSignature) {
    return buildVerification(rawBody, providedSignature, generalWebhookSecret)
  }

  function getCamsWebhookVerification(rawBody, providedSignature) {
    return buildVerification(rawBody, providedSignature, camsWebhookSecret)
  }

  return {
    getHubbleWebhookAllowlist,
    parseIpAllowlist,
    isRequestFromAllowedIp,
    normalizeMoneyoneEventPayload,
    analyzeMoneyoneFiData,
    getMoneyoneWebhookVerification,
    getGeneralWebhookVerification,
    getCamsWebhookVerification
  }
}

module.exports = {
  createWebhookSecurityService
}

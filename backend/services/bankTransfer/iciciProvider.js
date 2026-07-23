const crypto = require('crypto')

const {
  toCleanText,
  readMaybePem,
  readMaybeTextFile,
  findMissingFilePaths,
  buildMtlsAgent,
  resolveUrl,
  requestJson,
  maskAccount
} = require('./shared')

const PROVIDER_KEY = 'ICICI'
const IST_OFFSET_MINUTES = 330

// ActCode "0"/"00"/"000" all mean success (the error table uses 0, samples use "000").
const SUCCESS_ACTCODES = new Set(['0'])

// "Deemed Approved" — the transaction MAY have gone through. The doc is explicit:
// do NOT retry, run a Transactional Inquiry to get the final status. Mapping these to
// PROCESSING (not FAILED) is what prevents a double credit.
const DEEMED_APPROVED_ACTCODES = new Set(['11', '17', '30', '31', '32', '33', '63', '73', '80', '102'])

// Gateway-level codes (from the `response` field): timeouts are ambiguous → inquiry.
const GATEWAY_TIMEOUT_CODES = new Set(['8012', '8013'])

/**
 * Setup 2 — ICICI IMPS Transaction API Gateway (P2A + Transactional Inquiry).
 *
 * Built to the shared "APIGW Integration IMPS Transaction" spec:
 *   - Auth       : `apikey` header + IP whitelisting (infra) + HTTPS
 *   - Encryption : Asymmetric RSA — Base64(RSA/ECB/PKCS1(payload, ICICI public key))
 *                  Response comes back encrypted with OUR public key; we decrypt with
 *                  our private key.
 *   - Disbursal  : P2A (Person to Account) — /api/v1/imps_p2a
 *   - Status     : Transactional Inquiry by transRefNo
 *
 * STILL UNCONFIRMED against ICICI (why the ICICI_SPEC_VERIFIED guard stays):
 *   1. Whether the Composite product uses this exact P2A field set or a corporate one
 *   2. Amount format ("1.00" vs "10000") and whether ServiceCharge/Gst apply to us
 *   3. Encryption mode actually enabled for our profile (asymmetric vs hybrid)
 * Set ICICI_SPEC_VERIFIED=true only after a UAT transfer confirms the mapping.
 */
function createIciciProvider({ env = process.env, logger = console } = {}) {
  const config = {
    apiBaseUrl: toCleanText(env.ICICI_API_BASE_URL),
    p2aUrl: toCleanText(env.ICICI_P2A_URL),
    p2aPath: toCleanText(env.ICICI_P2A_PATH),
    inquiryUrl: toCleanText(env.ICICI_INQUIRY_URL),
    inquiryPath: toCleanText(env.ICICI_INQUIRY_PATH),

    apiKey: toCleanText(env.ICICI_API_KEY),
    bcid: toCleanText(env.ICICI_BCID),
    retailerCode: toCleanText(env.ICICI_RETAILER_CODE),
    passCode: toCleanText(env.ICICI_PASS_CODE),
    retailerState: toCleanText(env.ICICI_RETAILER_STATE) || '',

    senderName: toCleanText(env.ICICI_SENDER_NAME) || 'Kiosk Disbursal',
    senderMobile: toCleanText(env.ICICI_SENDER_MOBILE),
    paymentRef: toCleanText(env.ICICI_PAYMENT_REF) || 'FTTransferP2A',
    serviceCharge: toCleanText(env.ICICI_SERVICE_CHARGE) || '0',
    gst: toCleanText(env.ICICI_GST) || '0',

    // ICICI's public key (or X.509 cert) — used to encrypt our request payloads.
    bankPublicKeyPem: readMaybePem({
      pemValue: env.ICICI_BANK_PUBLIC_KEY_PEM,
      pathValue: env.ICICI_BANK_PUBLIC_KEY_PATH
    }),
    // Our private key (PEM) — used to decrypt ICICI's responses.
    // If ICICI issued a .p12, convert it: openssl pkcs12 -in client.p12 -nocerts -nodes -out client_key.pem
    ourPrivateKeyPem: readMaybePem({
      pemValue: env.ICICI_PRIVATE_KEY_PEM,
      pathValue: env.ICICI_PRIVATE_KEY_PATH
    }),
    // 'ASYMMETRIC' (default, per spec) or 'NONE' (plaintext — local/UAT debugging only).
    encryptionMode: (toCleanText(env.ICICI_ENCRYPTION_MODE) || 'ASYMMETRIC').toUpperCase(),

    // Optional mTLS. The IMPS spec does not require it (API key + IP whitelist + HTTPS),
    // but supported in case ICICI mandates a client certificate for our profile.
    mtlsCertPem: readMaybeTextFile({ pathValue: env.ICICI_MTLS_CERT_PATH }),
    mtlsKeyPem: readMaybeTextFile({ pathValue: env.ICICI_MTLS_KEY_PATH }),
    mtlsCaPem: readMaybeTextFile({ pathValue: env.ICICI_MTLS_CA_PATH }),

    specVerified: String(env.ICICI_SPEC_VERIFIED || 'false').trim().toLowerCase() === 'true',
    httpTimeoutMs: Number.parseInt(env.ICICI_HTTP_TIMEOUT_MS || '15000', 10) || 15000
  }

  const missingMtlsFiles = findMissingFilePaths({
    ICICI_MTLS_CERT_PATH: env.ICICI_MTLS_CERT_PATH,
    ICICI_MTLS_KEY_PATH: env.ICICI_MTLS_KEY_PATH,
    ICICI_MTLS_CA_PATH: env.ICICI_MTLS_CA_PATH
  })
  if (missingMtlsFiles.length) {
    logger.warn &&
      logger.warn(
        '[BANK_TRANSFER][ICICI] mTLS paths are configured but the files do not exist; continuing WITHOUT client certificate:',
        missingMtlsFiles.join(', ')
      )
  }

  const encryptionEnabled = config.encryptionMode === 'ASYMMETRIC'

  const resolveP2AUrl = () => resolveUrl(config.apiBaseUrl, config.p2aUrl || config.p2aPath)
  const resolveInquiryUrl = () => resolveUrl(config.apiBaseUrl, config.inquiryUrl || config.inquiryPath)

  const buildRequestAgent = (requestUrl) =>
    buildMtlsAgent({
      requestUrl,
      certPem: config.mtlsCertPem,
      keyPem: config.mtlsKeyPem,
      caPem: config.mtlsCaPem
    })

  const listMissingConfig = () => {
    const missing = []
    if (!config.apiBaseUrl && !config.p2aUrl) missing.push('ICICI_API_BASE_URL')
    if (!resolveP2AUrl()) missing.push('ICICI_P2A_URL or ICICI_P2A_PATH')
    if (!config.apiKey) missing.push('ICICI_API_KEY')
    if (!config.bcid) missing.push('ICICI_BCID')
    if (!config.retailerCode) missing.push('ICICI_RETAILER_CODE')
    if (!config.passCode) missing.push('ICICI_PASS_CODE')
    if (encryptionEnabled && !config.bankPublicKeyPem) {
      missing.push('ICICI_BANK_PUBLIC_KEY_PEM or ICICI_BANK_PUBLIC_KEY_PATH')
    }
    return missing
  }

  const ensureConfigured = () => {
    const missing = listMissingConfig()
    if (missing.length) {
      throw new Error(`Missing ICICI bank transfer configuration: ${missing.join(', ')}`)
    }
  }

  // ---- Encryption (RSA/ECB/PKCS1) ------------------------------------------

  // ICICI may deliver the key as a raw public key or as an X.509 certificate;
  // handle both so operators don't have to convert it.
  function loadEncryptionPublicKey(pem) {
    const text = String(pem || '').trim()
    if (text.includes('BEGIN CERTIFICATE')) {
      return new crypto.X509Certificate(text).publicKey
    }
    return crypto.createPublicKey(text)
  }

  function encryptForIcici(plaintext) {
    try {
      const cipher = crypto.publicEncrypt(
        { key: loadEncryptionPublicKey(config.bankPublicKeyPem), padding: crypto.constants.RSA_PKCS1_PADDING },
        Buffer.from(plaintext, 'utf8')
      )
      return cipher.toString('base64')
    } catch (error) {
      // Pure RSA/PKCS1 caps the payload at (keySize/8 - 11) bytes: ~245 for 2048-bit,
      // ~501 for 4096-bit. If the payload overflows, ICICI's Hybrid mode is required.
      if (/too large|data too large for key size/i.test(error.message)) {
        throw new Error(
          'ICICI payload is too large for pure RSA (asymmetric) encryption. ' +
            'Use a 4096-bit key or switch to ICICI Hybrid mode.'
        )
      }
      throw error
    }
  }

  function decryptFromIcici(base64Cipher) {
    const plain = crypto.privateDecrypt(
      { key: config.ourPrivateKeyPem, padding: crypto.constants.RSA_PKCS1_PADDING },
      Buffer.from(String(base64Cipher || '').trim(), 'base64')
    )
    return plain.toString('utf8')
  }

  // The gateway returns text/plain base64 cipher on the happy path, but plain JSON
  // when encryption is off or on some error responses — handle every shape.
  function parseIciciResponse(responsePayload) {
    if (responsePayload && typeof responsePayload === 'object' && responsePayload.raw == null) {
      return responsePayload
    }
    const rawText = typeof responsePayload === 'string' ? responsePayload : (responsePayload?.raw || '')
    if (!rawText) return responsePayload || {}

    if (encryptionEnabled && config.ourPrivateKeyPem) {
      try {
        return JSON.parse(decryptFromIcici(rawText))
      } catch (error) {
        logger.warn && logger.warn('[BANK_TRANSFER][ICICI] response decryption failed:', error.message)
      }
    }
    try {
      return JSON.parse(rawText)
    } catch (_error) {
      return { raw: rawText }
    }
  }

  // ---- Request builders -----------------------------------------------------

  function istTransactionDate() {
    const nowIst = new Date(Date.now() + IST_OFFSET_MINUTES * 60000)
    const pad = (value) => String(value).padStart(2, '0')
    return (
      `${nowIst.getUTCFullYear()}${pad(nowIst.getUTCMonth() + 1)}${pad(nowIst.getUTCDate())}` +
      `${pad(nowIst.getUTCHours())}${pad(nowIst.getUTCMinutes())}${pad(nowIst.getUTCSeconds())}`
    )
  }

  // TranRefNo must uniquely identify the txn at our end (max 50 char). The
  // deterministic idempotencyRef carries hyphens, so strip to alphanumeric.
  function buildTransactionRef(idempotencyRef) {
    return String(idempotencyRef || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 50)
  }

  function buildP2ARequest(payload) {
    return {
      BeneAccNo: payload.beneficiaryAccountNumber,
      BeneIFSC: payload.beneficiaryIFSC,
      // Spec types Amount as Int but samples send "1.00" as a string — confirm the
      // exact decimal format with ICICI. Sending the plain rupee value for now.
      Amount: String(Number(payload.amount)),
      TranRefNo: buildTransactionRef(payload.idempotencyRef),
      PaymentRef: config.paymentRef,
      SenderName: config.senderName,
      Mobile: payload.mobileNumber || config.senderMobile || '',
      RetailerCode: config.retailerCode,
      PassCode: config.passCode,
      TransactionDate: istTransactionDate(),
      RetailerState: config.retailerState,
      ServiceCharge: config.serviceCharge,
      Gst: config.gst,
      BCID: config.bcid
    }
  }

  function buildInquiryRequest(input) {
    return {
      transRefNo: buildTransactionRef(input.transferReference) || toCleanText(input.transferReference) || '',
      passCode: config.passCode,
      BCID: config.bcid
    }
  }

  // ---- Status mapping (safety-critical) ------------------------------------

  function mapIciciStatus(payload, responseOk) {
    const successFlag =
      payload?.success === true || String(payload?.success || '').toLowerCase() === 'true'

    const actCodeRaw = String(payload?.ActCode ?? payload?.actCode ?? '').trim()
    const actNum = /^\d+$/.test(actCodeRaw) ? String(Number(actCodeRaw)) : actCodeRaw
    const gatewayCodeRaw = String(payload?.response ?? '').trim()
    const gatewayCode = /^\d+$/.test(gatewayCodeRaw) ? gatewayCodeRaw : ''
    const message = String(
      payload?.message ?? payload?.Response ?? (gatewayCode ? '' : payload?.response) ?? ''
    ).trim()
    const providerReference =
      toCleanText(payload?.BankRRN ?? payload?.bankRRN ?? payload?.BankRrn) || null

    if (successFlag || SUCCESS_ACTCODES.has(actNum)) {
      return {
        status: 'SUCCESS',
        providerStatusCode: actCodeRaw || '0',
        providerStatusMessage: message || 'Transfer successful',
        providerReference
      }
    }

    if (DEEMED_APPROVED_ACTCODES.has(actNum) || GATEWAY_TIMEOUT_CODES.has(gatewayCode)) {
      return {
        status: 'PROCESSING',
        providerStatusCode: actCodeRaw || gatewayCode || 'PROCESSING',
        providerStatusMessage: message || 'Transaction pending confirmation — run Transactional Inquiry',
        providerReference
      }
    }

    if (actNum || gatewayCode) {
      return {
        status: 'FAILED',
        providerStatusCode: actCodeRaw || gatewayCode,
        providerStatusMessage: message || 'Transaction rejected',
        providerReference
      }
    }

    // No codes at all: if we reached the gateway, treat as ambiguous (inquiry),
    // otherwise as failed. Ambiguous-as-PROCESSING avoids double-credit.
    return {
      status: responseOk ? 'PROCESSING' : 'FAILED',
      providerStatusCode: responseOk ? 'PROCESSING' : 'FAILED',
      providerStatusMessage:
        message || (responseOk ? 'Ambiguous response — run Transactional Inquiry' : 'Transaction failed'),
      providerReference
    }
  }

  // ---- Public methods -------------------------------------------------------

  async function initiate(payload) {
    ensureConfigured()

    if (!config.specVerified) {
      throw new Error(
        'ICICI adapter is not spec-verified. The P2A field mapping / encryption in iciciProvider.js ' +
          'has not been confirmed against ICICI. Complete a UAT transfer, then set ICICI_SPEC_VERIFIED=true.'
      )
    }

    const p2aUrl = resolveP2AUrl()
    const requestObject = buildP2ARequest(payload)
    const requestJsonStr = JSON.stringify(requestObject)
    const body = encryptionEnabled ? encryptForIcici(requestJsonStr) : requestJsonStr

    logger.info('[BANK_TRANSFER] initiating ICICI IMPS P2A disbursement', {
      loanId: payload.loanId,
      transferReference: requestObject.TranRefNo,
      amount: payload.amount,
      beneficiaryAccountMasked: maskAccount(payload.beneficiaryAccountNumber),
      beneficiaryIFSC: payload.beneficiaryIFSC
    })

    const { response, payload: responsePayload } = await requestJson(
      p2aUrl,
      {
        method: 'POST',
        headers: {
          'Content-Type': encryptionEnabled ? 'text/plain' : 'application/json',
          Accept: '*/*',
          apikey: config.apiKey
        },
        agent: buildRequestAgent(p2aUrl),
        body
      },
      config.httpTimeoutMs
    )

    const decrypted = parseIciciResponse(responsePayload)
    const mappedStatus = mapIciciStatus(decrypted, response.ok)

    return {
      response,
      responsePayload,
      decryptedResponse: decrypted,
      mappedStatus,
      correlationId: requestObject.TranRefNo
    }
  }

  async function fetchStatus(input = {}) {
    ensureConfigured()

    const inquiryUrl = resolveInquiryUrl()
    if (!inquiryUrl) {
      throw new Error('ICICI inquiry endpoint is not configured (ICICI_INQUIRY_URL or ICICI_INQUIRY_PATH)')
    }

    const requestObject = buildInquiryRequest(input)
    const requestJsonStr = JSON.stringify(requestObject)
    const body = encryptionEnabled ? encryptForIcici(requestJsonStr) : requestJsonStr

    const { response, payload: responsePayload } = await requestJson(
      inquiryUrl,
      {
        method: 'POST',
        headers: {
          'Content-Type': encryptionEnabled ? 'text/plain' : 'application/json',
          Accept: '*/*',
          apikey: config.apiKey
        },
        agent: buildRequestAgent(inquiryUrl),
        body
      },
      config.httpTimeoutMs
    )

    const decrypted = parseIciciResponse(responsePayload)
    const mappedStatus = mapIciciStatus(decrypted, response.ok)

    return {
      response,
      responsePayload,
      decryptedResponse: decrypted,
      mappedStatus
    }
  }

  return {
    key: PROVIDER_KEY,
    defaultTransferMode: 'IMPS',
    isConfigured: () => listMissingConfig().length === 0,
    listMissingConfig,
    ensureConfigured,
    initiate,
    fetchStatus,
    // Exposed for a dry-run script: inspect the exact P2A JSON that would go on the
    // wire (before encryption) without calling the bank.
    buildP2ARequest,
    buildInquiryRequest,
    mapIciciStatus
  }
}

module.exports = {
  createIciciProvider,
  PROVIDER_KEY
}

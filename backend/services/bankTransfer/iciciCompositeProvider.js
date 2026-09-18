const path = require('path')
const axios = require('axios')

// The vendored SDK's Crypto.encrypt() hardcodes oaepHashingAlgorithm to "" -- the Composite
// API doc requires "NONE" (RSA/PKCS1) or "SHA1" (OAEP), and rejects "" with HTTP 400 / response
// 8016 "Decryption failed". The SDK's own axios instance runs encryption in a request
// interceptor we have no handle on, so we patch the terminal adapter instead: by the time an
// adapter sees config.data, interceptors have already run and it's the final encrypted JSON
// string, so we can patch just that one field and perform the real HTTPS call ourselves.
// This MUST run before the SDK module below is first required -- it creates its own axios
// instance (`axios.create()`) at module-load time and inherits axios.defaults at that point.
const https = require('https')
axios.defaults.adapter = (config) =>
  new Promise((resolve, reject) => {
    let body = config.data
    try {
      const parsed = JSON.parse(body)
      if (parsed && parsed.oaepHashingAlgorithm === '') parsed.oaepHashingAlgorithm = 'NONE'
      body = JSON.stringify(parsed)
    } catch (_error) {
      // not JSON (or not our envelope) -- send as-is
    }

    const url = new URL(config.baseURL ? config.baseURL + config.url : config.url)
    const bodyBuffer = Buffer.from(body, 'utf8')
    const headers = { ...(config.headers && config.headers.toJSON ? config.headers.toJSON() : config.headers) }
    headers['Content-Length'] = bodyBuffer.length

    const request = https.request(
      { method: (config.method || 'post').toUpperCase(), hostname: url.hostname, path: url.pathname + url.search, headers },
      (response) => {
        const chunks = []
        response.on('data', (chunk) => chunks.push(chunk))
        response.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          let data
          try {
            data = JSON.parse(raw)
          } catch (_error) {
            data = raw
          }
          const result = { data, status: response.statusCode, statusText: response.statusMessage, headers: response.headers, config, request }
          const isOk = config.validateStatus ? config.validateStatus(result.status) : (result.status >= 200 && result.status < 300)
          if (isOk) {
            resolve(result)
          } else {
            reject(Object.assign(new Error(`Request failed with status code ${result.status}`), { response: result, config }))
          }
        })
      }
    )
    request.on('error', reject)
    request.write(bodyBuffer)
    request.end()
  })

const { SdkClient } = require(path.join(__dirname, '..', '..', 'vendor', 'icici-sdk', 'http-core', 'dist', 'index.cjs'))
const { toCleanText } = require('./shared')

const PROVIDER_KEY = 'ICICI_COMPOSITE'
const IST_OFFSET_MINUTES = 330

const SUCCESS_ACTCODES = new Set(['0'])
// Same "Deemed Approved" vocabulary as the IMPS P2A provider (services/bankTransfer/iciciProvider.js)
// -- same bank, same underlying ActCode table. Mapping these to PROCESSING (not FAILED) is what
// prevents a double credit on retry.
const DEEMED_APPROVED_ACTCODES = new Set(['11', '17', '30', '31', '32', '33', '63', '73', '80', '102'])

/**
 * ICICI Composite Pay (IMPS) via ICICI's OFFICIAL Node SDK, vendored into backend/vendor/icici-sdk/.
 * NOT the same product as services/bankTransfer/iciciProvider.js (IMPS P2A Setup 2) -- Composite
 * Pay is a different ICICI API family with its own encrypted envelope (AES+RSA, signed
 * X-ID-Fingerprint header), handled entirely inside the vendored SDK's SdkClient.execute().
 */
function createIciciCompositeProvider({ env = process.env, logger = console } = {}) {
  const config = {
    retailerCode: toCleanText(env.ICICI_COMPOSITE_RETAILER_CODE),
    passCode: toCleanText(env.ICICI_COMPOSITE_PASS_CODE),
    bcid: toCleanText(env.ICICI_COMPOSITE_BCID),
    aggrId: toCleanText(env.ICICI_COMPOSITE_AGGR_ID),
    crpId: toCleanText(env.ICICI_COMPOSITE_CORP_ID),
    crpUsr: toCleanText(env.ICICI_COMPOSITE_USER_ID),
    senderName: toCleanText(env.ICICI_COMPOSITE_SENDER_NAME) || 'Kiosk Disbursal',
    senderMobile: toCleanText(env.ICICI_COMPOSITE_SENDER_MOBILE),
    paymentRef: toCleanText(env.ICICI_COMPOSITE_PAYMENT_REF) || 'ICICompositeTransfer'
  }

  const listMissingConfig = () => {
    const missing = []
    if (!config.retailerCode) missing.push('ICICI_COMPOSITE_RETAILER_CODE')
    if (!config.passCode) missing.push('ICICI_COMPOSITE_PASS_CODE')
    if (!config.bcid) missing.push('ICICI_COMPOSITE_BCID')
    if (!config.aggrId) missing.push('ICICI_COMPOSITE_AGGR_ID')
    if (!config.crpId) missing.push('ICICI_COMPOSITE_CORP_ID')
    if (!config.crpUsr) missing.push('ICICI_COMPOSITE_USER_ID')
    return missing
  }

  const ensureConfigured = () => {
    const missing = listMissingConfig()
    if (missing.length) {
      throw new Error(`Missing ICICI Composite bank transfer configuration: ${missing.join(', ')}`)
    }
  }

  function istTimestamp() {
    const nowIst = new Date(Date.now() + IST_OFFSET_MINUTES * 60000)
    const pad = (value) => String(value).padStart(2, '0')
    return (
      `${nowIst.getUTCFullYear()}${pad(nowIst.getUTCMonth() + 1)}${pad(nowIst.getUTCDate())}` +
      `${pad(nowIst.getUTCHours())}${pad(nowIst.getUTCMinutes())}${pad(nowIst.getUTCSeconds())}`
    )
  }

  function istDate() {
    const nowIst = new Date(Date.now() + IST_OFFSET_MINUTES * 60000)
    const pad = (value) => String(value).padStart(2, '0')
    return `${nowIst.getUTCFullYear()}${pad(nowIst.getUTCMonth() + 1)}${pad(nowIst.getUTCDate())}`
  }

  // TranRefNo must uniquely identify the txn at our end (max 50 char). The deterministic
  // idempotencyRef carries hyphens, so strip to alphanumeric.
  function buildTransactionRef(idempotencyRef) {
    const clean = String(idempotencyRef || '').replace(/[^A-Za-z0-9]/g, '')
    return clean.length <= 50 ? clean : clean.slice(-50)
  }

  function buildImpsPaymentPayload(payload) {
    return {
      localTxnDtTime: istTimestamp(),
      beneAccNo: payload.beneficiaryAccountNumber,
      beneIFSC: payload.beneficiaryIFSC,
      amount: String(Number(payload.amount)),
      tranRefNo: buildTransactionRef(payload.idempotencyRef),
      paymentRef: config.paymentRef,
      senderName: config.senderName,
      mobile: payload.mobileNumber || config.senderMobile || '',
      retailerCode: config.retailerCode,
      passCode: config.passCode,
      bcID: config.bcid,
      aggrId: config.aggrId,
      crpId: config.crpId,
      crpUsr: config.crpUsr
    }
  }

  function buildInquiryPayload(input) {
    return {
      transRefNo: buildTransactionRef(input.transferReference) || toCleanText(input.transferReference) || '',
      date: istDate(),
      recon360: 'N',
      passCode: config.passCode,
      bcID: config.bcid
    }
  }

  // ---- Status mapping (safety-critical) ------------------------------------
  //
  // NOTE: the SDK's top-level `success` field reflects whether the API call/decryption
  // round-trip succeeded -- NOT the bank's transaction outcome. A confirmed live response
  // for a transfer declined for insufficient funds came back with `success: true` and
  // `ActCode: "851"`. Only ActCode/Response are the real business result; `success` is
  // deliberately ignored here so a declined transfer never gets mapped to SUCCESS.
  function mapCompositeStatus(rawPayload, responseOk) {
    const payload = rawPayload?.ImpsResponse || rawPayload || {}
    const actCodeRaw = String(payload?.ActCode ?? '').trim()
    const actNum = /^\d+$/.test(actCodeRaw) ? String(Number(actCodeRaw)) : actCodeRaw
    const message = String(payload?.Response ?? payload?.CheckStatusMessage ?? '').trim()
    const providerReference = toCleanText(payload?.BankRRN) || null

    if (SUCCESS_ACTCODES.has(actNum)) {
      return {
        status: 'SUCCESS',
        providerStatusCode: actCodeRaw || '0',
        providerStatusMessage: message || 'Transfer successful',
        providerReference
      }
    }

    if (DEEMED_APPROVED_ACTCODES.has(actNum)) {
      return {
        status: 'PROCESSING',
        providerStatusCode: actCodeRaw,
        providerStatusMessage: message || 'Transaction pending confirmation — run Transactional Inquiry',
        providerReference
      }
    }

    if (actNum) {
      return {
        status: 'FAILED',
        providerStatusCode: actCodeRaw,
        providerStatusMessage: message || 'Transaction rejected',
        providerReference
      }
    }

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

    const requestObject = buildImpsPaymentPayload(payload)

    logger.info('[BANK_TRANSFER] initiating ICICI Composite IMPS disbursement', {
      loanId: payload.loanId,
      transferReference: requestObject.tranRefNo,
      amount: payload.amount,
      beneficiaryIFSC: payload.beneficiaryIFSC
    })

    const responsePayload = await SdkClient.execute('2006', 'composite', requestObject)
    const mappedStatus = mapCompositeStatus(responsePayload, true)

    if (mappedStatus.status === 'PROCESSING') {
      logger.info('[BANK_TRANSFER] ICICI Composite transfer pending confirmation', { transferReference: requestObject.tranRefNo })
    } else if (mappedStatus.status === 'FAILED') {
      logger.warn('[BANK_TRANSFER] ICICI Composite transfer rejected', { transferReference: requestObject.tranRefNo, providerStatusMessage: mappedStatus.providerStatusMessage })
    }

    return {
      responsePayload,
      decryptedResponse: responsePayload,
      mappedStatus,
      correlationId: requestObject.tranRefNo
    }
  }

  async function fetchStatus(input = {}) {
    ensureConfigured()

    const requestObject = buildInquiryPayload(input)
    const responsePayload = await SdkClient.execute('2008', 'composite', requestObject)
    const mappedStatus = mapCompositeStatus(responsePayload, true)

    return {
      responsePayload,
      decryptedResponse: responsePayload,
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
    // Exposed for a dry-run script: inspect the exact IMPS payload that would go on the
    // wire (before SDK encryption) without calling the bank.
    buildImpsPaymentPayload,
    buildInquiryPayload,
    mapCompositeStatus
  }
}

module.exports = {
  createIciciCompositeProvider,
  PROVIDER_KEY
}

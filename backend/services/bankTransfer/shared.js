const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const http = require('http')
const https = require('https')

function toCleanText(value) {
  const text = String(value ?? '').trim()
  if (!text || ['null', 'undefined', 'nan'].includes(text.toLowerCase())) return null
  return text
}

function toPositiveNumber(value) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

function maskAccount(value) {
  const digits = String(value || '').replace(/\D/g, '')
  if (!digits) return null
  if (digits.length <= 4) return `****${digits}`
  return `****${digits.slice(-4)}`
}

function base64UrlEncode(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
}

function normalizePem(value) {
  const text = toCleanText(value)
  if (!text) return null
  return text.includes('\\n') ? text.replace(/\\n/g, '\n') : text
}

function readMaybePem({ pemValue, pathValue }) {
  const explicitPem = normalizePem(pemValue)
  if (explicitPem) return explicitPem

  const resolvedPath = toCleanText(pathValue)
  if (!resolvedPath) return null

  const absolutePath = path.isAbsolute(resolvedPath)
    ? resolvedPath
    : path.join(process.cwd(), resolvedPath)

  if (!fs.existsSync(absolutePath)) return null
  return fs.readFileSync(absolutePath, 'utf8')
}

function readMaybeTextFile({ pathValue }) {
  const resolvedPath = toCleanText(pathValue)
  if (!resolvedPath) return null

  const absolutePath = path.isAbsolute(resolvedPath)
    ? resolvedPath
    : path.join(process.cwd(), resolvedPath)

  if (!fs.existsSync(absolutePath)) return null
  return fs.readFileSync(absolutePath, 'utf8')
}

// Returns the configured paths that were set but could not be read, so callers can
// warn instead of silently falling back to a weaker transport than the operator expects.
function findMissingFilePaths(pathsByEnvKey = {}) {
  return Object.entries(pathsByEnvKey)
    .filter(([, pathValue]) => {
      const resolvedPath = toCleanText(pathValue)
      if (!resolvedPath) return false
      const absolutePath = path.isAbsolute(resolvedPath)
        ? resolvedPath
        : path.join(process.cwd(), resolvedPath)
      return !fs.existsSync(absolutePath)
    })
    .map(([envKey, pathValue]) => `${envKey}=${pathValue}`)
}

function generateDynamicIv() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
  let iv = ''

  for (let index = 0; index < 16; index += 1) {
    const randomCode = crypto.randomInt(0, chars.length)
    iv += chars.charAt(randomCode)
  }

  return iv
}

function decodeHexSecretKey(secretHexKey) {
  const normalized = String(secretHexKey || '').trim()
  if (!normalized) return null
  if (!/^[0-9a-fA-F]+$/.test(normalized) || normalized.length % 2 !== 0) {
    throw new Error('Invalid hex secret key')
  }

  return Buffer.from(normalized, 'hex')
}

// IDFC references were minted before this helper became provider-aware. Keeping the
// legacy hash input for IDFC means already-issued references stay byte-identical, so
// the bank's own duplicate guard keeps working across this refactor.
function buildDeterministicReference({ providerKey, loanId, amount, accountNumber, ifscCode }) {
  const normalizedAccount = String(accountNumber || '').replace(/\D/g, '')
  const normalizedIfsc = String(ifscCode || '').toUpperCase()
  const prefix = String(providerKey || 'IDFC').toUpperCase()

  const hashInput = prefix === 'IDFC'
    ? `${loanId}|${amount}|${normalizedAccount}|${normalizedIfsc}`
    : `${prefix}|${loanId}|${amount}|${normalizedAccount}|${normalizedIfsc}`

  const hash = crypto.createHash('sha256').update(hashInput).digest('hex').slice(0, 16).toUpperCase()

  return `${prefix}-${loanId}-${hash}`.slice(0, 64)
}

function buildMtlsAgent({ requestUrl, certPem, keyPem, caPem }) {
  const url = new URL(requestUrl)
  if (url.protocol !== 'https:') return undefined

  const hasMtlsConfig = Boolean(certPem || keyPem || caPem)
  if (!hasMtlsConfig) return undefined

  const agentOptions = {
    rejectUnauthorized: true
  }

  if (certPem) agentOptions.cert = certPem
  if (keyPem) agentOptions.key = keyPem
  if (caPem) agentOptions.ca = caPem

  return new https.Agent(agentOptions)
}

function resolveUrl(baseUrl, endpointOrUrl) {
  if (!endpointOrUrl) return null
  if (/^https?:\/\//i.test(endpointOrUrl)) return endpointOrUrl
  if (!baseUrl) return null
  return new URL(endpointOrUrl.startsWith('/') ? endpointOrUrl : `/${endpointOrUrl}`, baseUrl).toString()
}

async function requestJson(requestUrl, requestOptions = {}, timeoutMs = 15000) {
  const url = new URL(requestUrl)
  const transport = url.protocol === 'https:' ? https : http

  return new Promise((resolve, reject) => {
    const headers = { ...(requestOptions.headers || {}) }
    const body = requestOptions.body
    let bodyData = null
    let bodyByteLength = 0
    if (body != null) {
      if (Buffer.isBuffer(body)) {
        bodyData = body
        bodyByteLength = body.length
      } else if (typeof body === 'string') {
        bodyData = body
        bodyByteLength = Buffer.byteLength(body)
      } else if (body instanceof URLSearchParams) {
        bodyData = body.toString()
        bodyByteLength = Buffer.byteLength(bodyData)
      } else {
        bodyData = JSON.stringify(body)
        bodyByteLength = Buffer.byteLength(bodyData)
      }
    }

    if (bodyData && !headers['Content-Length'] && !headers['content-length']) {
      headers['Content-Length'] = bodyByteLength
    }

    const request = transport.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || undefined,
        path: `${url.pathname}${url.search}`,
        method: requestOptions.method || 'GET',
        headers,
        agent: requestOptions.agent,
        timeout: timeoutMs
      },
      (response) => {
        const chunks = []
        response.on('data', (chunk) => chunks.push(chunk))
        response.on('end', () => {
          const rawText = Buffer.concat(chunks).toString('utf8')
          let payload = {}
          if (rawText) {
            try {
              payload = JSON.parse(rawText)
            } catch (_error) {
              payload = { raw: rawText }
            }
          }

          response.ok = response.statusCode >= 200 && response.statusCode < 300
          response.status = response.statusCode
          resolve({ response, payload })
        })
      }
    )

    request.on('error', reject)
    request.on('timeout', () => request.destroy(new Error(`Request timed out after ${timeoutMs}ms`)))

    if (bodyData) {
      request.write(bodyData)
    }

    request.end()
  })
}

function mapBankResponseStatus(responsePayload, responseOk) {
  const statusText = String(
    responsePayload?.status ||
      responsePayload?.Status ||
      responsePayload?.txnStatus ||
      responsePayload?.transactionStatus ||
      responsePayload?.responseStatus ||
      responsePayload?.ActCode ||
      ''
  )
    .trim()
    .toUpperCase()

  const message = String(
    responsePayload?.message ||
      responsePayload?.Message ||
      responsePayload?.reason ||
      responsePayload?.statusMessage ||
      responsePayload?.transactionStatusDescription ||
      responsePayload?.responseMessage ||
      ''
  ).trim()

  const providerReference =
    toCleanText(
      responsePayload?.providerReference ||
        responsePayload?.providerRefNo ||
        responsePayload?.providerTxnId ||
        responsePayload?.txnRefNo ||
        responsePayload?.tranRefNo ||
        responsePayload?.rrn ||
        responsePayload?.utr ||
        responsePayload?.referenceNo
    ) || null

  const successHints = ['SUCCESS', 'SUCCEEDED', 'SUCCESSFUL', 'COMPLETED', 'ACCEPTED', 'APPROVED', '0', '00']
  const pendingHints = ['PENDING', 'PROCESSING', 'IN_PROGRESS', 'IN-PROGRESS', 'SUSPECTED', 'UNKNOWN', 'WAITING']
  const failureHints = ['FAILED', 'FAIL', 'REJECTED', 'DECLINED', 'ERROR', 'TIMEOUT']

  if (successHints.includes(statusText) || responsePayload?.success === true) {
    return {
      status: 'SUCCESS',
      providerStatusCode: statusText || 'SUCCESS',
      providerStatusMessage: message || 'Transfer accepted by bank',
      providerReference
    }
  }

  if (pendingHints.includes(statusText) || responsePayload?.pending === true || responsePayload?.processing === true) {
    return {
      status: 'PROCESSING',
      providerStatusCode: statusText || 'PROCESSING',
      providerStatusMessage: message || 'Transfer is processing at the bank',
      providerReference
    }
  }

  if (failureHints.includes(statusText) || responsePayload?.success === false || responseOk === false) {
    return {
      status: 'FAILED',
      providerStatusCode: statusText || 'FAILED',
      providerStatusMessage: message || 'Bank transfer failed',
      providerReference
    }
  }

  return {
    status: responseOk ? 'PROCESSING' : 'FAILED',
    providerStatusCode: statusText || (responseOk ? 'PROCESSING' : 'FAILED'),
    providerStatusMessage:
      message || (responseOk ? 'Transfer initiated; confirmation pending' : 'Bank transfer failed'),
    providerReference
  }
}

function validateTransferPayload(
  payload = {},
  { providerKey, fallbackMobileNumber = null, minAmount = 0, maxAmount = 0 } = {}
) {
  const loanId = toCleanText(payload.loanId)
  const amount = toPositiveNumber(payload.amount)
  const beneficiaryAccountNumber = String(payload.beneficiaryAccountNumber || '').replace(/\D/g, '')
  const beneficiaryIFSC = String(payload.beneficiaryIFSC || '').trim().toUpperCase()

  if (!loanId) throw new Error('loanId is required for bank transfer')
  if (!amount) throw new Error('Valid amount is required for bank transfer')

  // Business-rule bounds. Both are opt-in (0 = unset) so the live path is
  // unchanged until the operator sets BANK_TRANSFER_MIN/MAX_AMOUNT.
  if (minAmount > 0 && amount < minAmount) {
    throw new Error(`Transfer amount ₹${amount} is below the minimum of ₹${minAmount}`)
  }
  if (maxAmount > 0 && amount > maxAmount) {
    throw new Error(`Transfer amount ₹${amount} exceeds the maximum of ₹${maxAmount}`)
  }

  if (beneficiaryAccountNumber.length < 8) {
    throw new Error('Valid beneficiary account number is required')
  }
  if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(beneficiaryIFSC)) {
    throw new Error('Valid beneficiary IFSC is required')
  }

  return {
    loanId,
    amount,
    beneficiaryAccountNumber,
    beneficiaryIFSC,
    beneficiaryName: toCleanText(payload.beneficiaryName) || 'CUSTOMER',
    mobileNumber: toCleanText(payload.mobileNumber) || fallbackMobileNumber,
    idempotencyRef:
      toCleanText(payload.idempotencyRef) ||
      buildDeterministicReference({
        providerKey,
        loanId,
        amount,
        accountNumber: beneficiaryAccountNumber,
        ifscCode: beneficiaryIFSC
      })
  }
}

module.exports = {
  toCleanText,
  toPositiveNumber,
  maskAccount,
  base64UrlEncode,
  normalizePem,
  readMaybePem,
  readMaybeTextFile,
  findMissingFilePaths,
  generateDynamicIv,
  decodeHexSecretKey,
  buildDeterministicReference,
  buildMtlsAgent,
  resolveUrl,
  requestJson,
  mapBankResponseStatus,
  validateTransferPayload
}

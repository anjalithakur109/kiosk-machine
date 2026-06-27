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

function buildDeterministicReference({ loanId, amount, accountNumber, ifscCode }) {
  const hash = crypto
    .createHash('sha256')
    .update(
      `${loanId}|${amount}|${String(accountNumber || '').replace(/\D/g, '')}|${String(ifscCode || '').toUpperCase()}`
    )
    .digest('hex')
    .slice(0, 16)
    .toUpperCase()

  return `IDFC-${loanId}-${hash}`.slice(0, 64)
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

function createBankTransferService({ env = process.env, logger = console } = {}) {
  const provider = String(env.BANK_TRANSFER_PROVIDER || env.IDFC_PROVIDER || 'IDFC')
    .trim()
    .toUpperCase()

  const enabled = String(
    env.IDFC_DISBURSEMENT_ENABLED ?? env.BANK_TRANSFER_ENABLED ?? 'false'
  )
    .trim()
    .toLowerCase() === 'true'

  const idfcConfig = {
    apiBaseUrl: toCleanText(env.IDFC_API_BASE_URL),
    tokenUrl: toCleanText(env.IDFC_TOKEN_URL),
    tokenPath: toCleanText(env.IDFC_TOKEN_PATH),
    transferUrl: toCleanText(env.IDFC_FUND_TRANSFER_URL),
    transferPath: toCleanText(env.IDFC_FUND_TRANSFER_PATH),
    statusUrl: toCleanText(env.IDFC_STATUS_URL),
    statusPath: toCleanText(env.IDFC_STATUS_PATH),
    clientId: toCleanText(env.IDFC_CLIENT_ID),
    clientSecret: toCleanText(env.IDFC_CLIENT_SECRET),
    chainingToken: toCleanText(env.IDFC_CHAINING_TOKEN || env.chaining_token),
    kid: toCleanText(env.IDFC_KID),
    aud: toCleanText(env.IDFC_AUD),
    scope: toCleanText(env.IDFC_SCOPE),
    source: toCleanText(env.IDFC_SOURCE),
    debtorAccountNo: toCleanText(env.IDFC_DEBIT_ACCOUNT_NO),
    senderName: toCleanText(env.IDFC_SENDER_NAME) || 'Kiosk Disbursal',
    retailerCode: toCleanText(env.IDFC_RETAILER_CODE),
    passCode: toCleanText(env.IDFC_PASS_CODE),
    bcId: toCleanText(env.IDFC_BC_ID),
    mobileNumber: toCleanText(env.IDFC_MOBILE),
    emailId: toCleanText(env.IDFC_EMAIL_ID),
    paymentRef: toCleanText(env.IDFC_PAYMENT_REF) || 'IMPSTransferP2A',
    transferMode: toCleanText(env.IDFC_DEFAULT_TRANSFER_MODE) || 'IMPS',
    jwtPrivateKeyPem: readMaybePem({
      pemValue: env.IDFC_JWT_PRIVATE_KEY_PEM,
      pathValue: env.IDFC_JWT_PRIVATE_KEY_PATH
    }),
    aesSecretHexKey: toCleanText(env.IDFC_AES_SECRET_HEX_KEY),
    mtlsCertPem: readMaybeTextFile({ pathValue: env.IDFC_MTLS_CERT_PATH }),
    mtlsKeyPem: readMaybeTextFile({ pathValue: env.IDFC_MTLS_KEY_PATH }),
    mtlsCaPem: readMaybeTextFile({ pathValue: env.IDFC_MTLS_CA_PATH }),
    httpTimeoutMs: Number.parseInt(env.IDFC_HTTP_TIMEOUT_MS || '15000', 10) || 15000
  }

  let cachedBearerToken = ''
  let cachedBearerTokenExpiresAtEpoch = 0

  const resolveUrl = (baseUrl, endpointOrUrl) => {
    if (!endpointOrUrl) return null
    if (/^https?:\/\//i.test(endpointOrUrl)) return endpointOrUrl
    if (!baseUrl) return null
    return new URL(endpointOrUrl.startsWith('/') ? endpointOrUrl : `/${endpointOrUrl}`, baseUrl).toString()
  }

  const resolveTokenUrl = () => resolveUrl(idfcConfig.apiBaseUrl, idfcConfig.tokenUrl || idfcConfig.tokenPath)
  const resolveTransferUrl = () =>
    resolveUrl(idfcConfig.apiBaseUrl, idfcConfig.transferUrl || idfcConfig.transferPath)
  const resolveStatusUrl = () =>
    resolveUrl(idfcConfig.apiBaseUrl, idfcConfig.statusUrl || idfcConfig.statusPath)

  const validateTransferPayload = (payload = {}) => {
    const loanId = toCleanText(payload.loanId)
    const amount = toPositiveNumber(payload.amount)
    const beneficiaryAccountNumber = String(payload.beneficiaryAccountNumber || '').replace(/\D/g, '')
    const beneficiaryIFSC = String(payload.beneficiaryIFSC || '').trim().toUpperCase()

    if (!loanId) throw new Error('loanId is required for bank transfer')
    if (!amount) throw new Error('Valid amount is required for bank transfer')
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
      mobileNumber: toCleanText(payload.mobileNumber) || idfcConfig.mobileNumber,
      idempotencyRef:
        toCleanText(payload.idempotencyRef) ||
        buildDeterministicReference({
          loanId,
          amount,
          accountNumber: beneficiaryAccountNumber,
          ifscCode: beneficiaryIFSC
        })
    }
  }

  const ensureIdfcConfigured = () => {
    const missing = []
    if (!idfcConfig.apiBaseUrl) missing.push('IDFC_API_BASE_URL')
    if (!resolveTokenUrl()) missing.push('IDFC_TOKEN_URL or IDFC_TOKEN_PATH')
    if (!resolveTransferUrl()) missing.push('IDFC_FUND_TRANSFER_URL or IDFC_FUND_TRANSFER_PATH')
    if (!idfcConfig.clientId) missing.push('IDFC_CLIENT_ID')
    if (!idfcConfig.kid) missing.push('IDFC_KID')
    if (!idfcConfig.aud) missing.push('IDFC_AUD')
    if (!idfcConfig.scope) missing.push('IDFC_SCOPE')
    if (!idfcConfig.source) missing.push('IDFC_SOURCE')
    if (!idfcConfig.debtorAccountNo) missing.push('IDFC_DEBIT_ACCOUNT_NO')
    if (!idfcConfig.jwtPrivateKeyPem) missing.push('IDFC_JWT_PRIVATE_KEY_PEM or IDFC_JWT_PRIVATE_KEY_PATH')

    if (!idfcConfig.aesSecretHexKey) missing.push('IDFC_AES_SECRET_HEX_KEY')

    if (missing.length) {
      throw new Error(`Missing IDFC bank transfer configuration: ${missing.join(', ')}`)
    }
  }

  function generateIdfcJwtAssertion() {
    const nowEpoch = Math.floor(Date.now() / 1000)
    const payload = {
      jti: crypto.randomUUID(),
      sub: idfcConfig.clientId,
      iss: idfcConfig.clientId,
      aud: idfcConfig.aud,
      iat: nowEpoch,
      exp: nowEpoch + 300
    }

    const header = {
      typ: 'JWT',
      alg: 'RS256',
      kid: idfcConfig.kid
    }

    const signingInput = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(JSON.stringify(payload))}`
    const signer = crypto.createSign('RSA-SHA256')
    signer.update(signingInput)
    signer.end()

    const signature = signer.sign(idfcConfig.jwtPrivateKeyPem)
    return `${signingInput}.${base64UrlEncode(signature)}`
  }

  async function exchangeBearerToken() {
    const nowEpoch = Math.floor(Date.now() / 1000)
    if (cachedBearerToken && cachedBearerTokenExpiresAtEpoch > nowEpoch + 60) {
      return cachedBearerToken
    }

    const tokenUrl = resolveTokenUrl()
    if (!tokenUrl) {
      throw new Error('IDFC token endpoint is not configured')
    }

    const assertion = generateIdfcJwtAssertion()
    const isV2 = tokenUrl.includes('session-management')
    let body
    let contentType

    if (isV2) {
      const jsonBody = {
        grant_type: 'client_credentials',
        scope: idfcConfig.scope,
        client_id: idfcConfig.clientId,
        client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
        client_assertion: assertion
      }
      if (idfcConfig.clientSecret) jsonBody.client_secret = idfcConfig.clientSecret
      body = JSON.stringify(jsonBody)
      contentType = 'application/json'
    } else {
      const params = new URLSearchParams()
      params.set('grant_type', 'client_credentials')
      params.set('scope', idfcConfig.scope)
      params.set('client_id', idfcConfig.clientId)
      params.set('client_assertion_type', 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer')
      params.set('client_assertion', assertion)
      if (idfcConfig.clientSecret) params.set('client_secret', idfcConfig.clientSecret)
      body = params
      contentType = 'application/x-www-form-urlencoded'
    }

    const headers = {
      Accept: 'application/json',
      'Content-Type': contentType
    }

    if (idfcConfig.chainingToken) {
      headers['X-TOKEN-CHAIN-KEY'] = idfcConfig.chainingToken
    }

    const { response, payload } = await requestJson(
      tokenUrl,
      {
        method: 'POST',
        headers,
        agent: buildRequestAgent(tokenUrl),
        body
      },
      idfcConfig.httpTimeoutMs
    )

    if (!response.ok) {
      const message =
        payload?.error_description ||
        payload?.error_description_message ||
        payload?.message ||
        `IDFC token request failed with status ${response.status}`
      const error = new Error(message)
      error.statusCode = response.status
      error.payload = payload
      throw error
    }

    const token = String(payload?.access_token || payload?.token || '').trim()
    const expiresInSecs = Math.max(
      60,
      Number(payload?.expires_in || payload?.expiresIn || payload?.expiresInSecs || 0) || 0
    )
    const newChainingToken = payload?.client_token_chain_key

    if (!token) {
      throw new Error('IDFC token response did not return an access token')
    }

    if (newChainingToken && newChainingToken !== idfcConfig.chainingToken) {
      idfcConfig.chainingToken = newChainingToken
      try {
        const envPath = path.resolve(process.cwd(), 'backend', '.env')
        if (fs.existsSync(envPath)) {
          let envContent = fs.readFileSync(envPath, 'utf8')
          envContent = envContent.replace(
            /IDFC_CHAINING_TOKEN=.*(\n|$)/g,
            `IDFC_CHAINING_TOKEN=${newChainingToken}\n`
          )
          fs.writeFileSync(envPath, envContent)
          logger.info && logger.info('[BANK_TRANSFER] Successfully updated IDFC_CHAINING_TOKEN in .env')
        }
      } catch (err) {
        logger.error && logger.error('[BANK_TRANSFER] Failed to update IDFC_CHAINING_TOKEN in .env', err)
      }
    }

    cachedBearerToken = token
    cachedBearerTokenExpiresAtEpoch = nowEpoch + expiresInSecs
    return token
  }

  function buildTransferRequestPayload(payload) {
    const formattedAmount = String(Number(payload.amount))
    const transferReference = payload.idempotencyRef

    return {
      initiateAuthGenericFundTransferAPIReq: {
        tellerBranch: '',
        tellerID: '',
        transactionID: transferReference.slice(0, 35),
        debitAccountNumber: idfcConfig.debtorAccountNo,
        creditAccountNumber: payload.beneficiaryAccountNumber,
        remitterName: idfcConfig.senderName,
        amount: formattedAmount,
        currency: 'INR',
        transactionType: idfcConfig.transferMode,
        paymentDescription: `LN${payload.loanId}`.slice(0, 7),
        beneficiaryIFSC: payload.beneficiaryIFSC,
        beneficiaryName: payload.beneficiaryName,
        beneficiaryAddress: '',
        emailID: idfcConfig.emailId || '',
        mobileNo: payload.mobileNumber || idfcConfig.mobileNumber || ''
      }
    }
  }

  function buildRequestAgent(requestUrl) {
    const url = new URL(requestUrl)
    if (url.protocol !== 'https:') return undefined

    const hasMtlsConfig = Boolean(idfcConfig.mtlsCertPem || idfcConfig.mtlsKeyPem || idfcConfig.mtlsCaPem)
    if (!hasMtlsConfig) return undefined

    const agentOptions = {
      rejectUnauthorized: true
    }

    if (idfcConfig.mtlsCertPem) agentOptions.cert = idfcConfig.mtlsCertPem
    if (idfcConfig.mtlsKeyPem) agentOptions.key = idfcConfig.mtlsKeyPem
    if (idfcConfig.mtlsCaPem) agentOptions.ca = idfcConfig.mtlsCaPem

    return new https.Agent(agentOptions)
  }

  function encryptRequestPayload(requestPayload) {
    const rawPayload = JSON.stringify(requestPayload)
    const secretKeyBuffer = decodeHexSecretKey(idfcConfig.aesSecretHexKey)
    if (!secretKeyBuffer || ![16, 24, 32].includes(secretKeyBuffer.length)) {
      throw new Error('Invalid Key Length, Must be 16/24/32 bytes')
    }

    const initVector = generateDynamicIv()
    const ivBuffer = Buffer.from(initVector, 'utf8')
    const cipher = crypto.createCipheriv(`aes-${secretKeyBuffer.length * 8}-cbc`, secretKeyBuffer, ivBuffer)
    const encryptedBytes = Buffer.concat([cipher.update(rawPayload, 'utf8'), cipher.final()])
    const finalPayload = Buffer.concat([ivBuffer, encryptedBytes])

    return finalPayload.toString('base64')
  }

  function decryptRequestPayload(encryptedPayload) {
    const secretKeyBuffer = decodeHexSecretKey(idfcConfig.aesSecretHexKey)
    if (!secretKeyBuffer || ![16, 24, 32].includes(secretKeyBuffer.length)) {
      throw new Error('Invalid Key Length, Must be 16/24/32 bytes')
    }

    const encryptedCombinedBytes = Buffer.from(String(encryptedPayload || ''), 'base64')
    if (encryptedCombinedBytes.length < 17) {
      throw new Error('Invalid encrypted payload')
    }

    const iv = encryptedCombinedBytes.subarray(0, 16)
    const encryptedBytes = encryptedCombinedBytes.subarray(16)
    const decipher = crypto.createDecipheriv(`aes-${secretKeyBuffer.length * 8}-cbc`, secretKeyBuffer, iv)
    const decryptedBytes = Buffer.concat([decipher.update(encryptedBytes), decipher.final()])

    return decryptedBytes.toString('utf8')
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

  async function callTransferApi({ payload, token }) {
    const transferUrl = resolveTransferUrl()
    if (!transferUrl) {
      throw new Error('IDFC transfer endpoint is not configured')
    }

    const correlationId = crypto.randomUUID()
    const requestPayload = buildTransferRequestPayload(payload)
    const encryptedRequest = encryptRequestPayload(requestPayload)
    const headers = {
      'Content-Type': 'application/octet-stream',
      Authorization: `Bearer ${token}`,
      correlationID: correlationId
    }

    if (idfcConfig.source) {
      headers.source = idfcConfig.source
    }

    logger.info('[BANK_TRANSFER] initiating IDFC disbursement', {
      loanId: payload.loanId,
      transferReference: payload.idempotencyRef,
      amount: payload.amount,
      beneficiaryAccountMasked: maskAccount(payload.beneficiaryAccountNumber),
      beneficiaryIFSC: payload.beneficiaryIFSC,
      correlationId
    })

    const { response, payload: responsePayload } = await requestJson(
      transferUrl,
      {
        method: 'POST',
        headers,
        agent: buildRequestAgent(transferUrl),
        body: encryptedRequest
      },
      idfcConfig.httpTimeoutMs
    )

    // If IDFC response is encrypted, decrypt and use inner payload for status mapping
    const encryptedValue =
      typeof responsePayload === 'string'
        ? responsePayload
        : responsePayload?.encryptedData ||
          responsePayload?.data ||
          responsePayload?.response ||
          responsePayload?.payload ||
          null

    let decryptedResponse = null
    let decryptedPayload = null
    if (encryptedValue && typeof encryptedValue === 'string') {
      try {
        decryptedResponse = decryptRequestPayload(encryptedValue)
        decryptedPayload = JSON.parse(decryptedResponse)
      } catch (_error) {
        decryptedResponse = null
        decryptedPayload = null
      }
    }

    // Use decrypted inner payload for status mapping if available, else outer envelope
    const statusSourcePayload = decryptedPayload || responsePayload
    const mappedStatus = mapBankResponseStatus(statusSourcePayload, response.ok)

    return {
      response,
      responsePayload,
      decryptedResponse,
      mappedStatus,
      correlationId
    }
  }

  async function fetchTransferStatus(input = {}) {
    const statusUrl = resolveStatusUrl()
    if (!statusUrl) {
      throw new Error('IDFC status endpoint is not configured')
    }

    const token = await exchangeBearerToken()
    const transferReference = toCleanText(input.transferReference)
    const providerReference = toCleanText(input.providerReference)

    const query = new URLSearchParams()
    if (transferReference) query.set('tranRefNo', transferReference)
    if (providerReference) query.set('providerRefNo', providerReference)

    const url = query.toString() ? `${statusUrl}${statusUrl.includes('?') ? '&' : '?'}${query.toString()}` : statusUrl

    const { response, payload } = await requestJson(
      url,
      {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${token}`,
          source: idfcConfig.source
        },
        agent: buildRequestAgent(url)
      },
      idfcConfig.httpTimeoutMs
    )

    const mappedStatus = mapBankResponseStatus(payload, response.ok)
    return {
      response,
      responsePayload: payload,
      mappedStatus
    }
  }

  async function initiateBankTransfer(input = {}) {
    const payload = validateTransferPayload(input)

    if (!enabled) {
      return {
        success: true,
        status: 'SKIPPED',
        provider,
        message: 'Bank transfer integration is disabled; skipping live transfer',
        transferReference: payload.idempotencyRef,
        transferMeta: {
          loanId: payload.loanId,
          amount: payload.amount,
          beneficiaryAccountMasked: maskAccount(payload.beneficiaryAccountNumber),
          beneficiaryIFSC: payload.beneficiaryIFSC
        }
      }
    }

    if (provider !== 'IDFC') {
      throw new Error(`Unsupported BANK_TRANSFER_PROVIDER: ${provider}`)
    }

    ensureIdfcConfigured()

    const token = await exchangeBearerToken()
    const transferResult = await callTransferApi({
      payload,
      token
    })

    const providerStatus = transferResult.mappedStatus.status
    const success = providerStatus !== 'FAILED'
    const processing = providerStatus === 'PROCESSING'

    if (success) {
      logger.info('[BANK_TRANSFER] IDFC transfer accepted', {
        loanId: payload.loanId,
        transferReference: payload.idempotencyRef,
        providerReference: transferResult.mappedStatus.providerReference,
        amount: payload.amount,
        beneficiaryAccountMasked: maskAccount(payload.beneficiaryAccountNumber),
        beneficiaryIFSC: payload.beneficiaryIFSC
      })
    } else if (processing) {
      logger.info('[BANK_TRANSFER] IDFC transfer pending confirmation', {
        loanId: payload.loanId,
        transferReference: payload.idempotencyRef,
        providerReference: transferResult.mappedStatus.providerReference,
        amount: payload.amount,
        beneficiaryAccountMasked: maskAccount(payload.beneficiaryAccountNumber),
        beneficiaryIFSC: payload.beneficiaryIFSC
      })
    } else {
      logger.warn('[BANK_TRANSFER] IDFC transfer rejected', {
        loanId: payload.loanId,
        transferReference: payload.idempotencyRef,
        providerReference: transferResult.mappedStatus.providerReference,
        amount: payload.amount,
        beneficiaryAccountMasked: maskAccount(payload.beneficiaryAccountNumber),
        beneficiaryIFSC: payload.beneficiaryIFSC
      })
    }

    return {
      success,
      status: providerStatus,
      provider: 'IDFC',
      message: transferResult.mappedStatus.providerStatusMessage,
      transferReference: payload.idempotencyRef,
      providerReference: transferResult.mappedStatus.providerReference,
      providerStatusCode: transferResult.mappedStatus.providerStatusCode,
      providerStatusMessage: transferResult.mappedStatus.providerStatusMessage,
      transferMeta: {
        loanId: payload.loanId,
        amount: payload.amount,
        beneficiaryAccountMasked: maskAccount(payload.beneficiaryAccountNumber),
        beneficiaryIFSC: payload.beneficiaryIFSC,
        beneficiaryName: payload.beneficiaryName
      },
      responsePayload: transferResult.responsePayload
    }
  }

  return {
    isEnabled: () => enabled,
    getProvider: () => provider,
    generateIdfcJwtAssertion,
    exchangeBearerToken,
    encryptRequestPayload,
    decryptRequestPayload,
    fetchTransferStatus,
    initiateBankTransfer
  }
}

module.exports = {
  createBankTransferService
}

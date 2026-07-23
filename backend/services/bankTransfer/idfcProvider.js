const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const {
  toCleanText,
  base64UrlEncode,
  readMaybePem,
  readMaybeTextFile,
  findMissingFilePaths,
  generateDynamicIv,
  decodeHexSecretKey,
  buildMtlsAgent,
  resolveUrl,
  requestJson,
  mapBankResponseStatus,
  maskAccount
} = require('./shared')

const PROVIDER_KEY = 'IDFC'

// Setup 1. Auth is OAuth2 client-credentials with an RS256 JWT client assertion; the
// transfer payload itself is AES-CBC encrypted with a dynamic IV and sent as octet-stream.
function createIdfcProvider({ env = process.env, logger = console } = {}) {
  const config = {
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

  // mTLS paths that point at nothing used to disable mTLS silently, which reads as
  // "client cert configured" while the handshake goes out anonymous. Say it out loud.
  const missingMtlsFiles = findMissingFilePaths({
    IDFC_MTLS_CERT_PATH: env.IDFC_MTLS_CERT_PATH,
    IDFC_MTLS_KEY_PATH: env.IDFC_MTLS_KEY_PATH,
    IDFC_MTLS_CA_PATH: env.IDFC_MTLS_CA_PATH
  })
  if (missingMtlsFiles.length) {
    logger.warn &&
      logger.warn(
        '[BANK_TRANSFER][IDFC] mTLS paths are configured but the files do not exist; continuing WITHOUT client certificate:',
        missingMtlsFiles.join(', ')
      )
  }

  let cachedBearerToken = ''
  let cachedBearerTokenExpiresAtEpoch = 0

  const resolveTokenUrl = () => resolveUrl(config.apiBaseUrl, config.tokenUrl || config.tokenPath)
  const resolveTransferUrl = () => resolveUrl(config.apiBaseUrl, config.transferUrl || config.transferPath)
  const resolveStatusUrl = () => resolveUrl(config.apiBaseUrl, config.statusUrl || config.statusPath)

  const buildRequestAgent = (requestUrl) =>
    buildMtlsAgent({
      requestUrl,
      certPem: config.mtlsCertPem,
      keyPem: config.mtlsKeyPem,
      caPem: config.mtlsCaPem
    })

  const listMissingConfig = () => {
    const missing = []
    if (!config.apiBaseUrl) missing.push('IDFC_API_BASE_URL')
    if (!resolveTokenUrl()) missing.push('IDFC_TOKEN_URL or IDFC_TOKEN_PATH')
    if (!resolveTransferUrl()) missing.push('IDFC_FUND_TRANSFER_URL or IDFC_FUND_TRANSFER_PATH')
    if (!config.clientId) missing.push('IDFC_CLIENT_ID')
    if (!config.kid) missing.push('IDFC_KID')
    if (!config.aud) missing.push('IDFC_AUD')
    if (!config.scope) missing.push('IDFC_SCOPE')
    if (!config.source) missing.push('IDFC_SOURCE')
    if (!config.debtorAccountNo) missing.push('IDFC_DEBIT_ACCOUNT_NO')
    if (!config.jwtPrivateKeyPem) missing.push('IDFC_JWT_PRIVATE_KEY_PEM or IDFC_JWT_PRIVATE_KEY_PATH')
    if (!config.aesSecretHexKey) missing.push('IDFC_AES_SECRET_HEX_KEY')
    return missing
  }

  const ensureConfigured = () => {
    const missing = listMissingConfig()
    if (missing.length) {
      throw new Error(`Missing IDFC bank transfer configuration: ${missing.join(', ')}`)
    }
  }

  function generateIdfcJwtAssertion() {
    const nowEpoch = Math.floor(Date.now() / 1000)
    const payload = {
      jti: crypto.randomUUID(),
      sub: config.clientId,
      iss: config.clientId,
      aud: config.aud,
      iat: nowEpoch,
      exp: nowEpoch + 300
    }

    const header = {
      typ: 'JWT',
      alg: 'RS256',
      kid: config.kid
    }

    const signingInput = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(JSON.stringify(payload))}`
    const signer = crypto.createSign('RSA-SHA256')
    signer.update(signingInput)
    signer.end()

    const signature = signer.sign(config.jwtPrivateKeyPem)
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
    const body = new URLSearchParams()
    body.set('grant_type', 'client_credentials')
    body.set('scope', config.scope)
    body.set('client_id', config.clientId)
    body.set('client_assertion_type', 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer')
    body.set('client_assertion', assertion)

    if (config.clientSecret) {
      body.set('client_secret', config.clientSecret)
    }

    const headers = {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded'
    }

    if (config.chainingToken) {
      headers['X-TOKEN-CHAIN-KEY'] = config.chainingToken
    }

    const { response, payload } = await requestJson(
      tokenUrl,
      {
        method: 'POST',
        headers,
        agent: buildRequestAgent(tokenUrl),
        body
      },
      config.httpTimeoutMs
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

    if (newChainingToken && newChainingToken !== config.chainingToken) {
      config.chainingToken = newChainingToken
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
        transactionID: transferReference.replace(/[^A-Za-z0-9]/g, '').slice(0, 20),
        debitAccountNumber: config.debtorAccountNo,
        creditAccountNumber: payload.beneficiaryAccountNumber,
        remitterName: config.senderName,
        amount: formattedAmount,
        currency: 'INR',
        transactionType: payload.transferMode || config.transferMode,
        paymentDescription: `LN${payload.loanId}`.slice(0, 7),
        beneficiaryIFSC: payload.beneficiaryIFSC,
        beneficiaryName: payload.beneficiaryName,
        beneficiaryAddress: '',
        emailID: config.emailId || '',
        mobileNo: payload.mobileNumber || config.mobileNumber || ''
      }
    }
  }

  function encryptRequestPayload(requestPayload) {
    const rawPayload = JSON.stringify(requestPayload)
    const secretKeyBuffer = decodeHexSecretKey(config.aesSecretHexKey)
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
    const secretKeyBuffer = decodeHexSecretKey(config.aesSecretHexKey)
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

  async function initiate(payload) {
    ensureConfigured()

    const token = await exchangeBearerToken()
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

    if (config.source) {
      headers.source = config.source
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
      config.httpTimeoutMs
    )

    // If IDFC response is encrypted, decrypt and use inner payload for status mapping
    const encryptedValue =
      typeof responsePayload === 'string'
        ? responsePayload
        : responsePayload?.encryptedData ||
          responsePayload?.data ||
          responsePayload?.response ||
          responsePayload?.payload ||
          responsePayload?.raw ||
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

    // Unwrap IDFC nested response structure if present
    const idfcInner = decryptedPayload?.initiateAuthGenericFundTransferAPIResp
    const statusSourcePayload = idfcInner
      ? {
          status: idfcInner.metaData?.status,
          message: idfcInner.metaData?.message,
          providerReference:
            idfcInner.resourceData?.transactionReferenceNo ||
            idfcInner.resourceData?.rrn ||
            idfcInner.resourceData?.utr ||
            idfcInner.resourceData?.tranRefNo ||
            null
        }
      : decryptedPayload || responsePayload
    const mappedStatus = mapBankResponseStatus(statusSourcePayload, response.ok)

    return {
      response,
      responsePayload,
      decryptedResponse,
      mappedStatus,
      correlationId
    }
  }

  async function fetchStatus(input = {}) {
    ensureConfigured()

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
          source: config.source
        },
        agent: buildRequestAgent(url)
      },
      config.httpTimeoutMs
    )

    const mappedStatus = mapBankResponseStatus(payload, response.ok)
    return {
      response,
      responsePayload: payload,
      mappedStatus
    }
  }

  return {
    key: PROVIDER_KEY,
    defaultTransferMode: config.transferMode,
    isConfigured: () => listMissingConfig().length === 0,
    listMissingConfig,
    ensureConfigured,
    initiate,
    fetchStatus,
    // IDFC-specific helpers kept on the provider so the existing debug/test scripts
    // (scripts/test-bank-transfer.js, scripts/debug-bank-transfer.js) keep working.
    generateIdfcJwtAssertion,
    exchangeBearerToken,
    encryptRequestPayload,
    decryptRequestPayload
  }
}

module.exports = {
  createIdfcProvider,
  PROVIDER_KEY
}

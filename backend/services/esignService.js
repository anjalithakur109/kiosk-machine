/**
 * eSign and Signzy doc-signer service.
 *
 * Purpose:
 * - centralize Signzy certificate creation and PDF signing helpers
 * - keep payload validation and eSign log persistence out of `server.js`
 * - support both direct `/api/esign` routes and sanction-letter signing flow
 */

function createEsignService({
  db,
  fs,
  sendHttpRequest,
  parseInteger,
  getClientIp,
  config = {}
} = {}) {
  const SIGNZY_SIGNATURE_POSITIONS = new Set([
    'TOPLEFT',
    'TOPCENTER',
    'TOPRIGHT',
    'MIDDLELEFT',
    'MIDDLECENTER',
    'MIDDLERIGHT',
    'BOTTOMLEFT',
    'BOTTOMCENTER',
    'BOTTOMRIGHT',
    'CUSTOMIZE'
  ])

  function createApiError(statusCode, message, details = null) {
    const error = new Error(message)
    error.statusCode = statusCode
    if (details !== null) {
      error.details = details
    }
    return error
  }

  function sanitizeEsignPayloadForLog(payload = {}) {
    if (!payload || typeof payload !== 'object') return {}

    const sanitized = { ...payload }
    const rawPdf = sanitized.pdf
    if (typeof rawPdf === 'string' && rawPdf.trim()) {
      const trimmedPdf = rawPdf.trim()
      sanitized.pdf = {
        kind: /^https?:\/\//i.test(trimmedPdf) ? 'url' : 'base64',
        length: trimmedPdf.length
      }
    }

    if (Array.isArray(sanitized.signatures)) {
      sanitized.signatures = sanitized.signatures.map((item) => ({
        pageNo: item?.pageNo || [],
        signaturePosition: item?.signaturePosition || [],
        height: item?.height ?? null,
        width: item?.width ?? null,
        xCoordinate: item?.xCoordinate || null,
        yCoordinate: item?.yCoordinate || null
      }))
    }

    return sanitized
  }

  async function insertEsignLog(req, details = {}) {
    try {
      await db.execute(
        `INSERT INTO esign_logs
         (endpoint, flow_type, loan_id, user_id, mobile_number, email, customer_name, signer_name, signer_designation, certificate_id, provider_reference_id, request_payload, response_payload, status, reason, ip_address, user_agent)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          details.endpoint || null,
          details.flowType || null,
          details.loanId || null,
          details.userId || null,
          details.mobileNumber || null,
          details.email || null,
          details.customerName || null,
          details.signerName || null,
          details.signerDesignation || null,
          details.certificateId || null,
          details.providerReferenceId || null,
          JSON.stringify(sanitizeEsignPayloadForLog(details.requestPayload || {})),
          JSON.stringify(details.responsePayload || {}),
          details.status || null,
          details.reason || null,
          details.ipAddress || (req ? getClientIp(req) : null),
          String(details.userAgent || req?.headers?.['user-agent'] || '').slice(0, 500)
        ]
      )
    } catch (error) {
      console.error('eSign Log Error:', error.message)
    }
  }

  function isSignzyDocSignerEnabled() {
    return Boolean(
      config.SIGNZY_DOC_SIGNER_AUTH_TOKEN &&
      config.SIGNZY_DOC_SIGNER_LOGO_URL &&
      config.SIGNZY_DOC_SIGNER_SIGNER_NAME &&
      config.SIGNZY_DOC_SIGNER_SIGNER_DESIGNATION
    )
  }

  function buildSignzyDocSignerPayload(pdfBase64, context = {}) {
    const pageNo = config.SIGNZY_DOC_SIGNER_PAGE_NO.toUpperCase() === 'LAST'
      ? 'LAST'
      : config.SIGNZY_DOC_SIGNER_PAGE_NO.toUpperCase() === 'ALL'
        ? 'ALL'
        : parseInteger(config.SIGNZY_DOC_SIGNER_PAGE_NO, 1)
    const signaturePosition = String(config.SIGNZY_DOC_SIGNER_SIGNATURE_POSITION || 'BOTTOMRIGHT').trim().toUpperCase()
    const signature = {
      pageNo: [pageNo],
      signaturePosition: [signaturePosition],
      height: config.SIGNZY_DOC_SIGNER_HEIGHT,
      width: config.SIGNZY_DOC_SIGNER_WIDTH
    }

    if (signaturePosition === 'CUSTOMIZE') {
      signature.xCoordinate = [config.SIGNZY_DOC_SIGNER_X]
      signature.yCoordinate = [config.SIGNZY_DOC_SIGNER_Y]
    }

    const payload = {
      pdf: pdfBase64,
      signatureOptions: config.SIGNZY_DOC_SIGNER_SIGNATURE_OPTION,
      certificateId: '',
      signatures: [signature],
      logoUrl: config.SIGNZY_DOC_SIGNER_LOGO_URL,
      fileTtl: config.SIGNZY_DOC_SIGNER_FILE_TTL
    }

    if (config.SIGNZY_DOC_SIGNER_SIGNATURE_OPTION === 'docSignerClass3') {
      payload.reason = String(context.reason || config.SIGNZY_DOC_SIGNER_REASON || 'Loan Sanction Letter').slice(0, 250)
      payload.location = String(context.location || config.SIGNZY_DOC_SIGNER_LOCATION || 'Bangalore').slice(0, 250)
    }

    return payload
  }

  function normalizePdfInput(pdfValue) {
    const raw = String(pdfValue || '').trim()
    if (!raw) {
      throw createApiError(400, 'pdf is required')
    }

    if (/^https?:\/\//i.test(raw)) {
      return raw
    }

    const dataUrlMatch = raw.match(/^data:application\/pdf;base64,(.+)$/i)
    const normalized = (dataUrlMatch ? dataUrlMatch[1] : raw).replace(/\s+/g, '')
    if (!/^[A-Za-z0-9+/=]+$/.test(normalized)) {
      throw createApiError(400, 'pdf must be a public URL or base64 encoded PDF')
    }

    return normalized
  }

  function normalizeSignzyPageValue(value, fallbackValue) {
    const raw = String(value == null ? fallbackValue : value).trim()
    if (!raw) return fallbackValue

    const upper = raw.toUpperCase()
    if (upper === 'LAST' || upper === 'ALL') {
      return upper
    }

    const parsed = Number.parseInt(raw, 10)
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw createApiError(400, 'pageNo must contain positive page numbers, LAST, or ALL')
    }

    return parsed
  }

  function normalizeSignzySignatures(signaturesInput) {
    const fallbackPage = config.SIGNZY_DOC_SIGNER_PAGE_NO.toUpperCase() === 'LAST'
      ? 'LAST'
      : config.SIGNZY_DOC_SIGNER_PAGE_NO.toUpperCase() === 'ALL'
        ? 'ALL'
        : parseInteger(config.SIGNZY_DOC_SIGNER_PAGE_NO, 1)
    const fallbackPosition = String(config.SIGNZY_DOC_SIGNER_SIGNATURE_POSITION || 'BOTTOMRIGHT').trim().toUpperCase()
    const defaults = [{
      pageNo: [fallbackPage],
      signaturePosition: [fallbackPosition],
      height: config.SIGNZY_DOC_SIGNER_HEIGHT,
      width: config.SIGNZY_DOC_SIGNER_WIDTH,
      ...(fallbackPosition === 'CUSTOMIZE'
        ? {
          xCoordinate: [config.SIGNZY_DOC_SIGNER_X],
          yCoordinate: [config.SIGNZY_DOC_SIGNER_Y]
        }
        : {})
    }]
    const source = Array.isArray(signaturesInput) && signaturesInput.length ? signaturesInput : defaults

    return source.map((item, index) => {
      const pagesSource = Array.isArray(item?.pageNo) && item.pageNo.length ? item.pageNo : defaults[0].pageNo
      const positionSource = Array.isArray(item?.signaturePosition) && item.signaturePosition.length
        ? item.signaturePosition[0]
        : defaults[0].signaturePosition[0]
      const signaturePosition = String(positionSource || '').trim().toUpperCase()
      if (!SIGNZY_SIGNATURE_POSITIONS.has(signaturePosition)) {
        throw createApiError(400, `signatures[${index}].signaturePosition is invalid`)
      }

      const signature = {
        pageNo: pagesSource.map((page) => normalizeSignzyPageValue(page, fallbackPage)),
        signaturePosition: [signaturePosition],
        height: Math.max(1, parseInteger(item?.height, config.SIGNZY_DOC_SIGNER_HEIGHT)),
        width: Math.max(1, parseInteger(item?.width, config.SIGNZY_DOC_SIGNER_WIDTH))
      }

      if (signaturePosition === 'CUSTOMIZE') {
        const xCoordinates = Array.isArray(item?.xCoordinate) && item.xCoordinate.length ? item.xCoordinate : [config.SIGNZY_DOC_SIGNER_X]
        const yCoordinates = Array.isArray(item?.yCoordinate) && item.yCoordinate.length ? item.yCoordinate : [config.SIGNZY_DOC_SIGNER_Y]
        signature.xCoordinate = xCoordinates.map((value) => parseInteger(value, config.SIGNZY_DOC_SIGNER_X))
        signature.yCoordinate = yCoordinates.map((value) => parseInteger(value, config.SIGNZY_DOC_SIGNER_Y))
      }

      return signature
    })
  }

  function buildGenericSignzyDocSignerPayload(input = {}) {
    const signatureOptions = String(input.signatureOptions || config.SIGNZY_DOC_SIGNER_SIGNATURE_OPTION || 'docSignerClass3').trim()
    const logoUrl = String(input.logoUrl || config.SIGNZY_DOC_SIGNER_LOGO_URL || '').trim()
    const fileTtl = String(input.fileTtl || config.SIGNZY_DOC_SIGNER_FILE_TTL || '2 days').trim()
    const pdf = normalizePdfInput(input.pdf)

    if (!logoUrl) {
      throw createApiError(400, 'logoUrl is required')
    }

    const payload = {
      pdf,
      signatureOptions,
      signatures: normalizeSignzySignatures(input.signatures),
      logoUrl,
      fileTtl
    }

    if (signatureOptions === 'docSignerClass3') {
      payload.reason = String(input.reason || config.SIGNZY_DOC_SIGNER_REASON || 'Loan Agreement').trim().slice(0, 250)
      payload.location = String(input.location || config.SIGNZY_DOC_SIGNER_LOCATION || 'Delhi').trim().slice(0, 250)
    }

    return payload
  }

  function buildAadhaarEsignUrlPayload(input = {}) {
    const merchantId = String(input.merchantId || config.SIGNZY_ONBOARDING_MERCHANT_ID || '').trim()
    const inputFile = String(input.inputFile || '').trim()
    const redirectUrl = String(input.redirectUrl || '').trim()
    const eventCallbackUrl = String(input.eventCallbackUrl || '').trim()
    const signatureType = String(input.signatureType || 'aadhaaresign').trim() || 'aadhaaresign'
    const redirectTime = Number.isFinite(Number(input.redirectTime))
      ? Math.max(0, Number(input.redirectTime))
      : 30
    const eventCallbackHeaders = input.eventCallbackHeaders && typeof input.eventCallbackHeaders === 'object'
      ? input.eventCallbackHeaders
      : {}

    if (!merchantId) {
      throw createApiError(400, 'merchantId is required')
    }
    if (!inputFile) {
      throw createApiError(400, 'inputFile is required')
    }
    if (!redirectUrl) {
      throw createApiError(400, 'redirectUrl is required')
    }

    return {
      merchantid: merchantId,
      inputdata: {
        service: 'esign',
        type: '',
        task: 'createesignurl',
        data: {
          inputfile: inputFile,
          signaturetype: signatureType,
          redirecturl: redirectUrl,
          redirecttime: redirectTime,
          eventcallbackurl: eventCallbackUrl || undefined,
          eventcallbackheaders: Object.keys(eventCallbackHeaders).length ? eventCallbackHeaders : undefined
        }
      }
    }
  }

  function buildAadhaarEsignDataPayload(input = {}) {
    const merchantId = String(input.merchantId || config.SIGNZY_ONBOARDING_MERCHANT_ID || '').trim()
    const requestId = String(input.requestId || '').trim()
    if (!merchantId) {
      throw createApiError(400, 'merchantId is required')
    }

    return {
      merchantid: merchantId,
      inputdata: {
        service: 'esign',
        type: '',
        task: 'getesigndata',
        data: requestId ? { requestid: requestId, requestId } : {}
      }
    }
  }

  async function callSignzyJsonApi(url, payload, authToken = config.SIGNZY_DOC_SIGNER_AUTH_TOKEN) {
    const token = String(authToken || '').trim()
    if (!token) {
      throw createApiError(500, 'SIGNZY auth token is not configured')
    }

    const serializedPayload = JSON.stringify(payload)
    const response = await sendHttpRequest(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: token,
        'Content-Length': Buffer.byteLength(serializedPayload)
      }
    }, serializedPayload)

    let parsed = {}
    try {
      parsed = response.body ? JSON.parse(response.body) : {}
    } catch (_error) {
      parsed = {}
    }

    if (response.statusCode < 200 || response.statusCode >= 300) {
      const message = parsed.message || parsed.error || `Signzy API failed (HTTP ${response.statusCode})`
      const statusCode = [400, 401, 409].includes(response.statusCode) ? response.statusCode : 502
      throw createApiError(statusCode, message, {
        upstreamStatus: response.statusCode,
        upstreamResponse: parsed
      })
    }

    return parsed
  }

  async function createSignzyDocSignCertificate(input = {}) {
    const signatureOptions = String(input.signatureOptions || config.SIGNZY_DOC_SIGNER_SIGNATURE_OPTION || 'docSignerClass3').trim()
    const signerName = String(input.signerName || '').trim()
    const signerDesignation = String(input.signerDesignation || '').trim()
    const certificateType = String(input.certificateType || 'ORG').trim().toUpperCase()
    const reason = String(input.reason || config.SIGNZY_DOC_SIGNER_REASON || 'Loan Agreement Signing').trim()
    const location = String(input.location || config.SIGNZY_DOC_SIGNER_LOCATION || 'Delhi').trim()

    if (!signerName) {
      throw createApiError(400, 'signerName is required')
    }
    if (!signerDesignation) {
      throw createApiError(400, 'signerDesignation is required')
    }

    const parsed = await callSignzyJsonApi(
      config.SIGNZY_UPLOAD_DOC_SIGN_CONFIG_URL,
      { signatureOptions, signerName, signerDesignation, certificateType, reason, location },
      input.authorizationToken || config.SIGNZY_DOC_SIGNER_AUTH_TOKEN
    )
    const certificateId = String(parsed.certificateId || '').trim()
    if (!certificateId) {
      throw createApiError(502, 'Signzy response did not include certificateId', parsed)
    }
    return { certificateId, raw: parsed }
  }

  async function resolveSignzyCertificateId(input = {}) {
    const explicitCertificateId = String(input.certificateId || '').trim()
    if (explicitCertificateId) return explicitCertificateId

    const signerName = String(input.signerName || input.certificateConfig?.signerName || config.SIGNZY_DOC_SIGNER_SIGNER_NAME || '').trim()
    const signerDesignation = String(input.signerDesignation || input.certificateConfig?.signerDesignation || config.SIGNZY_DOC_SIGNER_SIGNER_DESIGNATION || '').trim()
    const certificateType = String(input.certificateType || input.certificateConfig?.certificateType || config.SIGNZY_DOC_SIGNER_CERTIFICATE_TYPE || 'ORG').trim().toUpperCase()
    const signatureOptions = String(input.signatureOptions || input.certificateConfig?.signatureOptions || config.SIGNZY_DOC_SIGNER_SIGNATURE_OPTION || 'docSignerClass3').trim()
    const reason = String(input.certificateReason || input.certificateConfig?.reason || input.reason || config.SIGNZY_DOC_SIGNER_REASON || 'Loan Agreement Signing').trim()
    const location = String(input.certificateLocation || input.certificateConfig?.location || input.location || config.SIGNZY_DOC_SIGNER_LOCATION || 'Delhi').trim()

    if (!signerName || !signerDesignation) {
      throw createApiError(400, 'certificateId is required unless signerName and signerDesignation are provided')
    }

    const result = await createSignzyDocSignCertificate({
      signatureOptions,
      signerName,
      signerDesignation,
      certificateType,
      reason,
      location,
      authorizationToken: input.authorizationToken
    })
    return result.certificateId
  }

  async function signPdfViaSignzy(input = {}) {
    const payload = buildGenericSignzyDocSignerPayload(input)
    payload.certificateId = await resolveSignzyCertificateId(input)
    const parsed = await callSignzyJsonApi(config.SIGNZY_DOC_SIGNER_URL, payload, input.authorizationToken || config.SIGNZY_DOC_SIGNER_AUTH_TOKEN)
    const signedPdfUrl = String(parsed.signedPdf || '').trim()
    if (!signedPdfUrl) {
      throw createApiError(502, 'Signzy response did not include signedPdf', parsed)
    }
    return {
      signedPdf: signedPdfUrl,
      certificateId: payload.certificateId,
      signatureOptions: parsed.signatureOptions || payload.signatureOptions,
      pdf: parsed.pdf || payload.pdf,
      raw: parsed
    }
  }

  async function createAadhaarEsignUrlViaSignzy(input = {}) {
    const executeUrl = String(input.executeUrl || config.SIGNZY_ONBOARDINGS_EXECUTE_URL || '').trim()
    if (!executeUrl) {
      throw createApiError(500, 'SIGNZY onboarding execute URL is not configured')
    }

    const payload = buildAadhaarEsignUrlPayload(input)
    const parsed = await callSignzyJsonApi(
      executeUrl,
      payload,
      input.authorizationToken || config.SIGNZY_ONBOARDING_AUTH_TOKEN || config.SIGNZY_DIGILOCKER_AUTH_TOKEN
    )

    const result = parsed?.result || parsed?.object?.result || parsed?.data?.result || parsed?.data || parsed || {}
    const signingUrl = String(result.url || result.esignUrl || result.esign_url || '').trim()
    if (!signingUrl) {
      throw createApiError(502, 'Signzy response did not include an Aadhaar eSign URL', parsed)
    }

    return {
      requestId: String(result.id || parsed.id || result.requestid || parsed.requestid || '').trim() || null,
      signingUrl,
      raw: parsed
    }
  }

  async function fetchAadhaarEsignDataViaSignzy(input = {}) {
    const executeUrl = String(input.executeUrl || config.SIGNZY_ONBOARDINGS_EXECUTE_URL || '').trim()
    if (!executeUrl) {
      throw createApiError(500, 'SIGNZY onboarding execute URL is not configured')
    }

    const payload = buildAadhaarEsignDataPayload(input)
    const parsed = await callSignzyJsonApi(
      executeUrl,
      payload,
      input.authorizationToken || config.SIGNZY_ONBOARDING_AUTH_TOKEN || config.SIGNZY_DIGILOCKER_AUTH_TOKEN
    )

    const result = parsed?.result || parsed?.object?.result || parsed?.data?.result || parsed?.data || parsed || {}
    const signedPdfUrl = String(result.esignedfile || result.signedPdf || result.signed_pdf || '').trim()

    return {
      signedPdfUrl: signedPdfUrl || null,
      requestId: String(result.id || parsed.id || result.requestid || parsed.requestid || '').trim() || null,
      raw: parsed
    }
  }

  async function signSanctionLetterPdfViaSignzy(pdfPath, context = {}) {
    if (!isSignzyDocSignerEnabled()) {
      return null
    }

    const pdfBuffer = await fs.promises.readFile(pdfPath)
    const payload = buildSignzyDocSignerPayload(pdfBuffer.toString('base64'), context)
    const certificateContext = {
      signatureOptions: payload.signatureOptions,
      signerName: config.SIGNZY_DOC_SIGNER_SIGNER_NAME,
      signerDesignation: config.SIGNZY_DOC_SIGNER_SIGNER_DESIGNATION,
      certificateType: config.SIGNZY_DOC_SIGNER_CERTIFICATE_TYPE,
      reason: payload.reason,
      location: payload.location
    }
    payload.certificateId = await resolveSignzyCertificateId(certificateContext)

    try {
      const parsed = await callSignzyJsonApi(config.SIGNZY_DOC_SIGNER_URL, payload, config.SIGNZY_DOC_SIGNER_AUTH_TOKEN)
      const signedPdfUrl = String(parsed.signedPdf || '').trim()

      await insertEsignLog(null, {
        endpoint: '/api/esign',
        flowType: 'SANCTION_EMAIL',
        loanId: context.loanId || null,
        userId: context.userId || null,
        mobileNumber: context.customerMobile || null,
        email: context.customerEmail || null,
        customerName: context.customerName || null,
        signerName: certificateContext.signerName,
        signerDesignation: certificateContext.signerDesignation,
        certificateId: payload.certificateId || null,
        providerReferenceId: String(parsed.signzyReferenceId || parsed.referenceId || '').trim() || null,
        requestPayload: payload,
        responsePayload: parsed,
        status: signedPdfUrl ? 'SUCCESS' : 'FAILED',
        reason: signedPdfUrl ? 'Signed PDF generated for sanction email' : 'Signzy response did not include signedPdf'
      })

      console.log('[SANCTION_EMAIL] Signzy Doc Signer success', {
        loanId: context.loanId || null,
        email: context.customerEmail || null
      })

      return {
        signedPdfUrl,
        provider: 'signzy'
      }
    } catch (error) {
      await insertEsignLog(null, {
        endpoint: '/api/esign',
        flowType: 'SANCTION_EMAIL',
        loanId: context.loanId || null,
        userId: context.userId || null,
        mobileNumber: context.customerMobile || null,
        email: context.customerEmail || null,
        customerName: context.customerName || null,
        signerName: certificateContext.signerName,
        signerDesignation: certificateContext.signerDesignation,
        certificateId: payload.certificateId || null,
        requestPayload: payload,
        responsePayload: {
          message: error.message,
          details: error.details || null
        },
        status: 'FAILED',
        reason: error.message
      })
      throw error
    }
  }

  return {
    createApiError,
    isSignzyDocSignerEnabled,
    createSignzyDocSignCertificate,
    signPdfViaSignzy,
    createAadhaarEsignUrlViaSignzy,
    fetchAadhaarEsignDataViaSignzy,
    signSanctionLetterPdfViaSignzy,
    insertEsignLog
  }
}

module.exports = {
  createEsignService
}

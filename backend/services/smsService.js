/**
 * SMS helper service.
 *
 * Purpose:
 * - centralize SMS provider config, payload building, and delivery helpers
 * - keep OTP event logging consistent across auth, admin, and Digilocker flows
 * - remove transport-specific SMS code from `server.js`
 *
 * Design notes:
 * - low-level HTTP and process helpers are injected from the caller
 * - environment-driven provider config remains unchanged
 * - masking functions are injected so logs stay privacy-safe
 */

function createSmsService({
  env = process.env,
  sendHttpRequest,
  execFile,
  maskMobile = (value) => String(value || ''),
  maskEmail = (value) => String(value || '')
} = {}) {
  const SMS_TIMEOUT_MS = Number(env.SMS_TIMEOUT_MS || 25000)
  const SMS_TEMPLATE_ID_SIGNUP = String(env.SMS_TEMPLATE_ID_SIGNUP || '').trim()
  const SMS_TEMPLATE_ID_LOGIN = String(env.SMS_TEMPLATE_ID_LOGIN || '').trim()

  function sendSmsRequest(url) {
    return sendHttpRequest(url, { method: 'GET' })
  }

  function sendSmsViaCurl(url, method = 'GET', formBody = '') {
    const curlArgs = [
      '-sS',
      '--retry', '2',
      '--retry-delay', '1',
      '--retry-all-errors',
      '--connect-timeout', '8',
      '--max-time', String(Math.ceil(SMS_TIMEOUT_MS / 1000))
    ]

    if (String(method).toUpperCase() === 'POST') {
      curlArgs.push('-X', 'POST', '-H', 'Content-Type: application/x-www-form-urlencoded')
      if (formBody) curlArgs.push('--data', formBody)
    }
    curlArgs.push(url)

    return new Promise((resolve, reject) => {
      execFile('curl', curlArgs, (error, stdout, stderr) => {
        if (error) {
          return reject(new Error(stderr || error.message || 'curl SMS request failed'))
        }

        resolve({
          statusCode: 200,
          body: stdout || ''
        })
      })
    })
  }

  function buildSmsProviderConfig() {
    const method = String(env.SMS_PROVIDER_METHOD || 'POST').trim().toUpperCase()
    const apiUrl = String(env.SMS_PROVIDER_URL || '').trim()
    const apiId = String(env.SMS_API_ID || '').trim()
    const apiPassword = String(env.SMS_API_PASSWORD || '').trim()
    const smsType = String(env.SMS_TYPE || 'Transactional').trim()
    const smsEncoding = String(env.SMS_ENCODING || 'text').trim()
    const sender = String(env.SMS_SENDER || env.SMS_SENDER_ID || '').trim()
    const templateId = String(env.SMS_TEMPLATE_ID || '').trim()
    const countryCode = String(env.SMS_COUNTRY_CODE || '91').trim()
    const contentType = String(env.SMS_PROVIDER_CONTENT_TYPE || 'application/json').trim()

    return {
      method,
      apiUrl,
      apiId,
      apiPassword,
      smsType,
      smsEncoding,
      sender,
      templateId,
      countryCode,
      contentType,
      isConfigured: Boolean(apiUrl && apiId && apiPassword && sender)
    }
  }

  function buildSmsPayload(providerConfig, mobile, message) {
    const normalizedMobile = String(mobile || '').trim()
    const number = normalizedMobile.startsWith(providerConfig.countryCode)
      ? normalizedMobile
      : `${providerConfig.countryCode}${normalizedMobile}`

    const payload = {
      api_id: providerConfig.apiId,
      api_password: providerConfig.apiPassword,
      sms_type: providerConfig.smsType,
      sms_encoding: providerConfig.smsEncoding,
      sender: providerConfig.sender,
      number,
      message
    }

    if (providerConfig.templateId) {
      payload.template_id = providerConfig.templateId
    }

    return payload
  }

  function getOtpSmsConfig(purpose, otp) {
    const normalizedPurpose = String(purpose || 'login').trim().toLowerCase()

    if (normalizedPurpose === 'signup') {
      return {
        templateId: SMS_TEMPLATE_ID_SIGNUP,
        message: `Dear customer your otp for signup to Finncube is ${otp}`
      }
    }

    return {
      templateId: SMS_TEMPLATE_ID_LOGIN,
      message: `Dear customer your otp for login to Finncube kiosk is ${otp}`
    }
  }

  function toFormUrlEncoded(payload) {
    return new URLSearchParams(payload).toString()
  }

  function isTimeoutError(error) {
    const code = String(error?.code || '').trim().toUpperCase()
    const message = String(error?.message || '').toLowerCase()
    return code === 'ETIMEDOUT'
      || code === 'ESOCKETTIMEDOUT'
      || message.includes('timed out')
      || message.includes('timeout')
  }

  function isSmsSuccess(response = {}) {
    if (!response || response.statusCode < 200 || response.statusCode >= 300) {
      return false
    }

    const body = String(response.body || '').toLowerCase()
    if (!body) return true

    const failureMarkers = ['error', 'failed', 'invalid', 'unauthorized']
    return !failureMarkers.some((marker) => body.includes(marker))
  }

  async function dispatchSms(providerConfig, mobile, message, templateIdOverride = '') {
    if (!providerConfig.isConfigured) {
      throw new Error('SMS provider is not fully configured')
    }

    const payload = buildSmsPayload(providerConfig, mobile, message)
    if (templateIdOverride) {
      payload.template_id = templateIdOverride
    }

    const fallbackUrl = providerConfig.method === 'GET'
      ? `${providerConfig.apiUrl}?${toFormUrlEncoded(payload)}`
      : providerConfig.apiUrl

    if (providerConfig.method === 'GET') {
      const url = fallbackUrl
      try {
        return await sendSmsRequest(url)
      } catch (error) {
        if (!isTimeoutError(error)) throw error
        return sendSmsViaCurl(url, 'GET')
      }
    }

    const requestBody = providerConfig.contentType === 'application/json'
      ? JSON.stringify(payload)
      : toFormUrlEncoded(payload)

    try {
      return await sendHttpRequest(providerConfig.apiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': providerConfig.contentType,
          'Content-Length': Buffer.byteLength(requestBody)
        }
      }, requestBody)
    } catch (error) {
      if (!isTimeoutError(error)) throw error
      return sendSmsViaCurl(providerConfig.apiUrl, 'POST', toFormUrlEncoded(payload))
        .catch((curlError) => {
          const curlMessage = String(curlError?.message || curlError || '').trim()
          throw new Error(curlMessage || error.message || 'SMS provider request timed out')
        })
    }
  }

  function logOtpEvent(channel, event, context = {}) {
    const ip = context.ip || 'unknown'
    const target = channel === 'sms' ? maskMobile(context.mobile) : maskEmail(context.email)
    const purpose = context.purpose ? ` purpose=${context.purpose}` : ''
    const reason = context.reason ? ` reason=${context.reason}` : ''
    console.log(`[OTP] channel=${channel} event=${event} target=${target} ip=${ip}${purpose}${reason}`)
  }

  return {
    sendSmsRequest,
    sendSmsViaCurl,
    buildSmsProviderConfig,
    buildSmsPayload,
    getOtpSmsConfig,
    toFormUrlEncoded,
    isSmsSuccess,
    dispatchSms,
    logOtpEvent
  }
}

module.exports = {
  createSmsService
}

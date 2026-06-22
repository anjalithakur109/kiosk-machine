/**
 * Email delivery service.
 *
 * Purpose:
 * - centralize OTP, sanction-letter, and voucher email delivery
 * - keep HTML/text template generation out of `server.js`
 * - preserve existing SMTP-first and SendClean-fallback behavior
 *
 * Design notes:
 * - transport and file-generation helpers are injected by the caller
 * - env-driven behavior remains unchanged for rollback safety
 */

function createEmailService({
  env = process.env,
  nodemailer,
  path,
  fs,
  crypto,
  sendHttpRequest,
  getConfiguredRateLimitNumber,
  maskEmail,
  EMAIL_REGEX,
  HUBBLE_EMAIL_FROM_NAME,
  createSanctionLetterPdf,
  signSanctionLetterPdfViaSignzy,
  cleanupTemporaryFiles,
  escapeHtml,
  toCurrency,
  uploadDir,
  getConfiguredPublicBaseUrl
} = {}) {
  function convertDataUriImagesToCid(html) {
    const rawHtml = String(html || '')
    if (!rawHtml) return { html: rawHtml, attachments: [] }

    const entries = new Map()
    let match
    let index = 0

    // Handle standard base64 data URIs (PNG, JPEG, GIF, WebP, etc.)
    const base64Regex = /data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)/g
    while ((match = base64Regex.exec(rawHtml)) !== null) {
      const [full, mimeType, base64Data] = match
      if (entries.has(full)) continue
      const ext = String(mimeType.split('/')[1] || 'png').replace(/[^a-zA-Z0-9]/g, '') || 'png'
      entries.set(full, {
        cid: `sanction-inline-${index}`,
        mimeType,
        base64Data,
        filename: `sanction-inline-${index}.${ext}`
      })
      index += 1
    }

    // Handle URL-encoded SVG data URIs (signature_pad outputs this format)
    // e.g. data:image/svg+xml;charset=utf-8,%3Csvg%20xmlns...
    const svgUrlRegex = /data:image\/svg\+xml(?:;[^,]*),([^"'\s<>]+)/g
    while ((match = svgUrlRegex.exec(rawHtml)) !== null) {
      const [full, encodedContent] = match
      if (entries.has(full)) continue
      try {
        const svgXml = decodeURIComponent(encodedContent)
        const base64Data = Buffer.from(svgXml).toString('base64')
        entries.set(full, {
          cid: `sanction-inline-${index}`,
          mimeType: 'image/svg+xml',
          base64Data,
          filename: `sanction-inline-${index}.svg`
        })
        index += 1
      } catch (_e) {
        // Skip malformed SVG URI
      }
    }

    if (!entries.size) return { html: rawHtml, attachments: [] }

    let processedHtml = rawHtml
    const attachments = []
    for (const [full, info] of entries.entries()) {
      processedHtml = processedHtml.split(full).join(`cid:${info.cid}`)
      attachments.push({
        filename: info.filename,
        content: info.base64Data,
        encoding: 'base64',
        cid: info.cid,
        contentType: info.mimeType,
        disposition: 'inline'
      })
    }

    return { html: processedHtml, attachments }
  }

  async function convertDataUriImagesToPublicUrls(html, { loanId = '' } = {}) {
    const rawHtml = String(html || '')
    if (!rawHtml) return rawHtml
    if (!fs || !uploadDir || typeof getConfiguredPublicBaseUrl !== 'function') return rawHtml

    const baseUrl = String(getConfiguredPublicBaseUrl() || '').trim().replace(/\/+$/, '')
    if (!baseUrl) return rawHtml

    const dataUriRegex = /data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)/g
    const entries = new Map()
    let match
    let index = 0
    while ((match = dataUriRegex.exec(rawHtml)) !== null) {
      const [full, mimeType, base64Data] = match
      if (entries.has(full)) continue
      const ext = String(mimeType.split('/')[1] || 'png').replace(/[^a-zA-Z0-9]/g, '') || 'png'
      const hash = crypto?.createHash
        ? crypto.createHash('sha1').update(base64Data).digest('hex').slice(0, 16)
        : `${Date.now()}${index}`
      const safeLoan = String(loanId || 'loan').replace(/[^a-zA-Z0-9_-]/g, '_')
      const relativePath = ['email-inline', safeLoan, `${hash}-${index}.${ext}`].join('/')
      entries.set(full, { base64Data, relativePath })
      index += 1
    }
    if (!entries.size) return rawHtml

    let processedHtml = rawHtml
    for (const [full, info] of entries.entries()) {
      const absolutePath = path.join(uploadDir, ...info.relativePath.split('/'))
      await fs.promises.mkdir(path.dirname(absolutePath), { recursive: true })
      await fs.promises.writeFile(absolutePath, Buffer.from(String(info.base64Data || ''), 'base64'))
      const publicUrl = `${baseUrl}/uploads/${info.relativePath}`
      processedHtml = processedHtml.split(full).join(publicUrl)
    }

    return processedHtml
  }

  async function sendEmailOtp(email, otp) {
    const normalizedEmail = String(email || '').trim().toLowerCase()
    const otpExpiryMinutes = getConfiguredRateLimitNumber('otpExpiryMinutes')
    if (!EMAIL_REGEX.test(normalizedEmail)) {
      throw new Error('Invalid email address')
    }

    const apiUrl = String(env.SENDCLEAN_API_URL || '').trim()
    const ownerId = String(env.SENDCLEAN_OWNER_ID || '').trim()
    const token = String(env.SENDCLEAN_TOKEN || '').trim()
    const smtpUserName = String(env.SENDCLEAN_SMTP_USER_NAME || env.SMTP_USER || '').trim()
    const fromEmail = String(env.SENDCLEAN_FROM_EMAIL || env.SMTP_FROM || '').trim()
    const fromName = String(env.SENDCLEAN_FROM_NAME || 'Finncube').trim()
    const subject = 'Your Finncube verification code'
    const text = [
      'Your Finncube verification code is below.',
      '',
      `Code: ${otp}`,
      `Valid for ${otpExpiryMinutes} minute${otpExpiryMinutes === 1 ? '' : 's'}.`,
      '',
      'If you did not request this code, you can ignore this email.',
      '',
      'Finncube'
    ].join('\n')
    const html = `
        <div style="margin:0;padding:0;background:#f8fafc;">
            <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background:#f8fafc;padding:24px 0;">
                <tr>
                    <td align="center">
                        <table role="presentation" cellpadding="0" cellspacing="0" width="560" style="max-width:560px;width:100%;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;padding:28px;font-family:Arial,sans-serif;color:#0f172a;">
                            <tr>
                                <td align="left" style="padding-bottom:16px;font-size:18px;line-height:1.4;font-weight:700;color:#0f172a;">
                                    Finncube
                                </td>
                            </tr>
                            <tr>
                                <td align="left" style="padding:0 0 8px;">
                                    <p style="margin:0;font-size:20px;line-height:1.4;font-weight:700;color:#1e293b;">Your verification code</p>
                                </td>
                            </tr>
                            <tr>
                                <td align="left" style="padding:6px 0 18px;">
                                    <div style="display:inline-block;padding:12px 18px;border-radius:10px;background:#fff7ed;border:1px solid #fdba74;font-size:30px;line-height:1;font-weight:800;letter-spacing:4px;color:#9a3412;">
                                        ${otp}
                                    </div>
                                </td>
                            </tr>
                            <tr>
                                <td align="left" style="padding-top:0;">
                                    <p style="margin:0 0 12px;font-size:14px;line-height:1.6;color:#475569;">Use this code to continue your verification. It is valid for ${otpExpiryMinutes} minute${otpExpiryMinutes === 1 ? '' : 's'}.</p>
                                    <p style="margin:0 0 12px;font-size:14px;line-height:1.6;color:#475569;">If you did not request this code, you can safely ignore this email.</p>
                                    <p style="margin:0;font-size:14px;line-height:1.6;color:#334155;">Finncube</p>
                                </td>
                            </tr>
                        </table>
                    </td>
                </tr>
            </table>
        </div>
    `

    if (!apiUrl || !ownerId || !token || !smtpUserName || !fromEmail) {
      throw new Error('Email delivery is configured as SMTP preferred, SendClean API fallback. Missing SendClean fallback settings: SENDCLEAN_API_URL, SENDCLEAN_OWNER_ID, SENDCLEAN_TOKEN, SENDCLEAN_SMTP_USER_NAME, SENDCLEAN_FROM_EMAIL.')
    }

    const localName = normalizedEmail.split('@')[0] || 'Client'
    const payload = {
      message: {
        to: [{ email: normalizedEmail, name: localName, type: 'to' }],
        html,
        text,
        subject,
        from_email: fromEmail,
        from_name: fromName,
        headers: {
          'X-STes-Autotext': 'no',
          'Auto-Submitted': 'auto-generated',
          'X-Auto-Response-Suppress': 'All'
        }
      },
      owner_id: ownerId,
      token,
      smtp_user_name: smtpUserName
    }

    console.log(`[OTP] channel=email event=template template=html_v2 to=${maskEmail(normalizedEmail)}`)

    const serializedPayload = JSON.stringify(payload)
    const response = await sendHttpRequest(apiUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(serializedPayload)
      }
    }, serializedPayload)

    let parsed = {}
    try {
      parsed = response.body ? JSON.parse(response.body) : {}
    } catch (_e) {
      parsed = {}
    }

    const statusText = String(parsed.status || '').toLowerCase()
    if (response.statusCode < 200 || response.statusCode >= 300 || !['queued', 'success'].includes(statusText)) {
      throw new Error(parsed.message || `SendClean API failed (HTTP ${response.statusCode})`)
    }
  }

  async function sendSanctionEmail(email, loanId, letterContent) {
    const normalizedEmail = String(email || '').trim().toLowerCase()
    if (!EMAIL_REGEX.test(normalizedEmail)) {
      throw new Error(`Invalid sanction email address for loan ${loanId}`)
    }

    const apiUrl = String(env.SENDCLEAN_API_URL || '').trim()
    const ownerId = String(env.SENDCLEAN_OWNER_ID || '').trim()
    const token = String(env.SENDCLEAN_TOKEN || '').trim()
    const smtpHost = String(env.SMTP_HOST || '').trim()
    const smtpPort = Number(env.SMTP_PORT || 587)
    const smtpPass = String(env.SMTP_PASS || '').trim()
    const smtpUserName = String(env.SENDCLEAN_SMTP_USER_NAME || env.SMTP_USER || '').trim()
    const fromEmail = String(env.SENDCLEAN_FROM_EMAIL || env.SMTP_FROM || '').trim()
    const fromName = String(env.SENDCLEAN_FROM_NAME || 'Finncube').trim()
    const html = String(letterContent?.emailHtml || letterContent?.html || '').trim()
    const text = String(letterContent?.text || `Your Finncube loan sanction letter. Loan ID: ${loanId}`).trim()

    const localName = normalizedEmail.split('@')[0] || 'Client'
    let generatedPdf = null
    let signedPdf = null

    try {
      generatedPdf = await createSanctionLetterPdf({
        ...letterContent,
        email: normalizedEmail
      }, loanId, html)
    } catch (error) {
      console.error('PDF generation failed for sanction letter:', error.message)
    }

    let pdfBuffer = null
    if (generatedPdf?.pdfPath) {
      try {
        signedPdf = await signSanctionLetterPdfViaSignzy(generatedPdf.pdfPath, {
          loanId,
          customerName: letterContent?.customerName,
          customerEmail: normalizedEmail
        })
      } catch (error) {
        console.error('[SANCTION_EMAIL] Signzy Doc Signer failed, continuing with unsigned PDF:', error.message)
      }
      try {
        pdfBuffer = await fs.promises.readFile(generatedPdf.pdfPath)
      } catch (_e) {}
    }

    const signedPdfUrl = String(signedPdf?.signedPdfUrl || '').trim()
    const pdfNote = pdfBuffer
      ? `<p style="margin-top:14px;font-size:13px;color:#334155;"><strong>Note:</strong> Your sanction letter (with borrower and signatory signatures) is attached as a PDF to this email.</p>`
      : signedPdfUrl
        ? `<p style="margin-top:14px;font-size:13px;color:#334155;">Signed sanction letter: <a href="${signedPdfUrl}">${signedPdfUrl}</a></p>`
        : ''
    const htmlWithSignedLink = `${html}${pdfNote}`
    const textWithSignedLink = signedPdfUrl
      ? `${text}\n\nSigned sanction letter: ${signedPdfUrl}`
      : text

    const buildSendCleanSafeHtml = (rawHtml) => {
      const source = String(rawHtml || '').trim()
      if (!source) return source
      return source
    }

    const sendViaSendClean = async () => {
      if (!apiUrl || !ownerId || !token || !smtpUserName || !fromEmail) {
        throw new Error('Email delivery is configured as SMTP preferred, SendClean API fallback. SendClean fallback credentials are not configured.')
      }

      // Bypass convertDataUriImagesToPublicUrls which converts data: URIs to URLs pointing to PUBLIC_BASE_URL.
      // This causes 404s when testing locally (PUBLIC_BASE_URL is prod but images are saved locally).
      // Instead, we let convertDataUriImagesToCid handle them as inline attachments.
      const sendcleanHtml = buildSendCleanSafeHtml(htmlWithSignedLink)
      const sendcleanReady = convertDataUriImagesToCid(sendcleanHtml)
      const payload = {
        message: {
          to: [{ email: normalizedEmail, name: localName, type: 'to' }],
          html: sendcleanReady.html,
          text: textWithSignedLink,
          subject: `Loan Sanction Letter - ${loanId}`,
          from_email: fromEmail,
          from_name: fromName,
          headers: {
            'X-STes-Autotext': 'no'
          }
        },
        owner_id: ownerId,
        token,
        smtp_user_name: smtpUserName
      }

      if (sendcleanReady.attachments.length > 0) {
        payload.message.images = sendcleanReady.attachments.map((item) => ({
          type: item.contentType,
          name: item.cid,
          content: item.content,
        }))
      }
      if (pdfBuffer) {
        payload.message.attachments = [{
          type: 'application/pdf',
          name: `Sanction-Letter-${String(loanId || 'loan').replace(/[^a-zA-Z0-9_-]/g, '_')}.pdf`,
          content: pdfBuffer.toString('base64')
        }]
      }

      const serializedPayload = JSON.stringify(payload)
      const response = await sendHttpRequest(apiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(serializedPayload)
        }
      }, serializedPayload)

      let parsed = {}
      try {
        parsed = response.body ? JSON.parse(response.body) : {}
      } catch (_e) {
        parsed = {}
      }

      const statusText = String(parsed.status || '').toLowerCase()
      if (response.statusCode < 200 || response.statusCode >= 300 || !['queued', 'success'].includes(statusText)) {
        throw new Error(parsed.message || `SendClean API failed (HTTP ${response.statusCode})`)
      }
      console.log('[SANCTION_EMAIL] Sent via SendClean with inline images', {
        loanId,
        email: normalizedEmail,
        inlineImages: sendcleanReady.attachments.length
      })
    }
    try {
      if (smtpHost && smtpPort && smtpUserName && smtpPass && fromEmail) {
        try {
          const transport = nodemailer.createTransport({
            host: smtpHost,
            port: smtpPort,
            secure: smtpPort === 465,
            auth: {
              user: smtpUserName,
              pass: smtpPass
            }
          })
          const smtpReady = convertDataUriImagesToCid(htmlWithSignedLink)
          const pdfAttachment = pdfBuffer ? [{
            filename: `Sanction-Letter-${String(loanId || 'loan').replace(/[^a-zA-Z0-9_-]/g, '_')}.pdf`,
            content: pdfBuffer,
            contentType: 'application/pdf'
          }] : []

          await transport.sendMail({
            from: `"${fromName}" <${fromEmail}>`,
            to: normalizedEmail,
            subject: `Loan Sanction Letter - ${loanId}`,
            text: textWithSignedLink,
            html: smtpReady.html,
            attachments: [...smtpReady.attachments, ...pdfAttachment]
          })
          console.log('[SANCTION_EMAIL] Sent via SMTP', {
            loanId,
            email: normalizedEmail,
            inlineImages: smtpReady.attachments.length,
            pdfAttached: Boolean(pdfBuffer)
          })
          return
        } catch (smtpError) {
          console.error('[SANCTION_EMAIL] SMTP failed, trying SendClean fallback:', smtpError.message)
        }
      }

      await sendViaSendClean()
      console.log('[SANCTION_EMAIL] Sent via SendClean API fallback', {
        loanId,
        email: normalizedEmail
      })
      return
    } finally {
      await cleanupTemporaryFiles([generatedPdf?.tempDir])
    }
  }

  function buildVoucherEmailHtml({ customerName, loanId, orderId, vouchers = [], brandTitle, amount, requestId }) {
    const safeCustomerName = escapeHtml(customerName || 'Customer')
    const safeLoanId = escapeHtml(loanId || '--')
    const safeOrderId = escapeHtml(orderId || '--')
    const safeBrandTitle = escapeHtml(brandTitle || 'Gift Voucher')
    const safeRequestId = escapeHtml(requestId || '--')
    const totalAmount = toCurrency(amount || vouchers.reduce((sum, voucher) => sum + Number(voucher?.amount || 0), 0))
    const vouchersHtml = vouchers.map((voucher, index) => `
        <tr>
            <td style="padding:10px;border:1px solid #e2e8f0;">${index + 1}</td>
            <td style="padding:10px;border:1px solid #e2e8f0;">${escapeHtml(voucher.cardType || '--')}</td>
            <td style="padding:10px;border:1px solid #e2e8f0;">${escapeHtml(voucher.cardNumber || '--')}</td>
            <td style="padding:10px;border:1px solid #e2e8f0;">${escapeHtml(voucher.cardPin || '--')}</td>
            <td style="padding:10px;border:1px solid #e2e8f0;">${escapeHtml(voucher.validTill || '--')}</td>
            <td style="padding:10px;border:1px solid #e2e8f0;text-align:right;">${toCurrency(voucher.amount || 0)}</td>
        </tr>
    `).join('')

    return `
        <div style="margin:0;padding:24px;background:#f8fafc;font-family:Arial,sans-serif;color:#0f172a;">
            <div style="max-width:760px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:18px;overflow:hidden;">
                <div style="padding:24px 28px;background:linear-gradient(135deg,#0f766e,#0f172a);color:#ffffff;">
                    <div style="font-size:12px;letter-spacing:1.6px;text-transform:uppercase;opacity:.8;">Voucher Delivery</div>
                    <h2 style="margin:10px 0 6px;font-size:26px;line-height:1.2;">Your ${safeBrandTitle} voucher is ready</h2>
                    <p style="margin:0;font-size:14px;line-height:1.6;opacity:.92;">Loan ID ${safeLoanId} | Order ID ${safeOrderId}</p>
                </div>
                <div style="padding:28px;">
                    <p style="margin:0 0 16px;font-size:15px;line-height:1.7;">Hi ${safeCustomerName},</p>
                    <p style="margin:0 0 18px;font-size:15px;line-height:1.7;">Your loan-linked voucher order has been completed successfully. Please find the voucher details below and keep them secure.</p>
                    <div style="margin:0 0 18px;padding:16px;border-radius:14px;background:#f8fafc;border:1px solid #e2e8f0;">
                        <div style="font-size:13px;color:#475569;">Brand</div>
                        <div style="font-size:18px;font-weight:700;margin:4px 0 10px;">${safeBrandTitle}</div>
                        <div style="font-size:13px;color:#475569;">Total Voucher Value</div>
                        <div style="font-size:22px;font-weight:700;color:#0f766e;margin-top:4px;">${totalAmount}</div>
                    </div>
                    <table style="width:100%;border-collapse:collapse;font-size:14px;">
                        <thead>
                            <tr style="background:#f8fafc;">
                                <th style="padding:10px;border:1px solid #e2e8f0;text-align:left;">#</th>
                                <th style="padding:10px;border:1px solid #e2e8f0;text-align:left;">Type</th>
                                <th style="padding:10px;border:1px solid #e2e8f0;text-align:left;">Card Number</th>
                                <th style="padding:10px;border:1px solid #e2e8f0;text-align:left;">PIN</th>
                                <th style="padding:10px;border:1px solid #e2e8f0;text-align:left;">Valid Till</th>
                                <th style="padding:10px;border:1px solid #e2e8f0;text-align:right;">Amount</th>
                            </tr>
                        </thead>
                        <tbody>${vouchersHtml}</tbody>
                    </table>
                    <p style="margin:18px 0 0;font-size:12px;line-height:1.6;color:#64748b;">Tracking Request ID: ${safeRequestId}</p>
                </div>
            </div>
        </div>
    `
  }

  function buildVoucherEmailText({ customerName, loanId, orderId, vouchers = [], brandTitle, amount, requestId }) {
    const lines = [
      `Hi ${customerName || 'Customer'},`,
      '',
      `Your ${brandTitle || 'gift voucher'} order has been completed successfully.`,
      `Loan ID: ${loanId || '--'}`,
      `Order ID: ${orderId || '--'}`,
      `Total Voucher Value: ${toCurrency(amount || vouchers.reduce((sum, voucher) => sum + Number(voucher?.amount || 0), 0))}`,
      '',
      'Voucher details:'
    ]

    vouchers.forEach((voucher, index) => {
      lines.push(
        `${index + 1}. Amount: ${toCurrency(voucher.amount || 0)}, Card Number: ${voucher.cardNumber || '--'}, PIN: ${voucher.cardPin || '--'}, Valid Till: ${voucher.validTill || '--'}`
      )
    })

    lines.push('', `Tracking Request ID: ${requestId || '--'}`)
    return lines.join('\n')
  }

  async function sendVoucherEmail({ email, customerName, loanId, orderId, vouchers = [], brandTitle, amount, requestId }) {
    const normalizedEmail = String(email || '').trim().toLowerCase()
    if (!EMAIL_REGEX.test(normalizedEmail)) {
      throw new Error(`Invalid voucher email address for loan ${loanId}`)
    }

    const smtpHost = String(env.SMTP_HOST || '').trim()
    const smtpPort = Number(env.SMTP_PORT || 587)
    const smtpPass = String(env.SMTP_PASS || '').trim()
    const smtpUserName = String(env.SENDCLEAN_SMTP_USER_NAME || env.SMTP_USER || '').trim()
    const fromEmail = String(env.SENDCLEAN_FROM_EMAIL || env.SMTP_FROM || '').trim()
    const fromName = HUBBLE_EMAIL_FROM_NAME

    if (!smtpHost || !smtpPort || !smtpUserName || !smtpPass || !fromEmail) {
      throw new Error('SMTP is not configured for voucher delivery')
    }

    const subject = `${brandTitle || 'Gift Voucher'} details for loan ${loanId}`
    const html = buildVoucherEmailHtml({ customerName, loanId, orderId, vouchers, brandTitle, amount, requestId })
    const text = buildVoucherEmailText({ customerName, loanId, orderId, vouchers, brandTitle, amount, requestId })
    const transport = nodemailer.createTransport({
      host: smtpHost,
      port: smtpPort,
      secure: smtpPort === 465,
      auth: {
        user: smtpUserName,
        pass: smtpPass
      }
    })

    await transport.sendMail({
      from: `"${fromName}" <${fromEmail}>`,
      to: normalizedEmail,
      subject,
      text,
      html
    })
  }

  return {
    sendEmailOtp,
    sendSanctionEmail,
    buildVoucherEmailHtml,
    buildVoucherEmailText,
    sendVoucherEmail
  }
}

module.exports = {
  createEmailService
}

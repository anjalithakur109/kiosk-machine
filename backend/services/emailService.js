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
  sendHttpRequest,
  getConfiguredRateLimitNumber,
  maskEmail,
  EMAIL_REGEX,
  HUBBLE_EMAIL_FROM_NAME,
  createSanctionLetterDocx,
  createSanctionLetterPdf,
  signSanctionLetterPdfViaSignzy,
  cleanupTemporaryFiles,
  escapeHtml,
  toCurrency
} = {}) {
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
    const html = String(letterContent?.html || '').trim()
    const text = String(letterContent?.text || `Your Finncube loan sanction letter. Loan ID: ${loanId}`).trim()

    const localName = normalizedEmail.split('@')[0] || 'Client'
    let generatedPdf = null
    let generatedDocx = null
    let signedPdf = null

    try {
      generatedDocx = await createSanctionLetterDocx(html, loanId)
    } catch (error) {
      console.error('DOCX generation failed for sanction letter:', error.message)
    }

    try {
      generatedPdf = await createSanctionLetterPdf({
        ...letterContent,
        email: normalizedEmail
      }, loanId)
    } catch (error) {
      console.error('PDF generation failed for sanction letter:', error.message)
    }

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
    }

    const signedPdfUrl = String(signedPdf?.signedPdfUrl || '').trim()
    const htmlWithSignedLink = signedPdfUrl
      ? `${html}<p style="margin-top:16px;font-size:14px;">Signed sanction letter: <a href="${signedPdfUrl}">${signedPdfUrl}</a></p>`
      : html
    const textWithSignedLink = signedPdfUrl
      ? `${text}\n\nSigned sanction letter: ${signedPdfUrl}`
      : text

    const attachments = []
    if (signedPdf?.signedPdfUrl) {
      attachments.push({
        filename: `loan-sanction-letter-${loanId}-signed.pdf`,
        href: signedPdf.signedPdfUrl,
        contentType: 'application/pdf'
      })
    } else if (generatedPdf?.pdfPath) {
      attachments.push({
        filename: path.basename(generatedPdf.pdfPath),
        path: generatedPdf.pdfPath,
        contentType: 'application/pdf'
      })
    } else {
      attachments.push({
        filename: `loan-sanction-letter-${loanId}.html`,
        content: html,
        contentType: 'text/html; charset=utf-8'
      })
    }

    if (generatedDocx?.docxPath) {
      attachments.push({
        filename: path.basename(generatedDocx.docxPath),
        path: generatedDocx.docxPath,
        contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      })
    }

    const sendViaSendClean = async () => {
      if (!apiUrl || !ownerId || !token || !smtpUserName || !fromEmail) {
        throw new Error('Email delivery is configured as SMTP preferred, SendClean API fallback. SendClean fallback credentials are not configured.')
      }

      const payload = {
        message: {
          to: [{ email: normalizedEmail, name: localName, type: 'to' }],
          html: htmlWithSignedLink,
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

        await transport.sendMail({
          from: `"${fromName}" <${fromEmail}>`,
          to: normalizedEmail,
          subject: `Loan Sanction Letter - ${loanId}`,
          text: textWithSignedLink,
          html: htmlWithSignedLink,
          attachments
        })
        await cleanupTemporaryFiles([generatedPdf?.tempDir, generatedDocx?.tempDir])
        return
      } catch (smtpError) {
        console.error('[SANCTION_EMAIL] SMTP send failed, trying SendClean fallback:', smtpError.message)
      }
    }

    try {
      await sendViaSendClean()
    } finally {
      await cleanupTemporaryFiles([generatedPdf?.tempDir, generatedDocx?.tempDir])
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

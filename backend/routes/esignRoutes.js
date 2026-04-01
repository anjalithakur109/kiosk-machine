/**
 * eSign routes.
 *
 * Purpose:
 * - generate signer certificates through Signzy
 * - submit PDF signing requests used in the loan journey
 * - preserve audit logging and response contracts while shrinking `server.js`
 */

function registerEsignRoutes(app, deps) {
  const {
    createSignzyDocSignCertificate,
    signPdfViaSignzy,
    insertEsignLog,
    SIGNZY_DOC_SIGNER_SIGNER_NAME,
    SIGNZY_DOC_SIGNER_SIGNER_DESIGNATION
  } = deps

  app.post('/api/esign/certificate', async (req, res) => {
    try {
      const result = await createSignzyDocSignCertificate(req.body || {})
      await insertEsignLog(req, {
        endpoint: '/api/esign/certificate',
        flowType: 'API',
        signerName: String(req.body?.signerName || '').trim() || null,
        signerDesignation: String(req.body?.signerDesignation || '').trim() || null,
        certificateId: result.certificateId || null,
        providerReferenceId: String(result.raw?.signzyReferenceId || result.raw?.referenceId || '').trim() || null,
        requestPayload: req.body || {},
        responsePayload: result.raw || { certificateId: result.certificateId },
        status: 'SUCCESS',
        reason: 'Certificate generated successfully'
      })
      res.status(201).json({
        success: true,
        certificateId: result.certificateId
      })
    } catch (error) {
      console.error('[ESIGN_CERTIFICATE_ERROR]', error.message, error.details || null)
      await insertEsignLog(req, {
        endpoint: '/api/esign/certificate',
        flowType: 'API',
        signerName: String(req.body?.signerName || '').trim() || null,
        signerDesignation: String(req.body?.signerDesignation || '').trim() || null,
        certificateId: String(req.body?.certificateId || '').trim() || null,
        requestPayload: req.body || {},
        responsePayload: {
          message: error.message,
          details: error.details || null
        },
        status: 'FAILED',
        reason: error.message
      })
      res.status(error.statusCode || 500).json({
        success: false,
        message: error.message,
        details: error.details || null
      })
    }
  })

  app.post('/api/esign', async (req, res) => {
    try {
      const result = await signPdfViaSignzy(req.body || {})
      await insertEsignLog(req, {
        endpoint: '/api/esign',
        flowType: 'API',
        mobileNumber: String(req.body?.mobileNumber || '').trim() || null,
        email: String(req.body?.email || '').trim() || null,
        customerName: String(req.body?.customerName || req.body?.applicantName || '').trim() || null,
        signerName: String(req.body?.signerName || SIGNZY_DOC_SIGNER_SIGNER_NAME || '').trim() || null,
        signerDesignation: String(req.body?.signerDesignation || SIGNZY_DOC_SIGNER_SIGNER_DESIGNATION || '').trim() || null,
        certificateId: result.certificateId || String(req.body?.certificateId || '').trim() || null,
        providerReferenceId: String(result.raw?.signzyReferenceId || result.raw?.referenceId || '').trim() || null,
        requestPayload: req.body || {},
        responsePayload: result.raw || { signedPdf: result.signedPdf },
        status: 'SUCCESS',
        reason: 'Document signed successfully'
      })
      res.status(200).json({
        success: true,
        pdf: result.pdf,
        signatureOptions: result.signatureOptions,
        signedPdf: result.signedPdf
      })
    } catch (error) {
      console.error('[ESIGN_ERROR]', error.message, error.details || null)
      await insertEsignLog(req, {
        endpoint: '/api/esign',
        flowType: 'API',
        mobileNumber: String(req.body?.mobileNumber || '').trim() || null,
        email: String(req.body?.email || '').trim() || null,
        customerName: String(req.body?.customerName || req.body?.applicantName || '').trim() || null,
        signerName: String(req.body?.signerName || SIGNZY_DOC_SIGNER_SIGNER_NAME || '').trim() || null,
        signerDesignation: String(req.body?.signerDesignation || SIGNZY_DOC_SIGNER_SIGNER_DESIGNATION || '').trim() || null,
        certificateId: String(req.body?.certificateId || '').trim() || null,
        requestPayload: req.body || {},
        responsePayload: {
          message: error.message,
          details: error.details || null
        },
        status: 'FAILED',
        reason: error.message
      })
      res.status(error.statusCode || 500).json({
        success: false,
        message: error.message,
        details: error.details || null
      })
    }
  })
}

module.exports = {
  registerEsignRoutes
}

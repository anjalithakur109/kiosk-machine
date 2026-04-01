/**
 * Voucher catalog routes.
 *
 * Purpose:
 * - expose Hubble product catalog and wallet balance endpoints
 * - keep catalog reads separate from loan and webhook flows
 */

function registerVoucherRoutes(app, deps) {
  const {
    fetchHubbleProducts,
    fetchHubbleProductById,
    fetchHubbleWalletBalance
  } = deps

  app.get('/api/vouchers/hubble/products', async (req, res) => {
    try {
      const { payload, requestId } = await fetchHubbleProducts({
        q: req.query?.q,
        category: req.query?.category,
        pageNo: req.query?.pageNo,
        limit: req.query?.limit
      })
      return res.json({
        success: true,
        requestId,
        data: Array.isArray(payload?.data) ? payload.data : [],
        nextCursor: payload?.nextCursor || null
      })
    } catch (error) {
      return res.status(error.statusCode || 500).json({
        success: false,
        message: 'Failed to fetch Hubble products',
        error: error.message,
        requestId: error.requestId || null,
        details: error.payload || null
      })
    }
  })

  app.get('/api/vouchers/hubble/products/:productId', async (req, res) => {
    const productId = String(req.params?.productId || '').trim()
    if (!productId) {
      return res.status(400).json({ success: false, message: 'productId is required' })
    }

    try {
      const { payload, requestId } = await fetchHubbleProductById(productId)
      return res.json({ success: true, requestId, product: payload })
    } catch (error) {
      return res.status(error.statusCode || 500).json({
        success: false,
        message: 'Failed to fetch Hubble product',
        error: error.message,
        requestId: error.requestId || null,
        details: error.payload || null
      })
    }
  })

  app.post('/api/vouchers/hubble/wallet-balance', async (_req, res) => {
    try {
      const { payload, requestId } = await fetchHubbleWalletBalance()
      return res.json({ success: true, requestId, balance: Number(payload?.balance || 0) })
    } catch (error) {
      return res.status(error.statusCode || 500).json({
        success: false,
        message: 'Failed to fetch Hubble wallet balance',
        error: error.message,
        requestId: error.requestId || null,
        details: error.payload || null
      })
    }
  })
}

module.exports = {
  registerVoucherRoutes
}

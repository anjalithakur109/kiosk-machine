/**
 * PAN blacklist routes.
 *
 * Purpose:
 * - expose a public read-only PAN blacklist check endpoint
 * - allow CMS/admin-style record management for internal users
 * - keep the blacklist data model isolated from the loan journey logic
 */

const crypto = require('crypto');

const PAN_BLACKLIST_CMS_USERNAME = String(process.env.PAN_BLACKLIST_CMS_USERNAME || '').trim();
const PAN_BLACKLIST_CMS_PASSWORD = String(process.env.PAN_BLACKLIST_CMS_PASSWORD || '').trim();
const PAN_BLACKLIST_CMS_TOKEN_TTL_SECONDS = Math.max(300, Number(process.env.PAN_BLACKLIST_CMS_TOKEN_TTL_SECONDS || 12 * 60 * 60));
const PAN_BLACKLIST_CMS_TOKEN_SECRET = String(
  process.env.PAN_BLACKLIST_CMS_TOKEN_SECRET
  || [PAN_BLACKLIST_CMS_USERNAME, PAN_BLACKLIST_CMS_PASSWORD].filter(Boolean).join(':')
).trim();

function getPanBlacklistCmsConfig() {
  return {
    baseUrl: String(process.env.PAN_BLACKLIST_BASE_URL || '').trim()
  };
}

function signPanBlacklistCmsToken(payload) {
  if (!PAN_BLACKLIST_CMS_TOKEN_SECRET) {
    throw new Error('PAN blacklist CMS token secret is not configured');
  }

  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = crypto.createHmac('sha256', PAN_BLACKLIST_CMS_TOKEN_SECRET).update(encodedPayload).digest('base64url');
  return `${encodedPayload}.${signature}`;
}

function verifyPanBlacklistCmsToken(token) {
  if (!token || !PAN_BLACKLIST_CMS_TOKEN_SECRET) return null;
  const [encodedPayload, providedSignature] = String(token).trim().split('.');
  if (!encodedPayload || !providedSignature) return null;

  const expectedSignature = crypto.createHmac('sha256', PAN_BLACKLIST_CMS_TOKEN_SECRET).update(encodedPayload).digest('base64url');
  if (expectedSignature !== providedSignature) return null;

  try {
    const payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
    if (!payload || typeof payload !== 'object') return null;
    if (!payload.exp || Date.now() > Number(payload.exp)) return null;
    return payload;
  } catch (_error) {
    return null;
  }
}

function requirePanBlacklistCmsAuth(req, res, next) {
  const header = String(req.headers.authorization || '').trim();
  const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  const payload = verifyPanBlacklistCmsToken(bearer);
  if (!payload) {
    return res.status(401).json({
      success: false,
      message: 'Authentication required'
    });
  }

  req.panBlacklistCmsUser = {
    username: payload.username || null
  };
  return next();
}

function registerPanBlacklistRoutes(app, deps) {
  const { db } = deps;
  const {
    getPanBlacklistStatus,
    listPanBlacklistRecords,
    createPanBlacklistRecord,
    togglePanBlacklistRecord
  } = require('../services/panBlacklistService');

  const publicBlacklistedMessage = 'Thank you. We are unable to continue with this application at the moment.';
  const publicNotBlacklistedMessage = 'Given pan is not blacklisted';

  const applyPublicCorsHeaders = (res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  };

  app.get('/api/admin/pan-blacklist/config', requirePanBlacklistCmsAuth, (_req, res) => {
    res.json({
      success: true,
      config: getPanBlacklistCmsConfig()
    });
  });

  app.post('/api/admin/pan-blacklist/login', async (req, res) => {
    const username = String(req.body?.username || '').trim();
    const password = String(req.body?.password || '').trim();

    if (!PAN_BLACKLIST_CMS_USERNAME || !PAN_BLACKLIST_CMS_PASSWORD) {
      return res.status(500).json({
        success: false,
        message: 'PAN blacklist CMS credentials are not configured'
      });
    }

    if (username !== PAN_BLACKLIST_CMS_USERNAME || password !== PAN_BLACKLIST_CMS_PASSWORD) {
      return res.status(401).json({
        success: false,
        message: 'Invalid credentials'
      });
    }

    const tokenPayload = {
      username,
      exp: Date.now() + (PAN_BLACKLIST_CMS_TOKEN_TTL_SECONDS * 1000)
    };
    const token = signPanBlacklistCmsToken(tokenPayload);

    return res.json({
      success: true,
      message: 'Login successful',
      token,
      expiresInSeconds: PAN_BLACKLIST_CMS_TOKEN_TTL_SECONDS,
      username
    });
  });

  app.get('/api/v1/blacklisted-pans/check/:pan', async (req, res) => {
    try {
      applyPublicCorsHeaders(res);
      const status = await getPanBlacklistStatus(db, req.params.pan);
      return res.json({
        success: true,
        isBlacklisted: Boolean(status.isBlacklisted),
        message: Boolean(status.isBlacklisted) ? publicBlacklistedMessage : publicNotBlacklistedMessage
      });
    } catch (error) {
      const message = String(error?.message || '').trim() || 'Internal server error';
      return res.status(500).json({
        success: false,
        isBlacklisted: false,
        message
      });
    }
  });

  app.options('/api/v1/blacklisted-pans/check/:pan', (_req, res) => {
    applyPublicCorsHeaders(res);
    return res.sendStatus(204);
  });

  app.get('/api/admin/pan-blacklist', requirePanBlacklistCmsAuth, async (req, res) => {
    try {
      const status = String(req.query.status || 'all').trim().toLowerCase();
      const rows = await listPanBlacklistRecords(db, { status });
      return res.json({
        success: true,
        rows
      });
    } catch (error) {
      return res.status(500).json({
        success: false,
        message: 'Unable to load PAN blacklist records',
        error: error.message
      });
    }
  });

  app.post('/api/admin/pan-blacklist', requirePanBlacklistCmsAuth, async (req, res) => {
    try {
      const created = await createPanBlacklistRecord(db, {
        pan: req.body?.pan,
        reason: req.body?.reason,
        createdBy: req.panBlacklistCmsUser?.username || req.body?.createdBy || req.body?.performedBy || 'System'
      });

      return res.status(201).json({
        success: true,
        message: 'PAN blacklisted successfully',
        record: created
      });
    } catch (error) {
      const message = String(error.message || '').trim();
      if (message === 'PAN already exists') {
        return res.status(409).json({ success: false, message });
      }
      if (message === 'Valid PAN is required' || message === 'Reason is required') {
        return res.status(400).json({ success: false, message });
      }
      return res.status(500).json({
        success: false,
        message: 'Unable to create PAN blacklist record',
        error: error.message
      });
    }
  });

  app.post('/api/admin/pan-blacklist/:id/toggle', requirePanBlacklistCmsAuth, async (req, res) => {
    try {
      const updated = await togglePanBlacklistRecord(db, req.params.id, {
        updatedBy: req.panBlacklistCmsUser?.username || req.body?.updatedBy || req.body?.performedBy || 'System'
      });

      return res.json({
        success: true,
        message: updated.isBlacklisted ? 'PAN marked as blacklisted' : 'PAN removed from blacklist',
        record: updated
      });
    } catch (error) {
      const message = String(error.message || '').trim();
      if (message === 'Valid blacklist record id is required') {
        return res.status(400).json({ success: false, message });
      }
      if (message === 'PAN blacklist record not found') {
        return res.status(404).json({ success: false, message });
      }
      return res.status(500).json({
        success: false,
        message: 'Unable to update PAN blacklist record',
        error: error.message
      });
    }
  });
}

module.exports = {
  registerPanBlacklistRoutes
};

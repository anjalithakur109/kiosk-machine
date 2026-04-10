const PAN_REGEX = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
const TABLE_CREATION_SQL = `
  CREATE TABLE IF NOT EXISTS pan_blacklist_records (
    id INT AUTO_INCREMENT PRIMARY KEY,
    pan VARCHAR(10) NOT NULL UNIQUE,
    reason TEXT NOT NULL,
    is_blacklisted BOOLEAN NOT NULL DEFAULT TRUE,
    created_by VARCHAR(100) NOT NULL DEFAULT 'System',
    updated_by VARCHAR(100) NOT NULL DEFAULT 'System',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_pan_blacklist_is_blacklisted (is_blacklisted),
    INDEX idx_pan_blacklist_pan (pan)
  )
`;

const tableBootstrapPromises = new WeakMap();

function normalizePan(value) {
  const pan = String(value || '').trim().toUpperCase();
  return PAN_REGEX.test(pan) ? pan : '';
}

async function ensurePanBlacklistTable(db) {
  if (!db || typeof db.execute !== 'function') {
    throw new Error('Database connection is not available');
  }

  if (!tableBootstrapPromises.has(db)) {
    tableBootstrapPromises.set(db, db.execute(TABLE_CREATION_SQL));
  }

  return tableBootstrapPromises.get(db);
}

async function getPanBlacklistRecord(db, pan) {
  await ensurePanBlacklistTable(db);
  const normalizedPan = normalizePan(pan);
  if (!normalizedPan) return null;

  const rows = await db.query(
    `SELECT id, pan, reason, is_blacklisted AS isBlacklisted, created_by, updated_by, created_at, updated_at
     FROM pan_blacklist_records
     WHERE pan = ?
     LIMIT 1`,
    [normalizedPan]
  );

  return rows[0] || null;
}

async function getPanBlacklistStatus(db, pan) {
  const record = await getPanBlacklistRecord(db, pan);
  if (!record) {
    return {
      pan: normalizePan(pan),
      exists: false,
      isBlacklisted: false,
      record: null
    };
  }

  return {
    pan: record.pan,
    exists: true,
    isBlacklisted: Boolean(record.isBlacklisted),
    record
  };
}

async function assertPanNotBlacklisted(db, pan) {
  const status = await getPanBlacklistStatus(db, pan);
  return status;
}

async function listPanBlacklistRecords(db, { status = 'all' } = {}) {
  await ensurePanBlacklistTable(db);
  const normalizedStatus = String(status || 'all').trim().toLowerCase();
  const params = [];
  const where = [];

  if (normalizedStatus === 'blacklisted' || normalizedStatus === 'active') {
    where.push('is_blacklisted = 1');
  } else if (normalizedStatus === 'cleared' || normalizedStatus === 'inactive') {
    where.push('is_blacklisted = 0');
  }

  const sql = `
    SELECT id, pan, reason, is_blacklisted AS isBlacklisted, created_by, updated_by, created_at, updated_at
    FROM pan_blacklist_records
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY is_blacklisted DESC, updated_at DESC, created_at DESC, id DESC
  `;

  return db.query(sql, params);
}

async function createPanBlacklistRecord(db, { pan, reason, createdBy = 'System' } = {}) {
  await ensurePanBlacklistTable(db);
  const normalizedPan = normalizePan(pan);
  const normalizedReason = String(reason || '').trim();
  const normalizedCreatedBy = String(createdBy || 'System').trim() || 'System';

  if (!normalizedPan) {
    throw new Error('Valid PAN is required');
  }
  if (!normalizedReason) {
    throw new Error('Reason is required');
  }

  const existing = await getPanBlacklistRecord(db, normalizedPan);
  if (existing) {
    throw new Error('PAN already exists');
  }

  const result = await db.execute(
    `INSERT INTO pan_blacklist_records
     (pan, reason, is_blacklisted, created_by, updated_by)
     VALUES (?, ?, 1, ?, ?)`,
    [normalizedPan, normalizedReason, normalizedCreatedBy, normalizedCreatedBy]
  );

  return {
    id: result.insertId,
    pan: normalizedPan,
    reason: normalizedReason,
    isBlacklisted: true,
    createdBy: normalizedCreatedBy
  };
}

async function togglePanBlacklistRecord(db, id, { updatedBy = 'System' } = {}) {
  await ensurePanBlacklistTable(db);
  const recordId = Number(id);
  if (!Number.isFinite(recordId) || recordId <= 0) {
    throw new Error('Valid blacklist record id is required');
  }

  const rows = await db.query(
    `SELECT id, pan, reason, is_blacklisted AS isBlacklisted
     FROM pan_blacklist_records
     WHERE id = ?
     LIMIT 1`,
    [recordId]
  );

  const record = rows[0] || null;
  if (!record) {
    throw new Error('PAN blacklist record not found');
  }

  const nextStatus = !Boolean(record.isBlacklisted);
  const normalizedUpdatedBy = String(updatedBy || 'System').trim() || 'System';

  await db.execute(
    `UPDATE pan_blacklist_records
     SET is_blacklisted = ?, updated_by = ?, updated_at = CURRENT_TIMESTAMP
     WHERE id = ?`,
    [nextStatus ? 1 : 0, normalizedUpdatedBy, record.id]
  );

  return {
    id: record.id,
    pan: record.pan,
    reason: record.reason,
    isBlacklisted: nextStatus
  };
}

module.exports = {
  PAN_REGEX,
  normalizePan,
  ensurePanBlacklistTable,
  getPanBlacklistRecord,
  getPanBlacklistStatus,
  assertPanNotBlacklisted,
  listPanBlacklistRecords,
  createPanBlacklistRecord,
  togglePanBlacklistRecord
};

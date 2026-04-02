/**
 * Admin and kiosk operations routes.
 *
 * Purpose:
 * - serve admin dashboard, reporting, audit, and configuration endpoints
 * - keep kiosk heartbeat and setup operations grouped with admin tooling
 */

function registerAdminRoutes(app, deps) {
  const {
    db,
    processEnv,
    createApprovalRequest,
    logAudit,
    validateApproval,
    getPaginationQuery,
    safeLikeValue,
    buildPagedResponse,
    toCsv,
    normalizeKioskIdInput,
    resolveKioskId,
    parseInteger,
    runtimeMetrics,
    buildSmsProviderConfig,
    dispatchSms,
    getBreRuleConfigFromDb,
    BRE_SETTING_DEFINITIONS,
    normalizeBreSettingValue,
    getRuntimeFeatureConfigFromDb,
    RUNTIME_FEATURE_SETTING_DEFINITIONS,
    normalizeRuntimeFeatureSettingValue,
    refreshRateLimitSettingsCache,
    RATE_LIMIT_SETTING_DEFINITIONS,
    normalizeRateLimitSettingValue,
    ADMIN_DB_NAME
  } = deps

  app.post('/api/admin/login', async (req, res) => {
    const { username, password } = req.body
    try {
      const results = await db.query('SELECT * FROM admins WHERE username = ? AND password_hash = ?', [username, password])
      if (results.length > 0) {
        if (results[0].is_active === 0) {
          console.warn(`Admin Login Blocked: ${username} (Account Inactive)`)
          return res.status(403).json({ success: false, message: 'Your account is inactive. Please contact Super Admin.' })
        }

        if (results[0].expires_at && new Date(results[0].expires_at) < new Date()) {
          console.warn(`Admin Login Blocked: ${username} (Account Expired)`)
          return res.status(403).json({ success: false, message: 'Your account has expired. Please contact Super Admin.' })
        }

        console.log(`Admin Login Success: ${username} (Role: ${results[0].role})`)
        res.json({
          success: true,
          message: 'Credentials verified',
          mobile: results[0].mobile_number,
          role: results[0].role,
          username: results[0].username,
          permissions: results[0].permissions,
          sessionVersion: results[0].session_version || 1
        })
      } else {
        console.warn(`Admin Login Invalid: ${username}`)
        res.status(401).json({ success: false, message: 'Invalid credentials' })
      }
    } catch (err) {
      console.error('Admin Login DB Error:', err.message)
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.post('/api/admin/approval/request', async (req, res) => {
    const { action, targetAdminId, requestedBy, secondApprover } = req.body
    if (!action || !requestedBy || !secondApprover) {
      return res.status(400).json({ success: false, message: 'action, requestedBy, secondApprover are required' })
    }
    try {
      await createApprovalRequest({ action, targetAdminId, requestedBy, secondApprover })
      await logAudit(req, requestedBy, secondApprover, 'REQUEST_APPROVAL', { action, targetAdminId }, null, null)
      res.json({
        success: true,
        message: 'Approval OTP generated'
      })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.post('/api/admin/create', async (req, res) => {
    const { username, password, mobile, role, expires_at, performedBy } = req.body
    try {
      const sql = `INSERT INTO admins (username, password_hash, mobile_number, role, expires_at) VALUES (?, ?, ?, ?, ?)`
      const result = await db.execute(sql, [username, password, mobile, role || 'VIEW_ONLY', expires_at || null])

      await logAudit(req, performedBy || 'System', username, 'CREATE_ADMIN', { role, mobile }, null, {
        id: result.insertId,
        username,
        role: role || 'VIEW_ONLY',
        mobile_number: mobile,
        expires_at: expires_at || null
      })

      res.json({ success: true, message: 'Admin created successfully' })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.post('/api/admin/update-profile', async (req, res) => {
    const { id, role, permissions, expires_at, performedBy, secondApprover, approvalCode } = req.body
    try {
      const check = await db.query('SELECT id, username, role, permissions, expires_at FROM admins WHERE id = ?', [id])
      if (!check[0]) return res.status(404).json({ success: false, message: 'Admin not found' })

      const requiresApproval = check[0].role !== 'SUPER_ADMIN' && role === 'SUPER_ADMIN'
      if (requiresApproval) {
        if (!secondApprover || !approvalCode) {
          return res.status(403).json({ success: false, message: 'Second approver OTP required for role escalation' })
        }
        const approved = await validateApproval({
          action: 'ROLE_ESCALATION',
          targetAdminId: id,
          secondApprover,
          otpCode: approvalCode
        })
        if (!approved) {
          return res.status(403).json({ success: false, message: 'Invalid or expired approval OTP' })
        }
      }

      await db.execute(
        'UPDATE admins SET role = ?, permissions = ?, expires_at = ? WHERE id = ?',
        [role, JSON.stringify(permissions), expires_at || null, id]
      )
      await logAudit(req, performedBy || 'System', check[0].username, 'UPDATE_PROFILE', { role, permissions, expires_at }, {
        role: check[0].role,
        permissions: check[0].permissions,
        expires_at: check[0].expires_at
      }, {
        role,
        permissions,
        expires_at: expires_at || null
      })
      res.json({ success: true, message: 'Profile saved successfully' })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.post('/api/admin/toggle-status', async (req, res) => {
    const { id, is_active, performedBy } = req.body
    try {
      const check = await db.query('SELECT username, is_active FROM admins WHERE id = ?', [id])
      if (!check[0]) return res.status(404).json({ success: false, message: 'Admin not found' })
      await db.execute('UPDATE admins SET is_active = ? WHERE id = ?', [is_active ? 1 : 0, id])
      await logAudit(req, performedBy || 'System', check[0]?.username, is_active ? 'ACTIVATE_ACCOUNT' : 'DEACTIVATE_ACCOUNT', {}, {
        is_active: check[0].is_active
      }, {
        is_active: is_active ? 1 : 0
      })
      res.json({ success: true, message: `Status updated to ${is_active ? 'Active' : 'Inactive'}` })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.post('/api/admin/reset-password', async (req, res) => {
    const { id, password, performedBy } = req.body
    try {
      const check = await db.query('SELECT username FROM admins WHERE id = ?', [id])
      if (!check[0]) return res.status(404).json({ success: false, message: 'Admin not found' })
      await db.execute('UPDATE admins SET password_hash = ? WHERE id = ?', [password, id])
      await logAudit(req, performedBy || 'System', check[0]?.username, 'RESET_PASSWORD', {}, null, { password_reset: true })
      res.json({ success: true, message: 'Password reset successfully' })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.post('/api/admin/delete', async (req, res) => {
    const { id, performedBy, secondApprover, approvalCode } = req.body
    try {
      const check = await db.query('SELECT id, username, role, mobile_number, is_active, expires_at FROM admins WHERE id = ?', [id])
      if (!check[0]) return res.status(404).json({ success: false, message: 'Admin not found' })

      if (check[0].username === 'superadmin') {
        return res.status(403).json({ success: false, message: 'Cannot delete the primary superadmin account' })
      }

      if (!secondApprover || !approvalCode) {
        return res.status(403).json({ success: false, message: 'Second approver OTP required for delete' })
      }
      const approved = await validateApproval({
        action: 'DELETE_ADMIN',
        targetAdminId: id,
        secondApprover,
        otpCode: approvalCode
      })
      if (!approved) {
        return res.status(403).json({ success: false, message: 'Invalid or expired approval OTP' })
      }

      await db.execute('DELETE FROM admins WHERE id = ?', [id])

      await logAudit(req, performedBy || 'System', check[0].username, 'DELETE_ADMIN', {}, check[0], null)

      res.json({ success: true, message: 'Account deleted successfully' })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.get('/api/admin/otp-leads', async (req, res) => {
    try {
      const { page, pageSize, offset } = getPaginationQuery(req)
      const search = String(req.query.search || '').trim()
      const sortDir = String(req.query.sortDir || 'DESC').toUpperCase() === 'ASC' ? 'ASC' : 'DESC'
      const allowedSort = { last_otp_at: 'last_otp_at', otp_count: 'otp_count', mobile_number: 'mobile_number' }
      const sortBy = allowedSort[req.query.sortBy] || 'last_otp_at'
      const whereSql = search ? 'AND o.mobile_number LIKE ?' : ''
      const params = search ? [safeLikeValue(search)] : []

      const countSql = `
          SELECT COUNT(*) AS total
          FROM (
              SELECT o.mobile_number
              FROM otps o
              LEFT JOIN users u ON o.mobile_number = u.mobile_number
              WHERE u.id IS NULL ${whereSql}
              GROUP BY o.mobile_number
          ) t
      `
      const totalRows = await db.query(countSql, params)

      const sql = `
          SELECT o.mobile_number, MAX(o.created_at) as last_otp_at, COUNT(o.id) as otp_count
          FROM otps o
          LEFT JOIN users u ON o.mobile_number = u.mobile_number
          WHERE u.id IS NULL ${whereSql}
          GROUP BY o.mobile_number
          ORDER BY ${sortBy} ${sortDir}
          LIMIT ? OFFSET ?
      `
      const results = await db.query(sql, [...params, pageSize, offset])
      const paged = buildPagedResponse(results, totalRows[0]?.total || 0, page, pageSize)
      res.json({ success: true, leads: paged.rows, rows: paged.rows, pagination: paged })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.get('/api/admin/admins', async (req, res) => {
    try {
      const { page, pageSize, offset } = getPaginationQuery(req)
      const search = String(req.query.search || '').trim()
      const status = String(req.query.status || '').trim().toLowerCase()
      const sortDir = String(req.query.sortDir || 'DESC').toUpperCase() === 'ASC' ? 'ASC' : 'DESC'
      const allowedSort = { created_at: 'created_at', username: 'username', role: 'role', expires_at: 'expires_at' }
      const sortBy = allowedSort[req.query.sortBy] || 'created_at'
      const where = []
      const params = []
      if (search) {
        where.push('(username LIKE ? OR mobile_number LIKE ?)')
        params.push(safeLikeValue(search), safeLikeValue(search))
      }
      if (status === 'active') where.push('(is_active = 1 AND (expires_at IS NULL OR expires_at >= NOW()))')
      if (status === 'inactive') where.push('is_active = 0')
      if (status === 'expired') where.push('(expires_at IS NOT NULL AND expires_at < NOW())')
      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''

      const totalRows = await db.query(`SELECT COUNT(*) AS total FROM admins ${whereSql}`, params)
      const results = await db.query(
        `SELECT id, username, mobile_number, role, permissions, is_active, expires_at, created_at, session_version
         FROM admins ${whereSql} ORDER BY ${sortBy} ${sortDir} LIMIT ? OFFSET ?`,
        [...params, pageSize, offset]
      )
      const paged = buildPagedResponse(results, totalRows[0]?.total || 0, page, pageSize)
      res.json({ success: true, admins: paged.rows, rows: paged.rows, pagination: paged })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.get('/api/admin/audit-logs', async (req, res) => {
    try {
      const { page, pageSize, offset } = getPaginationQuery(req)
      const search = String(req.query.search || '').trim()
      const action = String(req.query.action || '').trim()
      const sortDir = String(req.query.sortDir || 'DESC').toUpperCase() === 'ASC' ? 'ASC' : 'DESC'
      const allowedSort = { created_at: 'created_at', action: 'action', performed_by: 'performed_by' }
      const sortBy = allowedSort[req.query.sortBy] || 'created_at'
      const where = []
      const params = []
      if (search) {
        where.push('(performed_by LIKE ? OR target_admin LIKE ? OR action LIKE ?)')
        params.push(safeLikeValue(search), safeLikeValue(search), safeLikeValue(search))
      }
      if (action) {
        where.push('action = ?')
        params.push(action)
      }
      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''

      const totalRows = await db.query(`SELECT COUNT(*) AS total FROM admin_audit_logs ${whereSql}`, params)
      const results = await db.query(
        `SELECT id, performed_by, target_admin, action, details, ip_address, user_agent, before_state, after_state, state_diff, created_at
         FROM admin_audit_logs ${whereSql} ORDER BY ${sortBy} ${sortDir} LIMIT ? OFFSET ?`,
        [...params, pageSize, offset]
      )

      const anomalyRows = await db.query(`
          SELECT performed_by, action, COUNT(*) AS count_24h
          FROM admin_audit_logs
          WHERE created_at >= DATE_SUB(NOW(), INTERVAL 24 HOUR)
            AND action IN ('RESET_PASSWORD','DELETE_ADMIN')
          GROUP BY performed_by, action
          HAVING COUNT(*) >= 3
          ORDER BY count_24h DESC
      `)
      const anomalies = anomalyRows.map((r) => ({
        severity: r.count_24h >= 8 ? 'high' : 'medium',
        performedBy: r.performed_by,
        action: r.action,
        count24h: Number(r.count_24h)
      }))
      const paged = buildPagedResponse(results, totalRows[0]?.total || 0, page, pageSize)
      res.json({ success: true, logs: paged.rows, rows: paged.rows, anomalies, pagination: paged })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.get('/api/admin/audit-logs/export.csv', async (_req, res) => {
    try {
      const logs = await db.query(
        `SELECT created_at, performed_by, target_admin, action, ip_address, user_agent, details
         FROM admin_audit_logs
         ORDER BY created_at DESC LIMIT 2000`
      )
      const csv = toCsv(logs)
      res.setHeader('Content-Type', 'text/csv; charset=utf-8')
      res.setHeader('Content-Disposition', `attachment; filename="admin-audit-${Date.now()}.csv"`)
      res.send(csv)
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.post('/api/kiosk/setup', async (req, res) => {
    const { kioskId, city, state, landmark, coordinates, mobile, otp } = req.body
    try {
      const otpCheck = await db.query('SELECT * FROM otps WHERE mobile_number = ? AND otp_code = ? AND is_used = FALSE AND expires_at > NOW() ORDER BY created_at DESC LIMIT 1', [mobile, otp])

      if (otpCheck.length === 0) {
        console.warn('Kiosk Setup Invalid OTP/Mobile')
        return res.status(401).json({ success: false, message: 'Invalid or expired OTP' })
      }

      await db.execute('UPDATE otps SET is_used = TRUE WHERE id = ?', [otpCheck[0].id])
      console.log(`OTP Verified for Kiosk Setup: ${mobile}`)

      const sql = `INSERT INTO kiosks (kiosk_uuid, location_name, city, state, landmark, coordinates) 
                   VALUES (?, ?, ?, ?, ?, ?) 
                   ON DUPLICATE KEY UPDATE city=?, state=?, landmark=?, coordinates=?, location_name=?`

      const locName = `${landmark}, ${city}`
      await db.execute(sql, [kioskId, locName, city, state, landmark, coordinates, city, state, landmark, coordinates, locName])
      console.log(`Kiosk Registered/Updated Success: ${kioskId}`)

      res.json({ success: true, message: 'Kiosk setup successfully' })
    } catch (err) {
      console.error('Kiosk Setup Error:', err.message)
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.post('/api/kiosk/heartbeat', async (req, res) => {
    const kioskIdRaw = normalizeKioskIdInput(req.body?.kioskId)
    const reason = String(req.body?.reason || 'heartbeat').trim().slice(0, 32)
    const routePath = String(req.body?.path || '').trim().slice(0, 255)
    const source = String(req.body?.source || 'kiosk-main-ui').trim().slice(0, 64)
    const appVersion = String(req.body?.appVersion || req.body?.app_version || 'browser-test').trim().slice(0, 50)
    const deviceStatus = String(req.body?.deviceStatus || req.body?.device_status || 'RUNNING').trim().slice(0, 50)
    const payload = req.body?.payload && typeof req.body.payload === 'object' ? req.body.payload : {}
    const ipAddress = String(
      req.headers['x-forwarded-for']?.toString().split(',')[0]?.trim()
      || req.ip
      || req.socket?.remoteAddress
      || ''
    ).slice(0, 64) || null

    if (!kioskIdRaw) {
      return res.status(400).json({ success: false, message: 'kioskId is required' })
    }

    try {
      const kioskId = await resolveKioskId(kioskIdRaw)
      if (!kioskId) {
        return res.status(404).json({ success: false, message: 'Kiosk not found' })
      }

      await db.execute(
        `UPDATE kiosks
         SET last_seen_at = NOW(),
             last_heartbeat_at = NOW(),
             last_heartbeat_ip = ?,
             device_version = ?
         WHERE id = ?`,
        [ipAddress, appVersion, kioskId]
      )
      await db.execute(
        `INSERT INTO kiosk_heartbeats
         (kiosk_id, heartbeat_at, ip_address, app_version, device_status, payload)
         VALUES (?, NOW(), ?, ?, ?, ?)`,
        [
          kioskId,
          ipAddress,
          appVersion,
          deviceStatus,
          JSON.stringify({
            source,
            route: routePath || null,
            reason: reason || null,
            ...payload
          })
        ]
      )

      res.json({
        success: true,
        kioskId: kioskIdRaw,
        receivedAt: new Date().toISOString(),
        reason,
        path: routePath,
        source,
        appVersion,
        deviceStatus
      })
    } catch (err) {
      console.error('Kiosk Heartbeat Error:', err.message)
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.get('/api/admin/stats', async (_req, res) => {
    try {
      const usersCount = await db.query('SELECT COUNT(*) as total FROM users')
      const leadsCount = await db.query('SELECT COUNT(*) as total FROM leads')
      const kiosksCount = await db.query('SELECT COUNT(*) as total FROM kiosks')
      const appsCount = await db.query('SELECT COUNT(*) as total FROM loan_applications')
      const pendingCount = await db.query("SELECT COUNT(*) as total FROM loan_applications WHERE application_status = 'PENDING'")

      res.json({
        success: true,
        stats: {
          totalUsers: usersCount[0]?.total || 0,
          totalLeads: leadsCount[0]?.total || 0,
          totalKiosks: kiosksCount[0]?.total || 0,
          totalApplications: appsCount[0]?.total || 0,
          pendingApplications: pendingCount[0]?.total || 0
        }
      })
    } catch (err) {
      console.error('Stats fetch error:', err.message)
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.get('/api/admin/observability', async (req, res) => {
    try {
      const dbStart = Date.now()
      await db.query('SELECT 1 AS ok')
      const dbLatencyMs = Date.now() - dbStart
      const uptimeSec = Math.floor((Date.now() - runtimeMetrics.startedAt) / 1000)
      const total = runtimeMetrics.totalRequests || 1
      const errorRatePct = Number(((runtimeMetrics.errorRequests / total) * 100).toFixed(2))
      let smsProvider = { status: 'unknown', latencyMs: null }
      const smsConfig = buildSmsProviderConfig()
      const shouldProbeSms = String(req.query.probeSms || 'false').toLowerCase() === 'true'
      if (smsConfig.isConfigured) {
        smsProvider = { status: 'configured', latencyMs: null }
      }
      if (shouldProbeSms && smsConfig.isConfigured) {
        const smsStart = Date.now()
        try {
          await dispatchSms(smsConfig, '9999999999', 'test')
          smsProvider = { status: 'reachable', latencyMs: Date.now() - smsStart }
        } catch (_err) {
          smsProvider = { status: 'degraded', latencyMs: Date.now() - smsStart }
        }
      }

      let failedJobs = []
      try {
        failedJobs = await db.query(
          `SELECT id, action, details, created_at
           FROM admin_audit_logs
           WHERE action LIKE '%FAILED%'
           ORDER BY created_at DESC
           LIMIT 5`
        )
      } catch (_err) {
        failedJobs = []
      }

      res.json({
        success: true,
        observability: {
          apiLatencyMs: dbLatencyMs,
          dbHealth: dbLatencyMs < 500 ? 'healthy' : 'slow',
          smsProvider,
          errorRatePct,
          uptimeSec,
          lastFailedJobs: failedJobs,
          recentErrors: runtimeMetrics.lastErrors.slice(0, 10)
        }
      })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.get('/api/admin/clients', async (req, res) => {
    try {
      const { page, pageSize, offset } = getPaginationQuery(req)
      const search = String(req.query.search || '').trim()
      const sortDir = String(req.query.sortDir || 'DESC').toUpperCase() === 'ASC' ? 'ASC' : 'DESC'
      const allowedSort = { created_at: 'u.created_at', full_name: 'u.full_name', mobile_number: 'u.mobile_number' }
      const sortBy = allowedSort[req.query.sortBy] || 'u.created_at'
      const where = []
      const params = []
      if (search) {
        where.push('(u.full_name LIKE ? OR u.mobile_number LIKE ? OR l.pan_number LIKE ?)')
        params.push(safeLikeValue(search), safeLikeValue(search), safeLikeValue(search))
      }
      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''

      const totalRows = await db.query(
        `SELECT COUNT(*) AS total
         FROM users u
         LEFT JOIN leads l ON u.mobile_number = l.mobile_number
         LEFT JOIN kiosks k ON u.registered_at_kiosk_id = k.id
         ${whereSql}`,
        params
      )
      const sql = `
          SELECT u.*, l.pan_number, k.location_name as kiosk_name,
                 COALESCE(u.is_blocked, 0) AS is_blocked,
                 COALESCE(u.risk_level, 'LOW') AS risk_level,
                 COALESCE(u.admin_note, '') AS admin_note
          FROM users u
          LEFT JOIN leads l ON u.mobile_number = l.mobile_number
          LEFT JOIN kiosks k ON u.registered_at_kiosk_id = k.id
          ${whereSql}
          ORDER BY ${sortBy} ${sortDir}
          LIMIT ? OFFSET ?
      `
      const results = await db.query(sql, [...params, pageSize, offset])
      const paged = buildPagedResponse(results, totalRows[0]?.total || 0, page, pageSize)
      res.json({ success: true, clients: paged.rows, rows: paged.rows, pagination: paged })
    } catch (err) {
      console.error('Clients fetch error:', err.message)
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.get('/api/admin/client/:id/details', async (req, res) => {
    const clientId = Number(req.params.id)
    if (!Number.isInteger(clientId) || clientId <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid client id' })
    }
    try {
      const users = await db.query(
        `SELECT u.id, u.full_name, u.mobile_number, u.email, u.pan_number, u.registration_location, u.profile_pic_url,
                u.created_at, u.updated_at, COALESCE(u.is_blocked, 0) AS is_blocked, COALESCE(u.risk_level, 'LOW') AS risk_level,
                COALESCE(u.admin_note, '') AS admin_note, k.location_name AS kiosk_name
         FROM users u
         LEFT JOIN kiosks k ON u.registered_at_kiosk_id = k.id
         WHERE u.id = ?
         LIMIT 1`,
        [clientId]
      )
      if (!users.length) return res.status(404).json({ success: false, message: 'Client not found' })
      const user = users[0]
      const panDetails = await db.query(
        `SELECT pan, fullname, aadhaar_linked, email, mobile, address_json, verified_at
         FROM pan_details
         WHERE user_id = ?
         ORDER BY verified_at DESC, id DESC
         LIMIT 1`,
        [clientId]
      )
      const applications = await db.query(
        `SELECT id, loan_amount, interest_rate, tenure_months, bank_name, application_status, applied_at
         FROM loan_applications
         WHERE user_id = ?
         ORDER BY applied_at DESC
         LIMIT 10`,
        [clientId]
      )
      const docs = await db.query(
        `SELECT d.id, d.document_type, d.file_path, d.uploaded_at
         FROM documents d
         JOIN loan_applications la ON la.id = d.application_id
         WHERE la.user_id = ?
         ORDER BY d.uploaded_at DESC
         LIMIT 20`,
        [clientId]
      )
      res.json({
        success: true,
        details: {
          user,
          pan: panDetails[0] || null,
          applications,
          documents: docs
        }
      })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.post('/api/admin/client/update-controls', async (req, res) => {
    const { id, is_blocked, risk_level, admin_note, performedBy } = req.body
    const clientId = Number(id)
    if (!Number.isInteger(clientId) || clientId <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid client id' })
    }
    const normalizedRisk = ['LOW', 'MEDIUM', 'HIGH'].includes(String(risk_level || '').toUpperCase())
      ? String(risk_level).toUpperCase()
      : 'LOW'
    const safeNote = String(admin_note || '').slice(0, 1500)
    try {
      const existing = await db.query(
        `SELECT id, full_name, is_blocked, risk_level, admin_note FROM users WHERE id = ? LIMIT 1`,
        [clientId]
      )
      if (!existing.length) return res.status(404).json({ success: false, message: 'Client not found' })
      await db.execute(
        `UPDATE users
         SET is_blocked = ?, risk_level = ?, admin_note = ?
         WHERE id = ?`,
        [is_blocked ? 1 : 0, normalizedRisk, safeNote || null, clientId]
      )
      await logAudit(
        req,
        performedBy || 'System',
        existing[0].full_name || `user:${clientId}`,
        'UPDATE_CLIENT_CONTROLS',
        { clientId },
        existing[0],
        { is_blocked: is_blocked ? 1 : 0, risk_level: normalizedRisk, admin_note: safeNote || null }
      )
      res.json({
        success: true,
        message: 'Client controls updated',
        client: { id: clientId, is_blocked: is_blocked ? 1 : 0, risk_level: normalizedRisk, admin_note: safeNote }
      })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.get('/api/admin/bre-config', async (_req, res) => {
    try {
      const config = await getBreRuleConfigFromDb()
      const settings = Object.entries(BRE_SETTING_DEFINITIONS).map(([key, definition]) => ({
        key,
        value: config[key],
        valueType: definition.valueType,
        description: definition.description
      }))
      res.json({ success: true, config, settings })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.post('/api/admin/bre-config', async (req, res) => {
    const updates = req.body?.config && typeof req.body.config === 'object' ? req.body.config : null
    const performedBy = String(req.body?.performedBy || 'System').trim()
    if (!updates || !Object.keys(updates).length) {
      return res.status(400).json({ success: false, message: 'config object is required' })
    }

    try {
      const beforeConfig = await getBreRuleConfigFromDb()
      for (const [key, rawValue] of Object.entries(updates)) {
        const normalizedValue = normalizeBreSettingValue(key, rawValue)
        await db.execute(
          `UPDATE bre_rule_settings
           SET setting_value = ?, updated_by = ?
           WHERE setting_key = ?`,
          [normalizedValue, performedBy || 'System', key]
        )
      }
      const afterConfig = await getBreRuleConfigFromDb()
      await logAudit(req, performedBy || 'System', 'BRE_RULE_ENGINE', 'UPDATE_BRE_CONFIG', { updatedKeys: Object.keys(updates) }, beforeConfig, afterConfig)
      res.json({ success: true, message: 'BRE configuration updated', config: afterConfig })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.get('/api/admin/runtime-feature-config', async (_req, res) => {
    try {
      const config = await getRuntimeFeatureConfigFromDb()
      const settings = Object.entries(RUNTIME_FEATURE_SETTING_DEFINITIONS).map(([key, definition]) => ({
        key,
        value: config[key],
        valueType: definition.valueType,
        description: definition.description
      }))
      res.json({ success: true, config, settings })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.post('/api/admin/runtime-feature-config', async (req, res) => {
    const updates = req.body?.config && typeof req.body.config === 'object' ? req.body.config : null
    const performedBy = String(req.body?.performedBy || 'System').trim()
    if (!updates || !Object.keys(updates).length) {
      return res.status(400).json({ success: false, message: 'config object is required' })
    }

    try {
      const beforeConfig = await getRuntimeFeatureConfigFromDb()
      for (const [key, rawValue] of Object.entries(updates)) {
        const normalizedValue = normalizeRuntimeFeatureSettingValue(key, rawValue)
        await db.execute(
          `UPDATE runtime_feature_settings
           SET setting_value = ?, updated_by = ?
           WHERE setting_key = ?`,
          [normalizedValue, performedBy || 'System', key]
        )
      }
      const afterConfig = await getRuntimeFeatureConfigFromDb()
      await logAudit(req, performedBy || 'System', 'RUNTIME_FEATURES', 'UPDATE_RUNTIME_FEATURE_CONFIG', { updatedKeys: Object.keys(updates) }, beforeConfig, afterConfig)
      res.json({ success: true, message: 'Runtime feature configuration updated', config: afterConfig })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.get('/api/admin/rate-limit-config', async (_req, res) => {
    try {
      const config = await refreshRateLimitSettingsCache(true)
      const settings = Object.entries(RATE_LIMIT_SETTING_DEFINITIONS).map(([key, definition]) => ({
        key,
        value: config[key],
        valueType: definition.valueType,
        category: definition.category,
        description: definition.description,
        min: definition.min ?? null
      }))
      res.json({ success: true, config, settings, database: ADMIN_DB_NAME })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.post('/api/admin/rate-limit-config', async (req, res) => {
    const updates = req.body?.config && typeof req.body.config === 'object' ? req.body.config : null
    const performedBy = String(req.body?.performedBy || 'System').trim()
    if (!updates || !Object.keys(updates).length) {
      return res.status(400).json({ success: false, message: 'config object is required' })
    }

    try {
      const beforeConfig = await refreshRateLimitSettingsCache(true)
      for (const [key, rawValue] of Object.entries(updates)) {
        const normalizedValue = normalizeRateLimitSettingValue(key, rawValue)
        await db.executeOnDatabase(
          ADMIN_DB_NAME,
          `UPDATE rate_limit_settings
           SET setting_value = ?, updated_by = ?
           WHERE setting_key = ?`,
          [normalizedValue, performedBy || 'System', key]
        )
      }
      const afterConfig = await refreshRateLimitSettingsCache(true)
      await logAudit(
        req,
        performedBy || 'System',
        'RATE_LIMITER',
        'UPDATE_RATE_LIMIT_CONFIG',
        { updatedKeys: Object.keys(updates), database: ADMIN_DB_NAME },
        beforeConfig,
        afterConfig
      )
      res.json({ success: true, message: 'Rate limit configuration updated', config: afterConfig, database: ADMIN_DB_NAME })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.get('/api/admin/kiosks', async (req, res) => {
    try {
      const { page, pageSize, offset } = getPaginationQuery(req)
      const search = String(req.query.search || '').trim()
      const sortDir = String(req.query.sortDir || 'DESC').toUpperCase() === 'ASC' ? 'ASC' : 'DESC'
      const allowedSort = { installed_at: 'installed_at', kiosk_uuid: 'kiosk_uuid', city: 'city' }
      const sortBy = allowedSort[req.query.sortBy] || 'installed_at'
      const where = []
      const params = []
      if (search) {
        where.push('(kiosk_uuid LIKE ? OR city LIKE ? OR state LIKE ? OR landmark LIKE ?)')
        params.push(safeLikeValue(search), safeLikeValue(search), safeLikeValue(search), safeLikeValue(search))
      }
      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
      const totalRows = await db.query(`SELECT COUNT(*) AS total FROM kiosks ${whereSql}`, params)
      const results = await db.query(
        `SELECT *,
                CASE
                    WHEN last_heartbeat_at IS NOT NULL
                     AND last_heartbeat_at >= DATE_SUB(NOW(), INTERVAL 5 MINUTE)
                    THEN TRUE
                    ELSE FALSE
                END AS is_online
         FROM kiosks ${whereSql} ORDER BY ${sortBy} ${sortDir} LIMIT ? OFFSET ?`,
        [...params, pageSize, offset]
      )
      const paged = buildPagedResponse(results, totalRows[0]?.total || 0, page, pageSize)
      res.json({ success: true, kiosks: paged.rows, rows: paged.rows, pagination: paged })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.get('/api/admin/applications', async (req, res) => {
    try {
      const { page, pageSize, offset } = getPaginationQuery(req)
      const search = String(req.query.search || '').trim()
      const status = String(req.query.status || '').trim().toUpperCase()
      const sortDir = String(req.query.sortDir || 'DESC').toUpperCase() === 'ASC' ? 'ASC' : 'DESC'
      const allowedSort = { applied_at: 'la.applied_at', loan_amount: 'la.loan_amount', application_status: 'la.application_status' }
      const sortBy = allowedSort[req.query.sortBy] || 'la.applied_at'
      const where = []
      const params = []
      if (search) {
        where.push('(u.full_name LIKE ? OR u.mobile_number LIKE ? OR la.bank_name LIKE ?)')
        params.push(safeLikeValue(search), safeLikeValue(search), safeLikeValue(search))
      }
      if (status) {
        where.push('la.application_status = ?')
        params.push(status)
      }
      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
      const totalRows = await db.query(
        `SELECT COUNT(*) AS total
         FROM loan_applications la
         LEFT JOIN users u ON la.user_id = u.id
         ${whereSql}`,
        params
      )
      const sql = `
          SELECT la.*, u.full_name, u.mobile_number 
          FROM loan_applications la 
          LEFT JOIN users u ON la.user_id = u.id 
          ${whereSql}
          ORDER BY ${sortBy} ${sortDir}
          LIMIT ? OFFSET ?
      `
      const results = await db.query(sql, [...params, pageSize, offset])
      const paged = buildPagedResponse(results, totalRows[0]?.total || 0, page, pageSize)
      res.json({ success: true, applications: paged.rows, rows: paged.rows, pagination: paged })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.post('/api/admin/bulk', async (req, res) => {
    const { adminIds, action, payload, performedBy } = req.body
    if (!Array.isArray(adminIds) || adminIds.length === 0) {
      return res.status(400).json({ success: false, message: 'adminIds array is required' })
    }
    const ids = adminIds.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0)
    if (!ids.length) return res.status(400).json({ success: false, message: 'No valid admin IDs' })
    try {
      const placeholders = ids.map(() => '?').join(',')
      const targets = await db.query(`SELECT id, username, role, permissions, is_active, expires_at, session_version FROM admins WHERE id IN (${placeholders})`, ids)
      const targetMap = new Map(targets.map((t) => [t.id, t]))
      const applied = []

      for (const id of ids) {
        const current = targetMap.get(id)
        if (!current || current.username === 'superadmin') continue
        let updateSql = null
        let updateParams = []
        const before = current
        let after = {}

        if (action === 'ACTIVATE') {
          updateSql = 'UPDATE admins SET is_active = 1 WHERE id = ?'
          updateParams = [id]
          after = { is_active: 1 }
        } else if (action === 'DEACTIVATE') {
          updateSql = 'UPDATE admins SET is_active = 0 WHERE id = ?'
          updateParams = [id]
          after = { is_active: 0 }
        } else if (action === 'SET_EXPIRY') {
          updateSql = 'UPDATE admins SET expires_at = ? WHERE id = ?'
          updateParams = [payload?.expires_at || null, id]
          after = { expires_at: payload?.expires_at || null }
        } else if (action === 'REVOKE_SESSIONS') {
          updateSql = 'UPDATE admins SET session_version = session_version + 1 WHERE id = ?'
          updateParams = [id]
          after = { session_version: (current.session_version || 1) + 1 }
        } else if (action === 'GRANT_MODULE' || action === 'REVOKE_MODULE') {
          const moduleKey = String(payload?.module || '').trim()
          if (!moduleKey) continue
          let perms = {}
          try { perms = typeof current.permissions === 'string' ? JSON.parse(current.permissions) : (current.permissions || {}) } catch (_e) { perms = {} }
          perms[moduleKey] = action === 'GRANT_MODULE'
          updateSql = 'UPDATE admins SET permissions = ? WHERE id = ?'
          updateParams = [JSON.stringify(perms), id]
          after = { permissions: perms }
        } else {
          return res.status(400).json({ success: false, message: 'Unsupported bulk action' })
        }

        await db.execute(updateSql, updateParams)
        await logAudit(req, performedBy || 'System', current.username, `BULK_${action}`, { adminIds: ids, payload: payload || {} }, before, after)
        applied.push(id)
      }

      res.json({ success: true, message: `Bulk action ${action} applied`, appliedCount: applied.length, appliedIds: applied })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.get('/api/admin/reports', async (req, res) => {
    try {
      const rangeDays = Math.min(90, Math.max(7, parseInteger(req.query.rangeDays, 30)))

      const applicationSeries = await db.query(
        `SELECT DATE(applied_at) AS day, COUNT(*) AS count
         FROM loan_applications
         WHERE applied_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
         GROUP BY DATE(applied_at)
         ORDER BY day ASC`,
        [rangeDays]
      )
      const otpDropoffSeries = await db.query(
        `SELECT DATE(o.created_at) AS day, COUNT(DISTINCT o.mobile_number) AS count
         FROM otps o
         LEFT JOIN users u ON u.mobile_number = o.mobile_number
         WHERE o.created_at >= DATE_SUB(NOW(), INTERVAL ? DAY) AND u.id IS NULL
         GROUP BY DATE(o.created_at)
         ORDER BY day ASC`,
        [rangeDays]
      )
      const kioskPerformance = await db.query(
        `SELECT k.kiosk_uuid, k.city, COUNT(la.id) AS applications, COALESCE(SUM(la.loan_amount), 0) AS total_amount
         FROM kiosks k
         LEFT JOIN loan_applications la ON la.initiated_at_kiosk_id = k.id
            AND la.applied_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
         GROUP BY k.id, k.kiosk_uuid, k.city
         ORDER BY applications DESC
         LIMIT 20`,
        [rangeDays]
      )
      const adminActivity = await db.query(
        `SELECT performed_by, action, COUNT(*) AS count
         FROM admin_audit_logs
         WHERE created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
         GROUP BY performed_by, action
         ORDER BY count DESC
         LIMIT 100`,
        [rangeDays]
      )

      res.json({
        success: true,
        rangeDays,
        reports: {
          applicationSeries,
          otpDropoffSeries,
          kioskPerformance,
          adminActivity
        }
      })
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })

  app.get('/api/admin/reports/export.csv', async (req, res) => {
    try {
      const rangeDays = Math.min(90, Math.max(7, parseInteger(req.query.rangeDays, 30)))
      const type = String(req.query.type || 'applications')
      let rows = []
      if (type === 'applications') {
        rows = await db.query(
          `SELECT DATE(applied_at) AS day, COUNT(*) AS applications
           FROM loan_applications
           WHERE applied_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
           GROUP BY DATE(applied_at)
           ORDER BY day ASC`,
          [rangeDays]
        )
      } else if (type === 'otp-dropoff') {
        rows = await db.query(
          `SELECT DATE(o.created_at) AS day, COUNT(DISTINCT o.mobile_number) AS otp_dropoff
           FROM otps o
           LEFT JOIN users u ON u.mobile_number = o.mobile_number
           WHERE o.created_at >= DATE_SUB(NOW(), INTERVAL ? DAY) AND u.id IS NULL
           GROUP BY DATE(o.created_at)
           ORDER BY day ASC`,
          [rangeDays]
        )
      } else if (type === 'kiosk') {
        rows = await db.query(
          `SELECT k.kiosk_uuid, k.city, COUNT(la.id) AS applications, COALESCE(SUM(la.loan_amount), 0) AS total_amount
           FROM kiosks k
           LEFT JOIN loan_applications la ON la.initiated_at_kiosk_id = k.id
              AND la.applied_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
           GROUP BY k.id, k.kiosk_uuid, k.city
           ORDER BY applications DESC`,
          [rangeDays]
        )
      } else {
        rows = await db.query(
          `SELECT performed_by, action, COUNT(*) AS count
           FROM admin_audit_logs
           WHERE created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
           GROUP BY performed_by, action
           ORDER BY count DESC`,
          [rangeDays]
        )
      }
      const csv = toCsv(rows)
      res.setHeader('Content-Type', 'text/csv; charset=utf-8')
      res.setHeader('Content-Disposition', `attachment; filename="admin-report-${type}-${Date.now()}.csv"`)
      res.send(csv)
    } catch (err) {
      res.status(500).json({ success: false, error: err.message })
    }
  })
}

module.exports = {
  registerAdminRoutes
}

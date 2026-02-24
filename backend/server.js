const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');
const db = require('./db');
const multer = require('multer');
const path = require('path');
const http = require('http');
const https = require('https');
const { execFile } = require('child_process');
const fs = require('fs');
const PAN_REGEX = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
const PRE_APPROVED_LOAN_AMOUNT = 50000;
const DIGITAP_PAN_URL = process.env.DIGITAP_PAN_URL || 'https://svc.digitap.ai/validation/kyc/v1/pan_details';
const DIGITAP_PAN_AUTHORIZATION = process.env.DIGITAP_PAN_AUTHORIZATION || 'Nzg4NTk1ODY6QmN2cVpFOG9LWU5lNzIyMzNmcjNaZmtwUkJKbGpmSG8=';

// Load env for local dev from root .env, falling back to src/.env.
const envCandidates = [
    path.join(__dirname, '../.env'),
    path.join(__dirname, '../src/.env')
];
for (const envPath of envCandidates) {
    if (fs.existsSync(envPath)) {
        require('dotenv').config({ path: envPath });
        break;
    }
}

// Ensure uploads directory exists - safer for serverless
const uploadDir = process.env.VERCEL ? '/tmp/uploads' : path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) {
    try {
        fs.mkdirSync(uploadDir, { recursive: true });
    } catch (e) {
        console.warn('Could not create uploads directory:', e.message);
    }
}
const app = express();
const port = 5001;

app.use(cors());
app.use(bodyParser.json());
app.use(bodyParser.urlencoded({ extended: true }));

// Serve uploaded files
app.use('/uploads', express.static(uploadDir));
// 1. Root and Health Checks
app.get('/', (req, res) => res.json({ status: 'ok', message: 'Fintech Cloud API' }));

// --- 0. Audit Helper ---
const logAudit = async (performedBy, targetAdmin, action, details) => {
    try {
        await db.execute(
            'INSERT INTO admin_audit_logs (performed_by, target_admin, action, details) VALUES (?, ?, ?, ?)',
            [performedBy, targetAdmin || null, action, JSON.stringify(details || {})]
        );
    } catch (err) {
        console.error('Audit Log Error:', err.message);
    }
};

const normalizePan = (value) => String(value || '').trim().toUpperCase();
const buildVerifiedFullName = (panResult = {}) => {
    const fullName = String(panResult.fullname || '').trim();
    if (fullName) return fullName;
    const parts = [panResult.first_name, panResult.middle_name, panResult.last_name]
        .map((x) => String(x || '').trim())
        .filter(Boolean);
    return parts.length > 0 ? parts.join(' ') : null;
};
const normalizeKioskIdInput = (value) => String(value || '').trim();
const isNumeric = (value) => /^[0-9]+$/.test(String(value || '').trim());

async function resolveKioskId(kioskValue) {
    const raw = normalizeKioskIdInput(kioskValue);
    if (!raw) return null;

    if (isNumeric(raw)) return Number(raw);

    const byUuid = await db.query('SELECT id FROM kiosks WHERE kiosk_uuid = ? LIMIT 1', [raw]);
    if (byUuid.length > 0) return byUuid[0].id;

    return null;
}

async function ensurePanDetailsTable() {
    const sql = `
        CREATE TABLE IF NOT EXISTS pan_details (
            id INT AUTO_INCREMENT PRIMARY KEY,
            user_id INT NULL,
            mobile_number VARCHAR(15) NOT NULL,
            pan VARCHAR(10) NOT NULL,
            pan_type VARCHAR(50) NULL,
            fullname VARCHAR(255) NULL,
            first_name VARCHAR(100) NULL,
            middle_name VARCHAR(100) NULL,
            last_name VARCHAR(100) NULL,
            gender VARCHAR(20) NULL,
            aadhaar_number VARCHAR(50) NULL,
            aadhaar_linked BOOLEAN NULL,
            dob VARCHAR(50) NULL,
            mobile VARCHAR(30) NULL,
            email VARCHAR(255) NULL,
            address_json JSON NULL,
            api_result_code INT NULL,
            request_id VARCHAR(100) NULL,
            client_ref_num VARCHAR(100) NULL,
            response_payload JSON NULL,
            verified_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_pan_details_mobile (mobile_number),
            INDEX idx_pan_details_pan (pan)
        )
    `;
    await db.execute(sql);
}

async function verifyPanWithDigitap(pan, mobile) {
    const clientRefNum = `${mobile || 'client'}-${Date.now()}`;
    const response = await fetch(DIGITAP_PAN_URL, {
        method: 'POST',
        headers: {
            Authorization: DIGITAP_PAN_AUTHORIZATION,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({
            client_ref_num: clientRefNum,
            pan
        })
    });

    const responseJson = await response.json();
    const apiPan = normalizePan(responseJson?.result?.pan);
    const isValid =
        response.ok &&
        Number(responseJson?.http_response_code) === 200 &&
        Number(responseJson?.result_code) === 101 &&
        !!responseJson?.result &&
        apiPan === pan;

    return {
        isValid,
        responseJson,
        clientRefNum
    };
}

ensurePanDetailsTable().catch((err) => {
    console.error('PAN Details Table Init Error:', err.message);
});

// --- 1. Admin & Kiosk Setup Routes ---

// Admin Login: Step 1 (Credentials)
app.post('/api/admin/login', async (req, res) => {
    const { username, password } = req.body;
    console.log(`Admin Login Attempt: user=${username}, pass=${password}`);
    try {
        const results = await db.query('SELECT * FROM admins WHERE username = ? AND password_hash = ?', [username, password]);
        if (results.length > 0) {
            // Check if account is active
            if (results[0].is_active === 0) {
                console.warn(`Admin Login Blocked: ${username} (Account Inactive)`);
                return res.status(403).json({ success: false, message: 'Your account is inactive. Please contact Super Admin.' });
            }

            // Check if account has expired
            if (results[0].expires_at && new Date(results[0].expires_at) < new Date()) {
                console.warn(`Admin Login Blocked: ${username} (Account Expired)`);
                return res.status(403).json({ success: false, message: 'Your account has expired. Please contact Super Admin.' });
            }

            console.log(`Admin Login Success: ${username} (Role: ${results[0].role})`);
            res.json({
                success: true,
                message: 'Credentials verified',
                mobile: results[0].mobile_number,
                role: results[0].role,
                username: results[0].username,
                permissions: results[0].permissions
            });
        } else {
            console.warn(`Admin Login Invalid: ${username}`);
            res.status(401).json({ success: false, message: 'Invalid credentials' });
        }
    } catch (err) {
        console.error(`Admin Login DB Error:`, err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// Create New Admin (Restricted Endpoint)
app.post('/api/admin/create', async (req, res) => {
    const { username, password, mobile, role, expires_at, performedBy } = req.body;
    try {
        const sql = `INSERT INTO admins (username, password_hash, mobile_number, role, expires_at) VALUES (?, ?, ?, ?, ?)`;
        await db.execute(sql, [username, password, mobile, role || 'VIEW_ONLY', expires_at || null]);

        await logAudit(performedBy || 'System', username, 'CREATE_ADMIN', { role, mobile });

        res.json({ success: true, message: 'Admin created successfully' });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// 4. Unified Admin Profile Update (role + permissions + expiry in one save)
app.post('/api/admin/update-profile', async (req, res) => {
    const { id, role, permissions, expires_at, performedBy } = req.body;
    try {
        const check = await db.query('SELECT username FROM admins WHERE id = ?', [id]);
        if (!check[0]) return res.status(404).json({ success: false, message: 'Admin not found' });
        await db.execute(
            'UPDATE admins SET role = ?, permissions = ?, expires_at = ? WHERE id = ?',
            [role, JSON.stringify(permissions), expires_at || null, id]
        );
        await logAudit(performedBy || 'System', check[0].username, 'UPDATE_PROFILE', { role, permissions, expires_at });
        res.json({ success: true, message: 'Profile saved successfully' });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// 4c. Toggle Admin Status (Super Admin only)
app.post('/api/admin/toggle-status', async (req, res) => {
    const { id, is_active, performedBy } = req.body;
    try {
        const check = await db.query('SELECT username FROM admins WHERE id = ?', [id]);
        await db.execute('UPDATE admins SET is_active = ? WHERE id = ?', [is_active ? 1 : 0, id]);
        await logAudit(performedBy || 'System', check[0]?.username, is_active ? 'ACTIVATE_ACCOUNT' : 'DEACTIVATE_ACCOUNT', {});
        res.json({ success: true, message: `Status updated to ${is_active ? 'Active' : 'Inactive'}` });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// 4d. Reset Admin Password (Super Admin only)
app.post('/api/admin/reset-password', async (req, res) => {
    const { id, password, performedBy } = req.body;
    try {
        const check = await db.query('SELECT username FROM admins WHERE id = ?', [id]);
        await db.execute('UPDATE admins SET password_hash = ? WHERE id = ?', [password, id]);
        await logAudit(performedBy || 'System', check[0]?.username, 'RESET_PASSWORD', {});
        res.json({ success: true, message: 'Password reset successfully' });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// 4e. Delete Admin Account (Super Admin only)
app.post('/api/admin/delete', async (req, res) => {
    const { id, performedBy } = req.body;
    try {
        const check = await db.query('SELECT username FROM admins WHERE id = ?', [id]);
        if (!check[0]) return res.status(404).json({ success: false, message: 'Admin not found' });

        if (check[0].username === 'superadmin') {
            return res.status(403).json({ success: false, message: 'Cannot delete the primary superadmin account' });
        }

        await db.execute('DELETE FROM admins WHERE id = ?', [id]);

        await logAudit(performedBy || 'System', check[0].username, 'DELETE_ADMIN', {});

        res.json({ success: true, message: 'Account deleted successfully' });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// 5. Fetch OTP Leads (Mobile entered but not registered)
app.get('/api/admin/otp-leads', async (req, res) => {
    try {
        const sql = `
            SELECT o.mobile_number, MAX(o.created_at) as last_otp_at, COUNT(o.id) as otp_count
            FROM otps o
            LEFT JOIN users u ON o.mobile_number = u.mobile_number
            WHERE u.id IS NULL
            GROUP BY o.mobile_number
            ORDER BY last_otp_at DESC
        `;
        const results = await db.query(sql);
        res.json({ success: true, leads: results });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// 6. Fetch All Admin Users
app.get('/api/admin/admins', async (req, res) => {
    try {
        const results = await db.query('SELECT id, username, mobile_number, role, permissions, is_active, expires_at, created_at FROM admins');
        res.json({ success: true, admins: results });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// 7. Fetch Audit Logs
app.get('/api/admin/audit-logs', async (req, res) => {
    try {
        const results = await db.query('SELECT * FROM admin_audit_logs ORDER BY created_at DESC LIMIT 200');
        res.json({ success: true, logs: results });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// Admin OTP: Step 2 (Register/Update Kiosk)
app.post('/api/kiosk/setup', async (req, res) => {
    const { kioskId, city, state, landmark, coordinates, mobile, otp } = req.body;
    console.log(`Kiosk Setup Attempt: kioskId=${kioskId}, mobile=${mobile}, otp=${otp}`);
    try {
        // Verify OTP first
        const otpCheck = await db.query('SELECT * FROM otps WHERE mobile_number = ? AND otp_code = ? AND is_used = FALSE AND expires_at > NOW() ORDER BY created_at DESC LIMIT 1', [mobile, otp]);

        if (otpCheck.length === 0) {
            console.warn(`Kiosk Setup Invalid OTP/Mobile: mobile=${mobile}, otp=${otp}`);
            return res.status(401).json({ success: false, message: 'Invalid or expired OTP' });
        }

        // Mark OTP as used
        await db.execute('UPDATE otps SET is_used = TRUE WHERE id = ?', [otpCheck[0].id]);
        console.log(`OTP Verified for Kiosk Setup: ${mobile}`);

        // Upsert Kiosk Info
        const sql = `INSERT INTO kiosks (kiosk_uuid, location_name, city, state, landmark, coordinates) 
                     VALUES (?, ?, ?, ?, ?, ?) 
                     ON DUPLICATE KEY UPDATE city=?, state=?, landmark=?, coordinates=?, location_name=?`;

        const locName = `${landmark}, ${city}`;
        await db.execute(sql, [kioskId, locName, city, state, landmark, coordinates, city, state, landmark, coordinates, locName]);
        console.log(`Kiosk Registered/Updated Success: ${kioskId}`);

        res.json({ success: true, message: 'Kiosk setup successfully' });
    } catch (err) {
        console.error(`Kiosk Setup Error:`, err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// --- Admin Dashboard API Routes ---

// 1. Overview Statistics
app.get('/api/admin/stats', async (req, res) => {
    try {
        const usersCount = await db.query('SELECT COUNT(*) as total FROM users');
        const leadsCount = await db.query('SELECT COUNT(*) as total FROM leads');
        const kiosksCount = await db.query('SELECT COUNT(*) as total FROM kiosks');
        const appsCount = await db.query('SELECT COUNT(*) as total FROM loan_applications');
        const pendingCount = await db.query("SELECT COUNT(*) as total FROM loan_applications WHERE application_status = 'PENDING'");

        res.json({
            success: true,
            stats: {
                totalUsers: usersCount[0]?.total || 0,
                totalLeads: leadsCount[0]?.total || 0,
                totalKiosks: kiosksCount[0]?.total || 0,
                totalApplications: appsCount[0]?.total || 0,
                pendingApplications: pendingCount[0]?.total || 0
            }
        });
    } catch (err) {
        console.error('Stats fetch error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// 2. Fetch All Clients (Users joined with Leads)
app.get('/api/admin/clients', async (req, res) => {
    try {
        const sql = `
            SELECT u.*, l.pan_number, k.location_name as kiosk_name
            FROM users u
            LEFT JOIN leads l ON u.mobile_number = l.mobile_number
            LEFT JOIN kiosks k ON u.registered_at_kiosk_id = k.id
            ORDER BY u.created_at DESC
        `;
        const results = await db.query(sql);
        res.json({ success: true, clients: results });
    } catch (err) {
        console.error('Clients fetch error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// 3. Fetch All Kiosks
app.get('/api/admin/kiosks', async (req, res) => {
    try {
        const results = await db.query('SELECT * FROM kiosks ORDER BY installed_at DESC');
        res.json({ success: true, kiosks: results });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// 4. Fetch All Loan Applications
app.get('/api/admin/applications', async (req, res) => {
    try {
        const sql = `
            SELECT la.*, u.full_name, u.mobile_number 
            FROM loan_applications la 
            LEFT JOIN users u ON la.user_id = u.id 
            ORDER BY la.applied_at DESC
        `;
        const results = await db.query(sql);
        res.json({ success: true, applications: results });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/health', async (req, res) => {
    try {
        await db.query('SELECT 1 AS ok');
        res.json({ backend: 'ok', db: 'ok', status: 'ok', database: process.env.DB_NAME || 'livekiosk' });
    } catch (err) {
        res.status(500).json({ backend: 'ok', db: 'error', status: 'error', error: err.message });
    }
});

const { S3Client } = require('@aws-sdk/client-s3');
const multerS3 = require('multer-s3');

const isVercelRuntime = Boolean(process.env.VERCEL);
const hasS3Bucket = Boolean(process.env.AWS_S3_BUCKET);
const hasStaticAwsCreds = Boolean(process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY);
// Vercel serverless does not provide instance-role credentials, so static keys are required there.
const s3Enabled = hasS3Bucket && (hasStaticAwsCreds || !isVercelRuntime);
let s3 = null;

if (s3Enabled) {
    const s3Config = {
        region: process.env.AWS_REGION || 'ap-south-1'
    };
    if (process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY) {
        s3Config.credentials = {
            accessKeyId: process.env.AWS_ACCESS_KEY_ID,
            secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY
        };
    }
    s3 = new S3Client(s3Config);
} else {
    if (hasS3Bucket && isVercelRuntime && !hasStaticAwsCreds) {
        console.warn('S3 bucket is set but AWS keys are missing on Vercel. Falling back to ephemeral local storage.');
    } else {
        console.warn('AWS_S3_BUCKET is not set. File uploads will use local storage.');
    }
}

// Configure Multer for S3 uploads
const localStorage = multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadDir),
    filename: (_req, file, cb) => {
        const safeName = (file.originalname || 'upload.png').replace(/[^a-zA-Z0-9._-]/g, '_');
        cb(null, `${Date.now()}-${safeName}`);
    }
});

const uploadStorage = s3Enabled ? multerS3({
    s3: s3,
    bucket: process.env.AWS_S3_BUCKET,
    metadata: function (req, file, cb) {
        cb(null, { fieldName: file.fieldname });
    },
    key: function (req, file, cb) {
        // NOTE: Frontend must append mobile and documentType BEFORE the file in FormData
        const mobile = req.body.mobile || 'anonymous';
        const docType = req.body.documentType || 'general';
        const fileName = `${Date.now()}-${file.originalname || 'upload.png'}`;
        cb(null, `users/${mobile}/${docType}/${fileName}`);
    }
}) : localStorage;

const upload = multer({
    storage: uploadStorage
});


const SMS_TIMEOUT_MS = Number(process.env.SMS_TIMEOUT_MS || 25000);

function sendSmsRequest(url) {
    const client = url.startsWith('https') ? https : http;
    return new Promise((resolve, reject) => {
        const req = client.get(url, (response) => {
            let body = '';
            response.on('data', (chunk) => {
                body += chunk;
            });
            response.on('end', () => {
                resolve({
                    statusCode: response.statusCode || 0,
                    body
                });
            });
        });

        req.setTimeout(SMS_TIMEOUT_MS, () => {
            req.destroy(new Error('SMS provider request timed out'));
        });
        req.on('error', reject);
    });
}

function sendSmsViaCurl(url) {
    return new Promise((resolve, reject) => {
        execFile('curl', [
            '-sS',
            '--retry', '2',
            '--retry-delay', '1',
            '--retry-all-errors',
            '--connect-timeout', '8',
            '--max-time', String(Math.ceil(SMS_TIMEOUT_MS / 1000)),
            url
        ], (error, stdout, stderr) => {
            if (error) {
                return reject(new Error(stderr || error.message || 'curl SMS request failed'));
            }

            resolve({
                statusCode: 200,
                body: stdout || ''
            });
        });
    });
}

// Health endpoint already handled above

// 0. Record Lead (Partial Capture)
app.post('/api/record-lead', async (req, res) => {
    const { mobile, pan, kioskId } = req.body;
    if (!mobile) return res.status(400).json({ error: 'Mobile is required' });

    try {
        // Upsert logic: If mobile exists, update PAN, else insert
        const sql = `INSERT INTO leads (mobile_number, pan_number, kiosk_id) 
                     VALUES (?, ?, ?) 
                     ON DUPLICATE KEY UPDATE pan_number = VALUES(pan_number), updated_at = CURRENT_TIMESTAMP`;
        await db.execute(sql, [mobile, pan || null, kioskId || null]);
        res.json({ success: true, message: 'Lead recorded' });
    } catch (err) {
        console.error('Lead recording error:', err.message);
        res.status(500).json({ error: err.message });
    }
});


// 4. Get User Data Route
app.get('/api/user-data', async (req, res) => {
    const { mobile } = req.query;
    if (!mobile) return res.status(400).json({ message: 'Mobile is required' });

    try {
        const results = await db.query(`SELECT * FROM users WHERE mobile_number = ?`, [mobile]);
        if (results.length > 0) {
            const user = results[0];
            const panRows = await db.query(
                `SELECT aadhaar_number, address_json 
                 FROM pan_details 
                 WHERE user_id = ? OR mobile_number = ? 
                 ORDER BY verified_at DESC, id DESC 
                 LIMIT 1`,
                [user.id, mobile]
            );

            let aadhaarLast4 = null;
            let panAddress = null;
            if (panRows.length > 0) {
                const aadhaarNumber = String(panRows[0].aadhaar_number || '').replace(/\D/g, '');
                aadhaarLast4 = aadhaarNumber.length >= 4 ? aadhaarNumber.slice(-4) : null;

                let addressObj = {};
                try {
                    if (panRows[0].address_json) {
                        addressObj = typeof panRows[0].address_json === 'string'
                            ? JSON.parse(panRows[0].address_json)
                            : panRows[0].address_json;
                    }
                } catch (_e) {
                    addressObj = {};
                }
                const addressParts = [
                    addressObj.building_name,
                    addressObj.locality,
                    addressObj.street_name,
                    addressObj.city,
                    addressObj.state,
                    addressObj.pincode,
                    addressObj.country
                ].map((x) => String(x || '').trim()).filter(Boolean);
                panAddress = addressParts.length ? addressParts.join(', ') : null;
            }

            res.json({
                success: true,
                user: {
                    ...user,
                    aadhaar_last4: aadhaarLast4,
                    pan_address: panAddress
                }
            });
        } else {
            res.status(404).json({ success: false, message: 'User not found' });
        }
    } catch (error) {
        res.status(500).json({ success: false, error: 'Database error', details: error.message });
    }
});

// 1. Signup Route
app.post('/api/signup', async (req, res) => {
    const { name, mobile, email, panNumber, kioskId, location } = req.body;
    try {
        const resolvedKioskId = await resolveKioskId(kioskId);
        const sql = `INSERT INTO users (full_name, mobile_number, email, pan_number, registered_at_kiosk_id, registration_location) VALUES (?, ?, ?, ?, ?, ?)`;
        const result = await db.execute(sql, [name, mobile, email, panNumber, resolvedKioskId, location]);
        res.status(201).json({ message: 'User registered successfully', userId: result.insertId });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 2. Send OTP Route
app.post('/api/send-otp', async (req, res) => {
    const { mobile } = req.body;
    if (!mobile || mobile.length !== 10) {
        return res.status(400).json({ message: 'Invalid mobile number' });
    }

    const otp = Math.floor(1000 + Math.random() * 9000).toString();

    try {
        // Store OTP in database with 10-minute expiry
        const sqlInsert = `INSERT INTO otps (mobile_number, otp_code, expires_at) VALUES (?, ?, DATE_ADD(NOW(), INTERVAL 10 MINUTE))`;
        await db.execute(sqlInsert, [mobile, otp]);

        const user = process.env.SMS_USER || 'namanfinlenet';
        const authkey = process.env.SMS_AUTH_KEY || '921qXFE2k8z';
        const sender = process.env.SMS_SENDER_ID || 'ZEPTFI';
        const entityid = process.env.SMS_ENTITY_ID || '1201159134511282286';
        const templateid = process.env.SMS_TEMPLATE_ID || '1707176260792756276';
        const allowMockOtp = process.env.ALLOW_MOCK_OTP === 'true' || true;

        const text = `Dear customer, ${otp} is the OTP for your login at Zepto Finance. If you have not requested this, please contact us at info@zeptofinance.com`;
        const recipient = `91${mobile}`;
        const query = `user=${user}&authkey=${authkey}&sender=${sender}&mobile=${recipient}&text=${encodeURIComponent(text)}&entityid=${entityid}&templateid=${templateid}&rpt=1`;

        const urls = [
            `https://nimbusit.net/api/pushsms?${query}`,
            `http://nimbusit.net/api/pushsms?${query}`
        ];

        let sent = false;
        let lastError = null;

        for (const url of urls) {
            try {
                const response = await sendSmsRequest(url);
                if (response.body.includes('OK') || response.body.includes('100') || response.body.includes('SUBMITTED')) {
                    sent = true;
                    break;
                }
            } catch (smsErr) {
                lastError = smsErr;
            }
        }

        if (sent) {
            return res.json({ success: true, message: 'OTP sent successfully' });
        } else {
            throw lastError || new Error('SMS Request Failed');
        }
    } catch (error) {
        console.error('OTP Send Error:', error.message);
        if (process.env.ALLOW_MOCK_OTP === 'true' || !process.env.VERCEL) {
            return res.json({
                success: false,
                message: 'SMS service unavailable. Using test OTP.',
                devOtp: otp,
                error: error.message
            });
        }
        res.status(500).json({ success: false, message: 'Failed to send OTP', error: error.message });
    }
});

// 3. Login Route (OTP Verification)
app.post('/api/login', async (req, res) => {
    const { mobile, otp } = req.body;
    if (!mobile || !otp) return res.status(400).json({ message: 'Mobile and OTP are required' });

    try {
        const sqlSearch = `SELECT * FROM otps WHERE mobile_number = ? AND otp_code = ? AND is_used = FALSE AND expires_at > NOW() ORDER BY created_at DESC LIMIT 1`;
        const results = await db.query(sqlSearch, [mobile, otp]);

        if (results.length === 0) {
            return res.status(401).json({ success: false, message: 'Invalid or expired OTP' });
        }

        // Mark OTP as used
        await db.execute('UPDATE otps SET is_used = TRUE WHERE id = ?', [results[0].id]);

        const userResults = await db.query(`SELECT * FROM users WHERE mobile_number = ?`, [mobile]);
        const panNumber = req.body.pan ? normalizePan(req.body.pan) : null;
        const location = req.body.location || null;
        let panVerification = null;

        if (panNumber) {
            if (!PAN_REGEX.test(panNumber)) {
                return res.status(400).json({ success: false, message: 'Invalid PAN format' });
            }
            panVerification = await verifyPanWithDigitap(panNumber, mobile);
            if (!panVerification.isValid) {
                return res.status(400).json({
                    success: false,
                    message: 'PAN verification failed. Please enter a valid PAN.',
                    panCheck: panVerification.responseJson || null
                });
            }
        }

        const verifiedName = buildVerifiedFullName(panVerification?.responseJson?.result);

        if (userResults.length > 0) {
            // Existing User: Update PAN and Location if provided
            const updateFields = [];
            const updateValues = [];
            if (panNumber) { updateFields.push('pan_number = ?'); updateValues.push(panNumber); }
            if (location) { updateFields.push('registration_location = ?'); updateValues.push(location); }
            if (verifiedName) { updateFields.push('full_name = ?'); updateValues.push(verifiedName); }

            if (updateFields.length > 0) {
                updateValues.push(userResults[0].id);
                await db.execute(`UPDATE users SET ${updateFields.join(', ')} WHERE id = ?`, updateValues);
            }

            if (panVerification) {
                const panResult = panVerification.responseJson.result || {};
                await db.execute(
                    `INSERT INTO pan_details 
                    (user_id, mobile_number, pan, pan_type, fullname, first_name, middle_name, last_name, gender, aadhaar_number, aadhaar_linked, dob, mobile, email, address_json, api_result_code, request_id, client_ref_num, response_payload)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [
                        userResults[0].id,
                        mobile,
                        panNumber,
                        panResult.pan_type || null,
                        panResult.fullname || null,
                        panResult.first_name || null,
                        panResult.middle_name || null,
                        panResult.last_name || null,
                        panResult.gender || null,
                        panResult.aadhaar_number || null,
                        typeof panResult.aadhaar_linked === 'boolean' ? panResult.aadhaar_linked : null,
                        panResult.dob || null,
                        panResult.mobile || null,
                        panResult.email || null,
                        JSON.stringify(panResult.address || {}),
                        panVerification.responseJson.result_code || null,
                        panVerification.responseJson.request_id || null,
                        panVerification.responseJson.client_ref_num || panVerification.clientRefNum,
                        JSON.stringify(panVerification.responseJson)
                    ]
                );
            }

            const updatedUser = {
                ...userResults[0],
                full_name: verifiedName || userResults[0].full_name,
                pan_number: panNumber || userResults[0].pan_number,
                loan_target: PRE_APPROVED_LOAN_AMOUNT
            };

            res.json({
                success: true,
                message: `Congratulations ${updatedUser.full_name}, you are eligible for ₹${PRE_APPROVED_LOAN_AMOUNT.toLocaleString('en-IN')} pre-approved loan`,
                user: updatedUser,
                offeredAmount: PRE_APPROVED_LOAN_AMOUNT,
                isNewUser: false
            });
        } else {
            // New User: Create them instantly so they have an ID
            const leadResults = await db.query(`SELECT * FROM leads WHERE mobile_number = ?`, [mobile]);
            const fullName = verifiedName || ((leadResults.length > 0 && leadResults[0].full_name) ? leadResults[0].full_name : 'New User');

            const resolvedKioskId = await resolveKioskId(process.env.REACT_APP_KIOSK_ID || req.body.kioskId || null);
            const insertSql = `INSERT INTO users (full_name, mobile_number, pan_number, registered_at_kiosk_id, registration_location) VALUES (?, ?, ?, ?, ?)`;
            const insertResult = await db.execute(insertSql, [fullName, mobile, panNumber, resolvedKioskId, location]);

            if (panVerification) {
                const panResult = panVerification.responseJson.result || {};
                await db.execute(
                    `INSERT INTO pan_details 
                    (user_id, mobile_number, pan, pan_type, fullname, first_name, middle_name, last_name, gender, aadhaar_number, aadhaar_linked, dob, mobile, email, address_json, api_result_code, request_id, client_ref_num, response_payload)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [
                        insertResult.insertId,
                        mobile,
                        panNumber,
                        panResult.pan_type || null,
                        panResult.fullname || null,
                        panResult.first_name || null,
                        panResult.middle_name || null,
                        panResult.last_name || null,
                        panResult.gender || null,
                        panResult.aadhaar_number || null,
                        typeof panResult.aadhaar_linked === 'boolean' ? panResult.aadhaar_linked : null,
                        panResult.dob || null,
                        panResult.mobile || null,
                        panResult.email || null,
                        JSON.stringify(panResult.address || {}),
                        panVerification.responseJson.result_code || null,
                        panVerification.responseJson.request_id || null,
                        panVerification.responseJson.client_ref_num || panVerification.clientRefNum,
                        JSON.stringify(panVerification.responseJson)
                    ]
                );
            }

            const newUser = {
                id: insertResult.insertId,
                full_name: fullName,
                mobile_number: mobile,
                profile_pic_url: null,
                pan_number: panNumber,
                loan_target: PRE_APPROVED_LOAN_AMOUNT
            };

            res.json({
                success: true,
                message: `Congratulations ${fullName}, you are eligible for ₹${PRE_APPROVED_LOAN_AMOUNT.toLocaleString('en-IN')} pre-approved loan`,
                user: newUser,
                offeredAmount: PRE_APPROVED_LOAN_AMOUNT,
                isNewUser: true
            });
        }

    } catch (error) {
        res.status(500).json({ success: false, error: 'Database error', details: error.message });
    }
});

// 4. Check Eligibility Route
app.post('/api/check-eligibility', async (req, res) => {
    const { userId, aadhaar, pan, mobile } = req.body;
    try {
        const cibilScore = Math.floor(Math.random() * (900 - 600) + 600);
        const isEligible = cibilScore > 700;

        const sql = `INSERT INTO eligibility_checks (user_id, aadhaar_number, pan_number, cibil_score, is_eligible) VALUES (?, ?, ?, ?, ?)`;
        const result = await db.execute(sql, [userId, aadhaar, pan, cibilScore, isEligible]);

        res.json({
            success: true,
            message: 'Eligibility checked',
            cibil: cibilScore,
            isEligible,
            checkId: result.insertId
        });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// 5. Apply Loan Route
app.post('/api/apply-loan', async (req, res) => {
    const { userId, kioskId, amount, interest, tenure, bankName } = req.body;
    try {
        const resolvedKioskId = await resolveKioskId(kioskId);
        const sql = `INSERT INTO loan_applications (user_id, initiated_at_kiosk_id, loan_amount, interest_rate, tenure_months, bank_name) VALUES (?, ?, ?, ?, ?, ?)`;
        const result = await db.execute(sql, [userId, resolvedKioskId, amount, interest, tenure, bankName]);
        res.status(201).json({ success: true, message: 'Loan application submitted', applicationId: result.insertId });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// 6. Proxy S3 Images (Fixes 403 Forbidden on direct S3 links)
app.get('/api/view-image', async (req, res) => {
    if (!s3Enabled || !s3) {
        return res.status(503).send('S3 is not configured');
    }
    const { key } = req.query;
    if (!key) return res.status(400).send('Key is required');

    try {
        const { GetObjectCommand } = require('@aws-sdk/client-s3');
        const command = new GetObjectCommand({
            Bucket: process.env.AWS_S3_BUCKET,
            Key: key
        });
        const response = await s3.send(command);
        res.setHeader('Content-Type', response.ContentType || 'image/png');
        response.Body.pipe(res);
    } catch (err) {
        console.error('S3 Proxy Error:', err.message);
        res.status(404).send('Image not found');
    }
});

// Local upload file proxy (works with /api rewrite on Vercel).
app.get('/api/uploads/:filename', (req, res) => {
    const safeName = path.basename(req.params.filename || '');
    if (!safeName) return res.status(400).send('Filename is required');
    res.sendFile(path.join(uploadDir, safeName), (err) => {
        if (err) {
            console.error('Local Upload Read Error:', err.message);
            if (!res.headersSent) res.status(404).send('File not found');
        }
    });
});

// 7. Upload Document Route (Salary Slips, Photos)
app.post('/api/upload-document', upload.single('document'), async (req, res) => {
    const { applicationId, documentType, userId } = req.body;
    try {
        if (!req.file) throw new Error('No file uploaded');

        // Use the proxy URL instead of a direct S3 link to avoid 403 Forbidden
        const baseUrl = process.env.VERCEL ? '' : `http://localhost:${port}`;
        const filePath = s3Enabled
            ? `${baseUrl}/api/view-image?key=${encodeURIComponent(req.file.key)}`
            : `${baseUrl}/api/uploads/${encodeURIComponent(req.file.filename)}`;

        // 1. Record in documents table
        let documentId = null;
        if (applicationId && applicationId !== 'null') {
            const sql = `INSERT INTO documents (application_id, document_type, file_path) VALUES (?, ?, ?)`;
            const result = await db.execute(sql, [applicationId, documentType, filePath]);
            documentId = result.insertId;
        }

        // 2. If LIVE_PHOTO, update user profile pic
        if (documentType === 'LIVE_PHOTO' && userId) {
            await db.execute('UPDATE users SET profile_pic_url = ? WHERE id = ?', [filePath, userId]);
        }

        res.status(201).json({
            success: true,
            message: documentType === 'LIVE_PHOTO'
                ? 'Profile picture updated'
                : (s3Enabled ? 'Document uploaded to cloud' : 'Document uploaded to local storage'),
            documentId,
            url: filePath
        });
    } catch (error) {
        console.error('Upload Error:', error.message);
        res.status(500).json({ success: false, error: error.message });
    }
});


// Global Error Handler
app.use((err, req, res, next) => {
    console.error('SERVER FATAL ERROR:', err.stack);
    res.status(500).json({
        success: false,
        message: 'A critical server error occurred',
        error: err.message
    });
});

if (!process.env.VERCEL) {
    app.listen(port, () => {
        console.log(`Server running on port ${port}`);
    });
}

module.exports = app;

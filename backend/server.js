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

// Only try to load .env if it actually exists (local dev)
const envPath = path.join(__dirname, '../.env');
if (fs.existsSync(envPath)) {
    require('dotenv').config({ path: envPath });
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

// Initialize S3 Client
const s3 = new S3Client({
    region: process.env.AWS_REGION || 'ap-south-1',
    credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID,
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY
    }
});

// Configure Multer for S3 uploads
const upload = multer({
    storage: multerS3({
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

    })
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


// 1. Signup Route
app.post('/api/signup', (req, res) => {
    const { name, mobile, email, password, kioskId } = req.body;
    // kioskId is optional
    const sql = `INSERT INTO users (full_name, mobile_number, email, password_hash, registered_at_kiosk_id) VALUES (?, ?, ?, ?, ?)`;
    db.query(sql, [name, mobile, email, password, kioskId], (err, result) => {
        if (err) return res.status(500).json({ error: err.message });
        res.status(201).json({ message: 'User registered successfully', userId: result.insertId });
    });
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
        if (userResults.length > 0) {
            res.json({ success: true, message: 'Login successful', user: userResults[0], isNewUser: false });
        } else {
            // New User: Create them instantly so they have an ID
            // Check if we have lead info for them (name/pan)
            const leadResults = await db.query(`SELECT * FROM leads WHERE mobile_number = ?`, [mobile]);
            const fullName = (leadResults.length > 0 && leadResults[0].full_name) ? leadResults[0].full_name : 'New User';

            const insertSql = `INSERT INTO users (full_name, mobile_number, registered_at_kiosk_id) VALUES (?, ?, ?)`;
            const insertResult = await db.execute(insertSql, [fullName, mobile, process.env.REACT_APP_KIOSK_ID || null]);

            const newUser = {
                id: insertResult.insertId,
                full_name: fullName,
                mobile_number: mobile,
                profile_pic_url: null
            };

            res.json({
                success: true,
                message: 'Mobile verified and account created',
                user: newUser,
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
        const sql = `INSERT INTO loan_applications (user_id, initiated_at_kiosk_id, loan_amount, interest_rate, tenure_months, bank_name) VALUES (?, ?, ?, ?, ?, ?)`;
        const result = await db.execute(sql, [userId, kioskId, amount, interest, tenure, bankName]);
        res.status(201).json({ success: true, message: 'Loan application submitted', applicationId: result.insertId });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// 6. Upload Document Route (Salary Slips, Photos)
app.post('/api/upload-document', upload.single('document'), async (req, res) => {
    const { applicationId, documentType, userId } = req.body;
    try {
        if (!req.file) throw new Error('No file uploaded');
        const filePath = req.file.location; // S3 storage returns URL in location

        // 1. Record in documents table (if applicationId exists - might be null during early signup)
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
            message: documentType === 'LIVE_PHOTO' ? 'Profile picture updated' : 'Document uploaded to cloud',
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

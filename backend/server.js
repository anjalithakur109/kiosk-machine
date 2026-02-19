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

app.get('/api/health', (req, res) => {
    db.query('SELECT 1 AS ok', (err) => {
        if (err) return res.status(500).json({ status: 'error', database: 'disconnected', error: err.message });
        res.json({ status: 'ok', database: 'connected' });
    });
});

// Configure Multer for file uploads
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        cb(null, uploadDir);
    },
    filename: (req, file, cb) => {
        cb(null, Date.now() + '-' + file.originalname);
    }
});
const upload = multer({ storage: storage });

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

    // Store OTP in database with 10-minute expiry
    const sqlInsert = `INSERT INTO otps (mobile_number, otp_code, expires_at) VALUES (?, ?, DATE_ADD(NOW(), INTERVAL 10 MINUTE))`;
    db.query(sqlInsert, [mobile, otp], async (err) => {
        if (err) {
            console.error('Database error storing OTP:', err);
            return res.status(500).json({
                message: 'Database error storing OTP',
                error: err.message,
                sql: sqlInsert
            });
        }

        const user = process.env.SMS_USER || 'namanfinlenet';
        const authkey = process.env.SMS_AUTH_KEY || '921qXFE2k8z';
        const sender = process.env.SMS_SENDER_ID || 'ZEPTFI';
        const entityid = process.env.SMS_ENTITY_ID || '1201159134511282286';
        const templateid = process.env.SMS_TEMPLATE_ID || '1707176260792756276';
        const allowMockOtp = process.env.ALLOW_MOCK_OTP
            ? process.env.ALLOW_MOCK_OTP === 'true'
            : true;

        // The text must match the approved template exactly
        const text = `Dear customer, ${otp} is the OTP for your login at Zepto Finance. If you have not requested this, please contact us at info@zeptofinance.com`;

        const recipient = mobile.length === 10 ? `91${mobile}` : mobile;
        const query = `user=${user}&authkey=${authkey}&password=${authkey}&sender=${sender}&sid=${sender}&mobile=${recipient}&msisdn=${recipient}&text=${encodeURIComponent(text)}&entityid=${entityid}&pe_id=${entityid}&templateid=${templateid}&template_id=${templateid}&rpt=1`;

        const urls = [
            `https://nimbusit.net/api/pushsms?${query}`,
            `http://nimbusit.net/api/pushsms?${query}`,
            `http://api.nimbusit.net/api/pushsms?${query}`,
            `http://nimbusit.info/api/pushsms?${query}`
        ];

        try {
            let sent = false;
            let lastError = null;

            for (const url of urls) {
                try {
                    let response = await sendSmsRequest(url);
                    // Curl fallback removed for Vercel stability

                    console.log(`SMS API Response for ${mobile} on ${url.split('?')[0]}:`, response.body);

                    try {
                        const jsonResp = JSON.parse(response.body);
                        if (jsonResp.STATUS === 'ERROR' || jsonResp.status === 'error' || jsonResp.RESPONSE?.CODE === '700') {
                            throw new Error(jsonResp.RESPONSE?.INFO || jsonResp.message || 'SMS Provider Error');
                        }
                    } catch (e) {
                        if (e.message.includes('SMS Provider Error') || e.message.includes('FOUND')) throw e;
                        if (response.body.toLowerCase().includes('error') || response.body.toLowerCase().includes('fail')) {
                            throw new Error(`SMS Provider error in body: ${response.body}`);
                        }
                    }

                    if (response.statusCode >= 400) throw new Error(`SMS provider returned ${response.statusCode}`);
                    sent = true;
                    break;
                } catch (requestError) {
                    lastError = requestError;
                    console.error(`SMS failed on ${url.split('?')[0]}:`, requestError.message);
                }
            }

            if (!sent) throw lastError || new Error('SMS request could not be completed on any endpoint');
            return res.json({ success: true, message: 'OTP sent successfully' });
        } catch (error) {
            console.error('Final SMS Error:', error.message);
            if (allowMockOtp) {
                console.warn(`Using mock OTP for ${mobile} because SMS delivery failed: ${error.message}`);
                return res.json({
                    success: false,
                    message: 'SMS service temporarily unavailable. Using test OTP.',
                    devOtp: otp,
                    error: error.message
                });
            }
            return res.status(500).json({
                success: false,
                message: 'Failed to send OTP. Please try again.',
                error: error.message
            });
        }
    });
});

// 3. Login Route (OTP Verification)
app.post('/api/login', (req, res) => {
    const { mobile, otp } = req.body;
    console.log(`Login attempt for ${mobile} with OTP: ${otp}`);

    if (!mobile || !otp) {
        return res.status(400).json({ message: 'Mobile and OTP are required' });
    }

    // Verify OTP from database
    const sqlSearch = `SELECT * FROM otps WHERE mobile_number = ? AND otp_code = ? AND is_used = FALSE AND expires_at > NOW() ORDER BY created_at DESC LIMIT 1`;
    db.query(sqlSearch, [mobile, otp], (err, results) => {
        if (err) {
            console.error('Database error verifying OTP:', err);
            return res.status(500).json({
                error: 'Database error verifying OTP',
                details: err.message
            });
        }

        if (results.length === 0) {
            console.warn(`Invalid or expired OTP for ${mobile}: ${otp}`);
            return res.status(401).json({ message: 'Invalid or expired OTP' });
        }

        console.log(`OTP verified successfully for ${mobile}`);

        // Mark OTP as used
        db.query('UPDATE otps SET is_used = TRUE WHERE id = ?', [results[0].id]);

        const sqlUser = `SELECT * FROM users WHERE mobile_number = ?`;
        db.query(sqlUser, [mobile], (userErr, userResults) => {
            if (userErr) {
                console.error('Database error fetching user:', userErr);
                return res.status(500).json({ error: userErr.message });
            }

            if (userResults.length > 0) {
                return res.json({ message: 'Login successful', user: userResults[0], isNewUser: false });
            } else {
                return res.json({ message: 'Mobile verified', mobile, isNewUser: true });
            }
        });
    });
});

// 3. Check Eligibility Route
app.post('/api/check-eligibility', (req, res) => {
    const { userId, aadhaar, pan, mobile } = req.body;
    // Simulate CIBIL fetch
    const cibilScore = Math.floor(Math.random() * (900 - 600) + 600); // Random 600-900
    const isEligible = cibilScore > 700;

    const sql = `INSERT INTO eligibility_checks (user_id, aadhaar_number, pan_number, cibil_score, is_eligible) VALUES (?, ?, ?, ?, ?)`;
    db.query(sql, [userId, aadhaar, pan, cibilScore, isEligible], (err, result) => {
        if (err) return res.status(500).json({ error: err.message });
        res.json({
            message: 'Eligibility checked',
            cibil: cibilScore,
            isEligible,
            checkId: result.insertId
        });
    });
});

// 4. Apply Loan Route
app.post('/api/apply-loan', (req, res) => {
    const { userId, kioskId, amount, interest, tenure, bankName } = req.body;
    // kioskId is optional (might be null if applying from personal device, but required for kiosk tracking)
    const sql = `INSERT INTO loan_applications (user_id, initiated_at_kiosk_id, loan_amount, interest_rate, tenure_months, bank_name) VALUES (?, ?, ?, ?, ?, ?)`;
    db.query(sql, [userId, kioskId, amount, interest, tenure, bankName], (err, result) => {
        if (err) return res.status(500).json({ error: err.message });
        res.status(201).json({ message: 'Loan application submitted', applicationId: result.insertId });
    });
});

// 5. Upload Document Route (Salary Slips, Photos)
app.post('/api/upload-document', upload.single('document'), (req, res) => {
    const { applicationId, documentType } = req.body;
    const filePath = req.file.path;

    const sql = `INSERT INTO documents (application_id, document_type, file_path) VALUES (?, ?, ?)`;
    db.query(sql, [applicationId, documentType, filePath], (err, result) => {
        if (err) return res.status(500).json({ error: err.message });
        res.status(201).json({ message: 'Document uploaded successfully', documentId: result.insertId });
    });
});

if (!process.env.VERCEL) {
    app.listen(port, () => {
        console.log(`Server running on port ${port}`);
    });
}

module.exports = app;

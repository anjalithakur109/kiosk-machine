const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');
const db = require('./db');
const multer = require('multer');

const app = express();
const port = 5000;

app.use(cors());
app.use(bodyParser.json());
app.use(bodyParser.urlencoded({ extended: true }));

// Serve uploaded files
app.use('/uploads', express.static('uploads'));

// Configure Multer for file uploads
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        cb(null, 'uploads/');
    },
    filename: (req, file, cb) => {
        cb(null, Date.now() + '-' + file.originalname);
    }
});
const upload = multer({ storage: storage });

// Ensure uploads directory exists
const fs = require('fs');
if (!fs.existsSync('uploads')) {
    fs.mkdirSync('uploads');
}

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

// 2. Login Route
app.post('/api/login', (req, res) => {
    const { mobile, password } = req.body;
    const sql = `SELECT * FROM users WHERE mobile_number = ? AND password_hash = ?`;
    db.query(sql, [mobile, password], (err, results) => {
        if (err) return res.status(500).json({ error: err.message });
        if (results.length > 0) {
            res.json({ message: 'Login successful', user: results[0] });
        } else {
            res.status(401).json({ message: 'Invalid credentials' });
        }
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

app.listen(port, () => {
    console.log(`Server running on port ${port}`);
});

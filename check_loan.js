const path = require('path');
require('dotenv').config({ path: path.join(__dirname, 'backend', '.env') });
const mysql = require('mysql2/promise');

async function checkLoan() {
    const connection = await mysql.createConnection({
        host: process.env.DB_HOST || '43.204.185.231',
        user: process.env.DB_USER || 'kiosk',
        password: process.env.DB_PASSWORD,
        database: process.env.DB_NAME || 'fintech_cloud'
    });

    try {
        const [rows] = await connection.execute(
            `SELECT loan_id, sanctioned_amount, processing_fee, gst_amount, final_disbursement, 
                    tenure_days, selected_tenure_days, total_interest_charge, total_repayment_amount, stage
             FROM loan_journeys WHERE loan_id = ?`,
            ['FC202605211119388223']
        );
        console.log("Loan Data:", JSON.stringify(rows[0], null, 2));
    } catch (err) {
        console.error("Error:", err.message);
    } finally {
        await connection.end();
    }
}
checkLoan();

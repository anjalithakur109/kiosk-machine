const mysql = require('mysql2/promise');
const { loadEnv } = require('/Users/ravi/Library/Mobile Documents/com~apple~CloudDocs/projects/kiosk/kiosk-frontend/backend/loadEnv.js');
loadEnv();

async function run() {
    const db = await mysql.createConnection({
        host: process.env.DB_HOST,
        user: process.env.DB_USER,
        password: process.env.DB_PASSWORD,
        database: process.env.DB_NAME
    });

    try {
        const [rows] = await db.execute(
            `SELECT lj.loan_id, lj.user_id, lj.status, u.email, u.first_name, u.last_name, 
             JSON_UNQUOTE(JSON_EXTRACT(u.profile_data, '$.current_address')) as address,
             lj.updated_at
             FROM loan_journeys lj
             JOIN users u ON lj.user_id = u.id
             WHERE lj.loan_id = ?`,
            ['FC202608240742372736']
        );
        console.log(JSON.stringify(rows[0], null, 2));
    } catch (err) {
        console.error(err);
    } finally {
        await db.end();
    }
}
run();

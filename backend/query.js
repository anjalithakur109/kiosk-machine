require('dotenv').config({ path: '/Users/ravi/Library/Mobile Documents/com~apple~CloudDocs/projects/kiosk/kiosk-frontend/backend/.env' });
const mysql = require('mysql2/promise');
async function run() {
  const connection = await mysql.createConnection({
    host: process.env.DB_HOST,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    port: process.env.DB_PORT || 3306
  });
  
  const [result] = await connection.execute(`
    DELETE cc FROM collection_cases cc
    JOIN loan_journeys lj ON cc.loan_id = lj.loan_id
    WHERE (lj.stage != 'DISBURSED' AND lj.disbursed_at IS NULL)
  `);
  console.log('Deleted invalid collection cases:', result.affectedRows);
  
  await connection.end();
}
run().catch(console.error);

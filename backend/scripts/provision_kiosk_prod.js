const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const { loadEnv } = require('../loadEnv');

loadEnv();

async function main() {
  const host = String(process.env.DB_HOST || '').trim();
  const user = String(process.env.DB_USER || '').trim();
  let password = String(process.env.DB_PASSWORD || '').trim();
  const port = Number.parseInt(process.env.DB_PORT || '3306', 10) || 3306;

  if (password.startsWith("'") && password.endsWith("'")) password = password.slice(1, -1);
  if (password.startsWith('"') && password.endsWith('"')) password = password.slice(1, -1);

  if (!host || !user) {
    throw new Error('Missing DB_HOST or DB_USER in backend/.env');
  }

  const schemaPath = path.join(__dirname, '..', 'db', 'kiosk_prod_schema.sql');
  const schemaSql = fs.readFileSync(schemaPath, 'utf8');

  const connection = await mysql.createConnection({
    host,
    user,
    password,
    port,
    multipleStatements: true
  });

  try {
    await connection.query(schemaSql);
    const [dbs] = await connection.query("SHOW DATABASES LIKE 'kiosk_prod'");
    const [tables] = await connection.query(
      "SELECT COUNT(*) AS total FROM information_schema.tables WHERE table_schema = 'kiosk_prod'"
    );
    console.log(JSON.stringify({
      success: true,
      database: dbs[0]?.Database || 'kiosk_prod',
      tableCount: Number(tables[0]?.total || 0)
    }, null, 2));
  } finally {
    await connection.end();
  }
}

main().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});

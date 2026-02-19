const mysql = require('mysql2/promise');
const path = require('path');
const fs = require('fs');

// Environment variables are preferred over .env in Vercel
const envPath = path.join(__dirname, '../.env');
if (fs.existsSync(envPath)) {
    require('dotenv').config({ path: envPath });
}

let pool;

function getPool() {
    if (!pool) {
        const dbHost = process.env.DB_HOST || 'localhost';
        const dbUser = process.env.DB_USER || 'root';
        let dbPass = process.env.DB_PASSWORD || '';
        const dbName = process.env.DB_NAME || 'livekiosk';

        // SANITIZE: Remove accidental single or double quotes from the password
        if (dbPass.startsWith("'") && dbPass.endsWith("'")) dbPass = dbPass.slice(1, -1);
        if (dbPass.startsWith('"') && dbPass.endsWith('"')) dbPass = dbPass.slice(1, -1);

        console.log(`[DB Debug] Attempting connection:`);
        console.log(`[DB Debug] Host: ${dbHost}`);
        console.log(`[DB Debug] User: ${dbUser}`);
        console.log(`[DB Debug] Database: ${dbName}`);

        if (dbPass) {
            const redactedPass = dbPass.substring(0, 3) + '*'.repeat(Math.max(0, dbPass.length - 3));
            console.log(`[DB Debug] Password (redacted): ${redactedPass} (Length: ${dbPass.length})`);
        } else {
            console.warn('[DB Debug] WARNING: No DB_PASSWORD found!');
        }

        pool = mysql.createPool({
            host: dbHost,
            user: dbUser,
            password: dbPass,
            database: dbName,
            waitForConnections: true,
            connectionLimit: 10,
            queueLimit: 0,
            connectTimeout: 8000
        });
    }
    return pool;
}

module.exports = {
    execute: async (sql, params) => {
        try {
            const [results] = await getPool().execute(sql, params);
            return results;
        } catch (error) {
            console.error('Database Execute Error:', error.message);
            throw error;
        }
    },
    query: async (sql, params) => {
        try {
            const [results] = await getPool().query(sql, params);
            return results;
        } catch (error) {
            console.error('Database Query Error:', error.message);
            throw error;
        }
    },
    getPool
};

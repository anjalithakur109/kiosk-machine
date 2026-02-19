const mysql = require('mysql2');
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
        pool = mysql.createPool({
            host: process.env.DB_HOST || 'localhost',
            user: process.env.DB_USER || 'root',
            password: process.env.DB_PASSWORD || '',
            database: process.env.DB_NAME || 'livekiosk',
            waitForConnections: true,
            connectionLimit: 10,
            queueLimit: 0,
            connectTimeout: 15000 // 15 seconds
        });

        // Basic pool error handling
        pool.on('error', (err) => {
            console.error('Unexpected error on idle database client', err);
            process.exit(-1);
        });
    }
    return pool;
}

// Initial connection test (optional)
getPool().query('SELECT 1', (err) => {
    if (err) {
        console.error('Initial database connection failed. Re-trying on demand...', err.message);
    } else {
        console.log('Database pool initialized successfully.');
    }
});

module.exports = {
    query: (sql, params, callback) => {
        return getPool().query(sql, params, callback);
    }
};

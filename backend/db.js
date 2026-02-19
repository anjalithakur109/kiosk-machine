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
        pool = mysql.createPool({
            host: process.env.DB_HOST || 'localhost',
            user: process.env.DB_USER || 'root',
            password: process.env.DB_PASSWORD || '',
            database: process.env.DB_NAME || 'livekiosk',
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

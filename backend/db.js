const mysql = require('mysql2/promise');
const { loadEnv } = require('./loadEnv');

// Load env for local development. Vercel injects env vars at runtime.
loadEnv();

let pool;
const poolsByDatabase = new Map();
let lastLoggedDbErrorKey = '';
let lastLoggedDbErrorAt = 0;

function formatDbError(error) {
    if (!error) return 'Unknown database error';

    const message = error.message || error.sqlMessage || String(error);
    const meta = [];

    if (error.code) meta.push(`code=${error.code}`);
    if (typeof error.errno !== 'undefined') meta.push(`errno=${error.errno}`);
    if (error.sqlState) meta.push(`sqlState=${error.sqlState}`);

    return meta.length > 0 ? `${message} (${meta.join(', ')})` : message;
}

function logDbError(op, error) {
    const formatted = formatDbError(error);
    const key = `${op}:${formatted}`;
    const now = Date.now();
    const isDuplicate = key === lastLoggedDbErrorKey && (now - lastLoggedDbErrorAt) < 10000;

    if (isDuplicate) return;

    console.error(`Database ${op} Error: ${formatted}`);
    if (error && error.code === 'ER_ACCESS_DENIED_ERROR') {
        console.error('Database hint: check DB_USER/DB_PASSWORD values in your .env file.');
    } else if (error && error.code === 'ER_BAD_DB_ERROR') {
        console.error('Database hint: DB_NAME does not exist; create it or update DB_NAME in .env.');
    }

    lastLoggedDbErrorKey = key;
    lastLoggedDbErrorAt = now;
}

function createPoolForDatabase(databaseName) {
    const dbHost = String(process.env.DB_HOST || '').trim();
    const dbUser = String(process.env.DB_USER || '').trim();
    let dbPass = String(process.env.DB_PASSWORD || '').trim();
    const dbPort = Number.parseInt(process.env.DB_PORT || '3306', 10) || 3306;
    const dbName = String(databaseName || '').trim();

    if (dbPass.startsWith("'") && dbPass.endsWith("'")) dbPass = dbPass.slice(1, -1);
    if (dbPass.startsWith('"') && dbPass.endsWith('"')) dbPass = dbPass.slice(1, -1);

    if (!dbHost || !dbUser || !dbName) {
        throw new Error('Database configuration is incomplete. Set DB_HOST, DB_USER, DB_PASSWORD, and DB_NAME.');
    }

    if (process.env.NODE_ENV !== 'production') {
        console.log(`[DB Debug] Attempting connection:`);
        console.log(`[DB Debug] Host: ${dbHost}`);
        console.log(`[DB Debug] Port: ${dbPort}`);
        console.log(`[DB Debug] User: ${dbUser}`);
        console.log(`[DB Debug] Database: ${dbName}`);
    }

    if (!dbPass && process.env.NODE_ENV !== 'production') {
        console.warn('[DB Debug] WARNING: No DB_PASSWORD found!');
    }

    return mysql.createPool({
        host: dbHost,
        port: dbPort,
        user: dbUser,
        password: dbPass,
        database: dbName,
        waitForConnections: true,
        connectionLimit: 10,
        queueLimit: 0,
        connectTimeout: 8000
    });
}

function getPoolForDatabase(databaseName) {
    const dbName = String(databaseName || process.env.DB_NAME || '').trim();
    if (!dbName) {
        throw new Error('Database configuration is incomplete. Set DB_NAME or pass a database name.');
    }
    if (!poolsByDatabase.has(dbName)) {
        poolsByDatabase.set(dbName, createPoolForDatabase(dbName));
    }
    if (dbName === String(process.env.DB_NAME || '').trim()) {
        pool = poolsByDatabase.get(dbName);
    }
    return poolsByDatabase.get(dbName);
}

function getPool() {
    return getPoolForDatabase(process.env.DB_NAME);
}

module.exports = {
    execute: async (sql, params) => {
        try {
            const [results] = await getPool().execute(sql, params);
            return results;
        } catch (error) {
            logDbError('Execute', error);
            throw error;
        }
    },
    query: async (sql, params) => {
        try {
            const [results] = await getPool().query(sql, params);
            return results;
        } catch (error) {
            logDbError('Query', error);
            throw error;
        }
    },
    executeOnDatabase: async (databaseName, sql, params) => {
        try {
            const [results] = await getPoolForDatabase(databaseName).execute(sql, params);
            return results;
        } catch (error) {
            logDbError(`Execute:${databaseName}`, error);
            throw error;
        }
    },
    queryOnDatabase: async (databaseName, sql, params) => {
        try {
            const [results] = await getPoolForDatabase(databaseName).query(sql, params);
            return results;
        } catch (error) {
            logDbError(`Query:${databaseName}`, error);
            throw error;
        }
    },
    getPool,
    getPoolForDatabase
};

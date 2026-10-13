const mysql = require('mysql2/promise');
const { loadEnv } = require('./loadEnv');

// Load env for local development. Vercel injects env vars at runtime.
loadEnv();

let pool;
const poolsByDatabase = new Map();
let lastLoggedDbErrorKey = '';
let lastLoggedDbErrorAt = 0;

function parsePositiveInt(value, fallback = 0) {
    const parsed = Number.parseInt(String(value || '').trim(), 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const SESSION_SORT_BUFFER_SIZE = parsePositiveInt(
    process.env.MYSQL_SESSION_SORT_BUFFER_SIZE,
    process.env.NODE_ENV === 'production' ? 4 * 1024 * 1024 : 0
);
const SESSION_READ_RND_BUFFER_SIZE = parsePositiveInt(
    process.env.MYSQL_SESSION_READ_RND_BUFFER_SIZE,
    process.env.NODE_ENV === 'production' ? 1 * 1024 * 1024 : 0
);
const SESSION_TMP_TABLE_SIZE = parsePositiveInt(
    process.env.MYSQL_SESSION_TMP_TABLE_SIZE,
    process.env.NODE_ENV === 'production' ? 64 * 1024 * 1024 : 0
);
const SESSION_MAX_HEAP_TABLE_SIZE = parsePositiveInt(
    process.env.MYSQL_SESSION_MAX_HEAP_TABLE_SIZE,
    process.env.NODE_ENV === 'production' ? 64 * 1024 * 1024 : 0
);

function formatDbError(error) {
    if (!error) return 'Unknown database error';

    const message = error.message || error.sqlMessage || String(error);
    const meta = [];

    if (error.code) meta.push(`code=${error.code}`);
    if (typeof error.errno !== 'undefined') meta.push(`errno=${error.errno}`);
    if (error.sqlState) meta.push(`sqlState=${error.sqlState}`);

    return meta.length > 0 ? `${message} (${meta.join(', ')})` : message;
}

function logDbError(op, error, sql = '') {
    const formatted = formatDbError(error);
    const key = `${op}:${formatted}`;
    const now = Date.now();
    const isDuplicate = key === lastLoggedDbErrorKey && (now - lastLoggedDbErrorAt) < 10000;

    if (isDuplicate) return;

    console.error(`Database ${op} Error: ${formatted}`);
    if (sql) {
        const compactSql = String(sql).replace(/\s+/g, ' ').trim();
        console.error(`Database ${op} SQL: ${compactSql.slice(0, 1000)}`);
    }
    if (error && error.code === 'ER_ACCESS_DENIED_ERROR') {
        console.error('Database hint: check DB_USER/DB_PASSWORD values in your .env file.');
    } else if (error && error.code === 'ER_BAD_DB_ERROR') {
        console.error('Database hint: DB_NAME does not exist; create it or update DB_NAME in .env.');
    } else if ((error && error.code === 'ER_OUT_OF_SORTMEMORY') || /out of sort memory/i.test(formatted)) {
        console.error('Database hint: session sort/tmp buffers are too small for this query or the query needs better indexes.');
    }

    lastLoggedDbErrorKey = key;
    lastLoggedDbErrorAt = now;
}

async function ensureSessionSettings(connection) {
    if (!connection || connection.__sessionSettingsApplied) return;

    const assignments = [];
    if (SESSION_SORT_BUFFER_SIZE > 0) assignments.push(`SESSION sort_buffer_size = ${SESSION_SORT_BUFFER_SIZE}`);
    if (SESSION_READ_RND_BUFFER_SIZE > 0) assignments.push(`SESSION read_rnd_buffer_size = ${SESSION_READ_RND_BUFFER_SIZE}`);
    if (SESSION_TMP_TABLE_SIZE > 0) assignments.push(`SESSION tmp_table_size = ${SESSION_TMP_TABLE_SIZE}`);
    if (SESSION_MAX_HEAP_TABLE_SIZE > 0) assignments.push(`SESSION max_heap_table_size = ${SESSION_MAX_HEAP_TABLE_SIZE}`);

    if (assignments.length) {
        await connection.query(`SET ${assignments.join(', ')}`);
    }
    connection.__sessionSettingsApplied = true;
}

async function runWithConnection(databaseName, operation, sql, params) {
    const connection = await getPoolForDatabase(databaseName).getConnection();
    try {
        await ensureSessionSettings(connection);
        if (operation === 'execute') {
            const [results] = await connection.execute(sql, params);
            return results;
        }
        const [results] = await connection.query(sql, params);
        return results;
    } finally {
        connection.release();
    }
}

function extractDeleteTargetAndWhere(sql) {
    const raw = String(sql || '').trim();
    const match = raw.match(/^DELETE\s+FROM\s+`?([a-zA-Z0-9_]+)`?\s+WHERE\s+([\s\S]+)$/i);
    if (!match) return null;
    return {
        table: String(match[1] || '').trim().toLowerCase(),
        whereSql: String(match[2] || '').trim()
    };
}

function extractUpdateTargetSetAndWhere(sql) {
    const raw = String(sql || '').trim();
    const match = raw.match(/^UPDATE\s+`?([a-zA-Z0-9_]+)`?\s+SET\s+([\s\S]+?)\s+WHERE\s+([\s\S]+)$/i);
    if (!match) return null;
    return {
        table: String(match[1] || '').trim().toLowerCase(),
        setSql: String(match[2] || '').trim(),
        whereSql: String(match[3] || '').trim()
    };
}

async function enforceDeleteGuards(databaseName, sql, params) {
    const parsed = extractDeleteTargetAndWhere(sql);
    if (!parsed) return;

    // Hard guard: never allow deleting DISBURSED loan journeys.
    if (parsed.table === 'loan_journeys') {
        const disbursedRows = await runWithConnection(
            databaseName,
            'query',
            `SELECT COUNT(*) AS c
             FROM loan_journeys
             WHERE (${parsed.whereSql})
               AND UPPER(COALESCE(stage, '')) = 'DISBURSED'`,
            params
        );
        const disbursedCount = Number(disbursedRows?.[0]?.c || 0);
        if (disbursedCount > 0) {
            throw new Error('Safety guard: DELETE blocked on loan_journeys for DISBURSED loan(s). Use a non-destructive flow.');
        }
    }
}

async function enforceUpdateGuards(databaseName, sql, params) {
    const parsed = extractUpdateTargetSetAndWhere(sql);
    if (!parsed) return;

    const setSqlUpper = String(parsed.setSql || '').toUpperCase();

    // Hard guard: never allow downgrading stage for loans with disbursal evidence.
    if (parsed.table === 'loan_journeys') {
        const setsSummaryConfirmed = /STAGE\s*=\s*'SUMMARY_CONFIRMED'/.test(setSqlUpper);
        const setsDisbursementReady = /STAGE\s*=\s*'DISBURSEMENT_READY'/.test(setSqlUpper);
        const setsEmailAadhaarVerified = /STAGE\s*=\s*'EMAIL_AADHAAR_VERIFIED'/.test(setSqlUpper);
        const setsApplicationCleared = /STAGE\s*=\s*'APPLICATION_CLEARED'/.test(setSqlUpper);
        if (setsSummaryConfirmed || setsDisbursementReady || setsEmailAadhaarVerified || setsApplicationCleared) {
            const evidenceRows = await runWithConnection(
                databaseName,
                'query',
                `SELECT COUNT(*) AS c
                 FROM loan_journeys lj
                 WHERE (${parsed.whereSql})
                   AND (
                     UPPER(COALESCE(lj.stage, '')) = 'DISBURSED'
                     OR lj.disbursed_at IS NOT NULL
                     OR EXISTS (
                       SELECT 1
                       FROM loan_ledger_entries lle
                       WHERE lle.loan_id = lj.loan_id
                         AND UPPER(COALESCE(lle.entry_type, '')) = 'DISBURSAL'
                         AND UPPER(COALESCE(lle.status, '')) = 'SUCCESS'
                     )
                   )`,
                params
            );
            const evidenceCount = Number(evidenceRows?.[0]?.c || 0);
            if (evidenceCount > 0) {
                throw new Error('Safety guard: UPDATE blocked on loan_journeys stage downgrade for disbursed loan(s).');
            }
        }
    }

    // Hard guard: never allow setting loan_applications back to PENDING for loans with disbursal evidence.
    if (parsed.table === 'loan_applications' && /APPLICATION_STATUS\s*=\s*'PENDING'/.test(setSqlUpper)) {
        const evidenceRows = await runWithConnection(
            databaseName,
            'query',
            `SELECT COUNT(*) AS c
             FROM loan_applications la
             WHERE (${parsed.whereSql})
               AND (
                 UPPER(COALESCE(la.application_status, '')) = 'DISBURSED'
                 OR EXISTS (
                   SELECT 1
                   FROM loan_journeys lj
                   WHERE lj.loan_id = la.loan_id
                     AND (
                       UPPER(COALESCE(lj.stage, '')) = 'DISBURSED'
                       OR lj.disbursed_at IS NOT NULL
                     )
                 )
                 OR EXISTS (
                   SELECT 1
                   FROM loan_ledger_entries lle
                   WHERE lle.loan_id = la.loan_id
                     AND UPPER(COALESCE(lle.entry_type, '')) = 'DISBURSAL'
                     AND UPPER(COALESCE(lle.status, '')) = 'SUCCESS'
                 )
               )`,
            params
        );
        const evidenceCount = Number(evidenceRows?.[0]?.c || 0);
        if (evidenceCount > 0) {
            throw new Error('Safety guard: UPDATE blocked on loan_applications PENDING downgrade for disbursed loan(s).');
        }
    }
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

    // One pool per database (livekiosk, admin, general_webhook) per process, and more than one
    // process can share the same small MySQL. Idle connections are released after a minute and
    // only a couple are kept warm, so the steady-state footprint is a few connections per process
    // instead of connectionLimit x 3; the limit itself is tunable per host.
    const configuredLimit = Number.parseInt(process.env.DB_POOL_CONNECTION_LIMIT || '', 10);
    const connectionLimit = Number.isFinite(configuredLimit) ? Math.max(2, Math.min(50, configuredLimit)) : 10;
    const configuredMaxIdle = Number.parseInt(process.env.DB_POOL_MAX_IDLE || '', 10);
    const maxIdle = Number.isFinite(configuredMaxIdle) ? Math.max(0, Math.min(connectionLimit, configuredMaxIdle)) : Math.min(2, connectionLimit);
    const configuredIdleTimeout = Number.parseInt(process.env.DB_POOL_IDLE_TIMEOUT_MS || '', 10);
    const idleTimeout = Number.isFinite(configuredIdleTimeout) ? Math.max(5000, configuredIdleTimeout) : 60000;

    return mysql.createPool({
        host: dbHost,
        port: dbPort,
        user: dbUser,
        password: dbPass,
        database: dbName,
        waitForConnections: true,
        connectionLimit,
        maxIdle,
        idleTimeout,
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
            await enforceDeleteGuards(process.env.DB_NAME, sql, params);
            await enforceUpdateGuards(process.env.DB_NAME, sql, params);
            return await runWithConnection(process.env.DB_NAME, 'execute', sql, params);
        } catch (error) {
            logDbError('Execute', error, sql);
            throw error;
        }
    },
    query: async (sql, params) => {
        try {
            return await runWithConnection(process.env.DB_NAME, 'query', sql, params);
        } catch (error) {
            logDbError('Query', error, sql);
            throw error;
        }
    },
    executeOnDatabase: async (databaseName, sql, params) => {
        try {
            await enforceDeleteGuards(databaseName, sql, params);
            await enforceUpdateGuards(databaseName, sql, params);
            return await runWithConnection(databaseName, 'execute', sql, params);
        } catch (error) {
            logDbError(`Execute:${databaseName}`, error, sql);
            throw error;
        }
    },
    queryOnDatabase: async (databaseName, sql, params) => {
        try {
            return await runWithConnection(databaseName, 'query', sql, params);
        } catch (error) {
            logDbError(`Query:${databaseName}`, error, sql);
            throw error;
        }
    },
    getPool,
    getPoolForDatabase
};

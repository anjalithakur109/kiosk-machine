const fs = require('fs');
const path = require('path');
const db = require('../db');

const LOG_LINE_REGEX = /^(\d{4}-\d{2}-\d{2}T[^\s]+)\s+\[(LOG|WARN|ERROR|INFO)\]\s*(.*)$/;

function parseArgs(argv) {
    const values = [];
    for (const raw of argv) {
        const value = String(raw || '').trim();
        if (!value) continue;
        values.push(value);
    }
    return values;
}

function toAbsoluteLogPath(inputPath) {
    if (path.isAbsolute(inputPath)) return inputPath;
    return path.resolve(process.cwd(), inputPath);
}

function chunkArray(items, size) {
    const chunks = [];
    for (let index = 0; index < items.length; index += size) {
        chunks.push(items.slice(index, index + size));
    }
    return chunks;
}

function normalizeTimestampForMysql(value) {
    const raw = String(value || '').trim();
    if (!raw) return null;

    const parsed = new Date(raw);
    if (Number.isNaN(parsed.getTime())) return null;

    const year = parsed.getUTCFullYear();
    const month = String(parsed.getUTCMonth() + 1).padStart(2, '0');
    const day = String(parsed.getUTCDate()).padStart(2, '0');
    const hours = String(parsed.getUTCHours()).padStart(2, '0');
    const minutes = String(parsed.getUTCMinutes()).padStart(2, '0');
    const seconds = String(parsed.getUTCSeconds()).padStart(2, '0');
    const millis = String(parsed.getUTCMilliseconds()).padStart(3, '0');

    return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}.${millis}`;
}

function buildInsertStatement(rowCount) {
    const valuesSql = new Array(rowCount)
        .fill('(?, ?, ?, ?, ?)')
        .join(', ');

    return `
        INSERT INTO backend_console_logs
        (log_level, message_text, source_file, source_line_number, created_at)
        VALUES ${valuesSql}
        ON DUPLICATE KEY UPDATE
            log_level = VALUES(log_level),
            message_text = VALUES(message_text),
            created_at = VALUES(created_at)
    `;
}

function parseLogFile(filePath) {
    const content = fs.readFileSync(filePath, 'utf8');
    const lines = content.split(/\r?\n/);
    const parsedRows = [];

    lines.forEach((line, index) => {
        if (!line.trim()) return;

        const match = line.match(LOG_LINE_REGEX);
        if (!match) {
            parsedRows.push({
                logLevel: 'LOG',
                messageText: line,
                sourceFile: path.basename(filePath),
                sourceLineNumber: index + 1,
                createdAt: null
            });
            return;
        }

        parsedRows.push({
            logLevel: match[2],
            messageText: match[3] || '',
            sourceFile: path.basename(filePath),
            sourceLineNumber: index + 1,
            createdAt: normalizeTimestampForMysql(match[1])
        });
    });

    return parsedRows;
}

async function importLogFile(filePath) {
    const rows = parseLogFile(filePath);
    if (!rows.length) {
        return {
            filePath,
            parsedRows: 0,
            importedRows: 0
        };
    }

    let importedRows = 0;
    const chunks = chunkArray(rows, 200);

    for (const chunk of chunks) {
        const sql = buildInsertStatement(chunk.length);
        const params = [];

        chunk.forEach((row) => {
            params.push(
                row.logLevel,
                row.messageText,
                row.sourceFile,
                row.sourceLineNumber,
                row.createdAt
            );
        });

        const result = await db.execute(sql, params);
        importedRows += Number(result?.affectedRows || 0);
    }

    return {
        filePath,
        parsedRows: rows.length,
        importedRows
    };
}

async function main() {
    const inputPaths = parseArgs(process.argv.slice(2));
    if (!inputPaths.length) {
        throw new Error('Pass one or more log file paths to import.');
    }

    const summaries = [];
    for (const inputPath of inputPaths) {
        const resolvedPath = toAbsoluteLogPath(inputPath);
        if (!fs.existsSync(resolvedPath)) {
            throw new Error(`Log file not found: ${resolvedPath}`);
        }
        summaries.push(await importLogFile(resolvedPath));
    }

    console.log(JSON.stringify({ success: true, summaries }, null, 2));
}

main().catch((error) => {
    console.error(error.message || String(error));
    process.exit(1);
});

const path = require('path');
const fs = require('fs');
const dotenv = require('dotenv');

let loaded = false;

function tryLoadEnvFile(filePath) {
    if (!fs.existsSync(filePath)) return false;
    dotenv.config({ path: filePath });
    return true;
}

function loadEnv() {
    if (loaded) return;
    loaded = true;

    // In Vercel, env vars are injected by platform. Don't override.
    if (process.env.VERCEL) return;

    const candidates = [
        path.join(__dirname, '.env'),
        path.join(__dirname, '../.env'),
        path.join(__dirname, '../src/.env') // Legacy fallback for existing local setup.
    ];

    for (const envPath of candidates) {
        if (tryLoadEnvFile(envPath)) break;
    }
}

module.exports = { loadEnv };

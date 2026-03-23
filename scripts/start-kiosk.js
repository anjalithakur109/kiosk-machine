#!/usr/bin/env node

const { spawn } = require('child_process');
const http = require('http');

const FRONTEND_URL = process.env.ELECTRON_START_URL || 'http://localhost:3000';

const children = [];
let shuttingDown = false;

function spawnCommand(label, command, args, options = {}) {
  let child;

  if (process.platform === 'win32' && command === 'npm') {
    const comspec = process.env.ComSpec || 'cmd.exe';
    child = spawn(comspec, ['/d', '/s', '/c', ['npm', ...args].join(' ')], {
      shell: false,
      stdio: ['inherit', 'pipe', 'pipe'],
      ...options,
    });
  } else {
    child = spawn(command, args, {
      shell: false,
      stdio: ['inherit', 'pipe', 'pipe'],
      ...options,
    });
  }

  children.push(child);

  child.stdout.on('data', (data) => {
    process.stdout.write(`[${label}] ${data}`);
  });

  child.stderr.on('data', (data) => {
    process.stderr.write(`[${label}] ${data}`);
  });

  child.on('exit', (code) => {
    if (!shuttingDown) {
      console.error(`[${label}] exited with code ${code}`);
      shutdown(typeof code === 'number' ? code : 1);
    }
  });

  child.on('error', (error) => {
    if (!shuttingDown) {
      console.error(`[${label}] failed: ${error.message}`);
      shutdown(1);
    }
  });

  return child;
}

function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;

  for (const child of children) {
    if (!child.killed) {
      child.kill('SIGTERM');
    }
  }

  setTimeout(() => process.exit(exitCode), 300);
}

function checkFrontend(url, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      res.resume();
      if (res.statusCode === 200) {
        resolve(true);
        return;
      }
      reject(new Error(`frontend returned ${res.statusCode}`));
    });

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('timeout'));
    });

    req.on('error', reject);
  });
}

async function waitForFrontend(retries = 80, delayMs = 1500) {
  for (let attempt = 0; attempt < retries; attempt += 1) {
    try {
      await checkFrontend(FRONTEND_URL);
      return;
    } catch (_error) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  throw new Error(`frontend did not become ready at ${FRONTEND_URL}`);
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

(async () => {
  const serviceEnv = {
    ...process.env,
    BROWSER: 'none',
  };

  console.log('Starting FinnCube services for Electron kiosk mode...');
  spawnCommand('services', 'npm', ['start'], { env: serviceEnv });

  try {
    await waitForFrontend();
    console.log(`Frontend ready at ${FRONTEND_URL}. Launching Electron shell...`);
  } catch (error) {
    console.error(error.message);
    shutdown(1);
    return;
  }

  spawnCommand('electron', 'npm', ['run', 'start:electron'], { env: process.env });
})();

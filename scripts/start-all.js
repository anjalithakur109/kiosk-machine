#!/usr/bin/env node

const { spawn, execSync } = require('child_process');
const http = require('http');

const BACKEND_PORT = process.env.BACKEND_PORT || 5001;
const FRONTEND_PORT = process.env.FRONTEND_PORT || 3000;
const ELECTRON_START_URL = process.env.ELECTRON_START_URL || `http://localhost:${FRONTEND_PORT}`;
const SHOULD_START_ELECTRON = String(process.env.START_ELECTRON_SHELL || 'false').toLowerCase() !== 'false';

const processes = [];
let shuttingDown = false;
let backendReady = false;
let frontendReady = false;

function logStatus(label, status, detail) {
  console.log(`[${label}] ${status}${detail ? `: ${detail}` : ''}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getPidsUsingPort(port) {
  if (process.platform === 'win32') {
    try {
      const output = execSync('netstat -ano -p tcp', {
        stdio: ['ignore', 'pipe', 'ignore'],
      })
        .toString()
        .trim();

      if (!output) return [];

      const pids = [];
      for (const line of output.split('\n')) {
        const parts = line.trim().split(/\s+/);
        if (parts.length < 5) continue;
        const protocol = parts[0].toUpperCase();
        const localAddress = parts[1];
        const state = parts[3].toUpperCase();
        const pid = Number(parts[4]);

        if (protocol !== 'TCP' || state !== 'LISTENING') continue;
        if (!localAddress.endsWith(`:${port}`)) continue;
        if (Number.isInteger(pid) && pid > 0) pids.push(pid);
      }

      return [...new Set(pids)];
    } catch (_error) {
      return [];
    }
  }

  try {
    const output = execSync(`lsof -ti tcp:${port} -sTCP:LISTEN`, {
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .toString()
      .trim();

    if (!output) return [];

    return [...new Set(output.split('\n').map((pid) => Number(pid)).filter((pid) => Number.isInteger(pid) && pid > 0))];
  } catch (_error) {
    return [];
  }
}

function getChildPids(pid) {
  try {
    const output = execSync(`pgrep -P ${pid}`, {
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .toString()
      .trim();

    if (!output) return [];
    return output.split('\n').map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0);
  } catch (_error) {
    return [];
  }
}

function getProcessTreePids(rootPid, seen = new Set()) {
  if (seen.has(rootPid)) return [];
  seen.add(rootPid);

  const children = getChildPids(rootPid);
  const descendants = children.flatMap((childPid) => getProcessTreePids(childPid, seen));
  return [rootPid, ...descendants];
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (_error) {
    return false;
  }
}

async function freePort(port, label) {
  const pids = getPidsUsingPort(port).filter((pid) => pid !== process.pid);

  if (pids.length === 0) {
    logStatus(label, 'port-free', `:${port}`);
    return;
  }

  const treePids = [...new Set(pids.flatMap((pid) => getProcessTreePids(pid)).filter((pid) => pid !== process.pid))];
  logStatus(label, 'port-busy', `:${port} (pid ${treePids.join(', ')})`);

  for (const pid of treePids) {
    try {
      if (process.platform === 'win32') {
        execSync(`taskkill /PID ${pid} /T /F`, { stdio: ['ignore', 'ignore', 'ignore'] });
      } else {
        process.kill(pid, 'SIGTERM');
      }
    } catch (error) {
      logStatus(label, 'warn', `could not terminate pid ${pid}: ${error.message}`);
    }
  }

  await sleep(700);

  const stillAlive = treePids.filter((pid) => isPidAlive(pid));
  if (stillAlive.length > 0) {
    logStatus(label, 'force-kill', `pid ${stillAlive.join(', ')}`);
    for (const pid of stillAlive) {
      try {
        if (process.platform === 'win32') {
          execSync(`taskkill /PID ${pid} /T /F`, { stdio: ['ignore', 'ignore', 'ignore'] });
        } else {
          process.kill(pid, 'SIGKILL');
        }
      } catch (error) {
        logStatus(label, 'warn', `could not force-kill pid ${pid}: ${error.message}`);
      }
    }
  }

  await sleep(400);

  const blockers = getPidsUsingPort(port).filter((pid) => pid !== process.pid);
  if (blockers.length > 0) {
    throw new Error(`port ${port} is still in use by pid ${blockers.join(', ')}`);
  }

  logStatus(label, 'port-freed', `:${port}`);
}

function spawnProcess(label, command, args, options = {}) {
  const { onUnexpectedExit, ...spawnOptions } = options;
  let child;
  try {
    // Node 24 on Windows can throw EINVAL when spawning npm.cmd directly.
    // Run npm through cmd.exe for consistent behavior across shells.
    if (process.platform === 'win32' && command === 'npm') {
      const comspec = process.env.ComSpec || 'cmd.exe';
      child = spawn(comspec, ['/d', '/s', '/c', ['npm', ...args].join(' ')], {
        shell: false,
        stdio: ['inherit', 'pipe', 'pipe'],
        ...spawnOptions,
      });
    } else {
      child = spawn(command, args, {
        shell: false,
        stdio: ['inherit', 'pipe', 'pipe'],
        ...spawnOptions,
      });
    }
  } catch (error) {
    logStatus(label, 'failed', `spawn error: ${error.message}`);
    shutdown(1);
    return null;
  }

  processes.push(child);

  child.stdout.on('data', (data) => {
    process.stdout.write(`[${label}] ${data}`);
  });

  child.stderr.on('data', (data) => {
    process.stderr.write(`[${label}] ${data}`);
  });

  child.on('exit', (code, signal) => {
    if (!shuttingDown) {
      if (onUnexpectedExit) {
        onUnexpectedExit(code);
      }
      const detail = signal ? `signal ${signal}` : `exit code ${code}`;
      logStatus(label, 'stopped', detail);
      shutdown(typeof code === 'number' ? code : 1);
    }
  });

  child.on('error', (error) => {
    if (!shuttingDown) {
      logStatus(label, 'failed', `spawn error: ${error.message}`);
      shutdown(1);
    }
  });

  return child;
}

function checkUrl(url, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let body = '';
      res.on('data', (chunk) => {
        body += chunk;
      });
      res.on('end', () => {
        resolve({ statusCode: res.statusCode, body });
      });
    });

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('timeout'));
    });

    req.on('error', reject);
  });
}

async function waitForCheck(name, checker, retries = 30, delayMs = 2000) {
  for (let i = 0; i < retries; i += 1) {
    try {
      return await checker();
    } catch (error) {
      if (error && error.permanent) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  throw new Error(`${name} did not become ready in time`);
}

function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;

  for (const child of processes) {
    if (!child.killed) {
      child.kill('SIGTERM');
    }
  }

  setTimeout(() => process.exit(exitCode), 250);
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

(async () => {
  console.log('Starting backend and frontend services...');
  try {
    await freePort(BACKEND_PORT, 'backend');
    await freePort(FRONTEND_PORT, 'frontend');
  } catch (error) {
    logStatus('startup', 'failed', error.message);
    shutdown(1);
    return;
  }

  spawnProcess('backend', 'npm', ['run', 'start:backend'], {
    onUnexpectedExit: () => {
      if (!backendReady) {
        logStatus('backend', 'failed', 'process exited before health check completed');
        logStatus('database', 'failed', 'backend is not running, could not verify DB connection');
      }
    },
  });

  let backendHealth;
  try {
    backendHealth = await waitForCheck(
      'backend',
      async () => {
        const res = await checkUrl(`http://localhost:${BACKEND_PORT}/api/health`);
        if (res.statusCode === 500) {
          let details = 'Database check failed';
          try {
            const parsed = JSON.parse(res.body || '{}');
            details = parsed.error || parsed.message || details;
          } catch (_error) {
            // Keep generic fallback for non-JSON health responses.
          }

          const error = new Error(`backend health failed: ${details}`);
          error.permanent = true;
          throw error;
        }

        if (res.statusCode !== 200) {
          throw new Error(`backend health returned ${res.statusCode}`);
        }
        return JSON.parse(res.body);
      },
      40,
      1500
    );

    backendReady = true;
    logStatus('backend', 'running', `http://localhost:${BACKEND_PORT}`);
  } catch (error) {
    logStatus('backend', 'failed', error.message);
    shutdown(1);
    return;
  }

  if (backendHealth.db === 'ok') {
    logStatus('database', 'connected', backendHealth.database || 'MySQL reachable');
  } else {
    logStatus('database', 'failed', backendHealth.error || 'Database check failed');
    shutdown(1);
    return;
  }

  spawnProcess('frontend', 'npm', ['run', 'start:frontend']);

  try {
    await waitForCheck(
      'frontend',
      async () => {
        const res = await checkUrl(`http://localhost:${FRONTEND_PORT}`);
        if (res.statusCode !== 200) {
          throw new Error(`frontend returned ${res.statusCode}`);
        }
        return true;
      },
      80,
      1500
    );

    frontendReady = true;
    logStatus('frontend', 'running', `http://localhost:${FRONTEND_PORT}`);
    if (SHOULD_START_ELECTRON) {
      logStatus('electron', 'starting', `frontend=${ELECTRON_START_URL}`);
      spawnProcess('electron', 'npm', ['run', 'start:electron'], {
        env: {
          ...process.env,
          ELECTRON_START_URL
        }
      });
      console.log('Electron shell enabled for HTML-to-PDF rendering.');
    } else {
      console.log('Electron shell disabled by default. Set START_ELECTRON_SHELL=true to enable it.');
    }
    console.log('All checks passed: database connected, backend running, frontend running.');
  } catch (error) {
    logStatus('frontend', 'failed', error.message);
    shutdown(1);
  }
})();

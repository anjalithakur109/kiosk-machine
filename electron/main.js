const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app, BrowserWindow, ipcMain, shell, screen, webFrameMain } = require('electron');

const DEFAULT_FRONTEND_URL = process.env.ELECTRON_START_URL || 'http://localhost:3000';
const KIOSK_ID = process.env.REACT_APP_KIOSK_ID || process.env.KIOSK_ID || null;
const ADMIN_PASSWORD = String(process.env.KIOSK_ADMIN_PASSWORD || '').trim();
const ADMIN_PASSWORD_SHA256 = String(process.env.KIOSK_ADMIN_PASSWORD_SHA256 || '').trim().toLowerCase();

let mainWindow = null;
let adminExitWindow = null;
let payuWindow = null;
let externalJourneyWindow = null;
let allowMainWindowClose = false;
const INJECTED_KEYBOARD_SCRIPT = fs.readFileSync(path.join(__dirname, 'injectedKeyboard.js'), 'utf8');

function isAdminExitConfigured() {
    return Boolean(ADMIN_PASSWORD || ADMIN_PASSWORD_SHA256);
}

function hashPassword(value) {
    return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function isValidAdminPassword(password) {
    if (!isAdminExitConfigured()) return false;
    if (ADMIN_PASSWORD && password === ADMIN_PASSWORD) return true;
    if (ADMIN_PASSWORD_SHA256 && hashPassword(password) === ADMIN_PASSWORD_SHA256) return true;
    return false;
}

function getMainWindowTarget() {
    if (!app.isPackaged) {
        return { type: 'url', value: DEFAULT_FRONTEND_URL };
    }

    return {
        type: 'file',
        value: path.join(__dirname, '..', 'build', 'index.html')
    };
}

function isInternalAppUrl(url) {
    const value = String(url || '').trim();
    if (!value || value === 'about:blank') {
        return true;
    }

    if (!app.isPackaged) {
        return value.startsWith(DEFAULT_FRONTEND_URL);
    }

    const packagedIndexUrl = `file://${path.join(__dirname, '..', 'build', 'index.html')}`;
    return value.startsWith(packagedIndexUrl);
}

function injectKeyboardIntoFrame(processId, routingId) {
    try {
        const frame = webFrameMain.fromId(processId, routingId);
        if (!frame) {
            return;
        }

        const frameUrl = String(frame.url || '').trim();
        if (isInternalAppUrl(frameUrl)) {
            return;
        }

        frame.executeJavaScript(INJECTED_KEYBOARD_SCRIPT).catch((error) => {
            console.error('Keyboard injection failed:', error.message);
        });
    } catch (error) {
        console.error('Unable to inject keyboard into frame:', error.message);
    }
}

function emitSystemEvent(payload) {
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('kiosk:system-event', payload);
    }
}

function createMainWindow() {
    const { workArea } = screen.getPrimaryDisplay();
    mainWindow = new BrowserWindow({
        x: workArea.x,
        y: workArea.y,
        width: workArea.width,
        height: workArea.height,
        show: false,
        frame: false,
        kiosk: true,
        autoHideMenuBar: true,
        movable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        backgroundColor: '#0f172a',
        title: 'FinnCube Kiosk',
        webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            preload: path.join(__dirname, 'preload.js')
        }
    });

    mainWindow.once('ready-to-show', () => {
        mainWindow.show();
        emitSystemEvent({
            type: 'admin-exit-enabled',
            adminExitConfigured: isAdminExitConfigured()
        });
    });

    mainWindow.on('close', (event) => {
        if (allowMainWindowClose) return;
        event.preventDefault();
        openAdminExitWindow();
    });

    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
        if (/^https:\/\/(?:secure\.)?payu\.in/i.test(url)) {
            return { action: 'allow' };
        }
        shell.openExternal(url);
        return { action: 'deny' };
    });

    mainWindow.webContents.on('will-navigate', (event, url) => {
        const allowedOrigins = new Set([
            DEFAULT_FRONTEND_URL,
            `file://${path.join(__dirname, '..', 'build', 'index.html')}`
        ]);

        if ([...allowedOrigins].some((origin) => url.startsWith(origin))) {
            return;
        }

        event.preventDefault();
    });

    mainWindow.webContents.on('did-frame-finish-load', (_event, isMainFrame, processId, routingId) => {
        if (isMainFrame) {
            return;
        }
        injectKeyboardIntoFrame(processId, routingId);
    });

    const target = getMainWindowTarget();
    if (target.type === 'url') {
        mainWindow.loadURL(target.value);
    } else {
        mainWindow.loadFile(target.value);
    }
}

function createPromptWindow() {
    if (!mainWindow || mainWindow.isDestroyed()) return null;

    const prompt = new BrowserWindow({
        parent: mainWindow,
        modal: true,
        width: 420,
        height: 320,
        resizable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        frame: false,
        show: false,
        autoHideMenuBar: true,
        backgroundColor: '#0f172a',
        webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            preload: path.join(__dirname, 'promptPreload.js')
        }
    });

    prompt.once('ready-to-show', () => prompt.show());
    prompt.on('closed', () => {
        if (adminExitWindow === prompt) {
            adminExitWindow = null;
        }
    });
    prompt.loadFile(path.join(__dirname, 'admin-exit.html'));
    return prompt;
}

function openAdminExitWindow() {
    if (!isAdminExitConfigured()) {
        emitSystemEvent({
            type: 'admin-exit-misconfigured',
            message: 'Set KIOSK_ADMIN_PASSWORD or KIOSK_ADMIN_PASSWORD_SHA256 before using kiosk exit.'
        });
        return { ok: false, reason: 'admin-password-not-configured' };
    }

    if (adminExitWindow && !adminExitWindow.isDestroyed()) {
        adminExitWindow.focus();
        return { ok: true, opened: true };
    }

    adminExitWindow = createPromptWindow();
    return { ok: true, opened: true };
}

function closePromptWindow() {
    if (adminExitWindow && !adminExitWindow.isDestroyed()) {
        adminExitWindow.close();
    }
    adminExitWindow = null;
}

function createPayuAutoSubmitHtml(params) {
    const entries = Object.entries(params || {})
        .filter(([key]) => key !== 'action')
        .map(([key, value]) => {
            const safeKey = String(key)
                .replace(/&/g, '&amp;')
                .replace(/"/g, '&quot;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;');
            const safeValue = String(value ?? '')
                .replace(/&/g, '&amp;')
                .replace(/"/g, '&quot;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;');
            return `<input type="hidden" name="${safeKey}" value="${safeValue}" />`;
        })
        .join('');

    const action = String(params.action || '')
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');

    return `
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Redirecting to PayU</title>
    <style>
      body {
        margin: 0;
        min-height: 100vh;
        display: grid;
        place-items: center;
        background: #0f172a;
        color: #f8fafc;
        font: 600 18px/1.4 Arial, sans-serif;
      }
    </style>
  </head>
  <body>
    <div>Redirecting to secure payment...</div>
    <form id="payuForm" method="POST" action="${action}">
      ${entries}
    </form>
    <script>
      window.addEventListener('load', function () {
        document.getElementById('payuForm').submit();
      });
    </script>
  </body>
</html>`;
}

function openPayuWindow(params) {
    if (!params || !params.action) {
        return { ok: false, reason: 'missing-action' };
    }

    if (payuWindow && !payuWindow.isDestroyed()) {
        payuWindow.focus();
        payuWindow.close();
    }

    payuWindow = new BrowserWindow({
        parent: mainWindow || undefined,
        width: 520,
        height: 760,
        show: true,
        autoHideMenuBar: true,
        backgroundColor: '#ffffff',
        webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true
        }
    });

    payuWindow.on('closed', () => {
        payuWindow = null;
    });

    payuWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(createPayuAutoSubmitHtml(params))}`);
    return { ok: true };
}

function openExternalJourneyWindow(params = {}) {
    const url = String(params.url || '').trim();
    if (!url) {
        return { ok: false, reason: 'missing-url' };
    }

    const title = String(params.title || 'Verification').trim() || 'Verification';
    const width = Math.min(Math.max(Number(params.width) || 520, 420), 1200);
    const height = Math.min(Math.max(Number(params.height) || 760, 420), 1000);
    const useNativeTouchKeyboard = Boolean(params.nativeKeyboard);

    if (externalJourneyWindow && !externalJourneyWindow.isDestroyed()) {
        externalJourneyWindow.close();
    }

    externalJourneyWindow = new BrowserWindow({
        parent: mainWindow || undefined,
        modal: true,
        width,
        height,
        show: false,
        autoHideMenuBar: true,
        backgroundColor: '#ffffff',
        title,
        webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            preload: path.join(__dirname, 'externalJourneyPreload.js'),
            additionalArguments: useNativeTouchKeyboard ? ['--finncube-native-touch-keyboard=1'] : []
        }
    });

    externalJourneyWindow.once('ready-to-show', () => {
        if (externalJourneyWindow && !externalJourneyWindow.isDestroyed()) {
            externalJourneyWindow.show();
            externalJourneyWindow.focus();
        }
    });

    externalJourneyWindow.webContents.on('did-frame-finish-load', (_event, isMainFrame, processId, routingId) => {
        if (useNativeTouchKeyboard) {
            return;
        }
        if (isMainFrame) {
            return;
        }
        injectKeyboardIntoFrame(processId, routingId);
    });

    externalJourneyWindow.on('closed', () => {
        externalJourneyWindow = null;
    });

    externalJourneyWindow.loadURL(url);
    return { ok: true };
}

ipcMain.handle('kiosk:get-config', async () => ({
    isElectron: true,
    kioskId: KIOSK_ID,
    adminExitConfigured: isAdminExitConfigured(),
    appVersion: app.getVersion(),
    platform: process.platform
}));

ipcMain.handle('kiosk:request-admin-exit', async () => openAdminExitWindow());

ipcMain.handle('kiosk:verify-admin-password', async (_event, password) => {
    if (!isValidAdminPassword(password)) {
        return {
            ok: false,
            message: 'Incorrect password'
        };
    }

    allowMainWindowClose = true;
    closePromptWindow();
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.close();
    }

    return { ok: true };
});

ipcMain.handle('kiosk:cancel-admin-exit', async () => {
    closePromptWindow();
    return { ok: true };
});

ipcMain.handle('kiosk:launch-payu-checkout', async (_event, params) => openPayuWindow(params));
ipcMain.handle('kiosk:launch-external-journey', async (_event, params) => openExternalJourneyWindow(params));

app.whenReady().then(() => {
    createMainWindow();

    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) {
            createMainWindow();
        }
    });
});

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
        app.quit();
    }
});

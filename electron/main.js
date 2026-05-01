const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const { app, BrowserWindow, ipcMain, shell, screen, webFrameMain } = require('electron');

const DEFAULT_FRONTEND_URL = process.env.ELECTRON_START_URL || 'http://localhost:3000';
const PDF_RENDERER_PORT = Number(process.env.ELECTRON_PDF_RENDER_PORT || 43111);
const KIOSK_ID = process.env.REACT_APP_KIOSK_ID || process.env.KIOSK_ID || null;
const ADMIN_PASSWORD = String(process.env.KIOSK_ADMIN_PASSWORD || '').trim();
const ADMIN_PASSWORD_SHA256 = String(process.env.KIOSK_ADMIN_PASSWORD_SHA256 || '').trim().toLowerCase();

let mainWindow = null;
let adminExitWindow = null;
let payuWindow = null;
let externalJourneyWindow = null;
let pdfRendererServer = null;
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

function buildPrintableHtmlDocument(html) {
    const content = String(html || '').trim();
    if (!content) {
        return '<!doctype html><html><head><meta charset="utf-8"></head><body></body></html>';
    }

    if (/<html[\s>]/i.test(content)) {
        return content;
    }

    return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <style>
      @page {
        size: A4;
        margin: 0;
      }

      html, body {
        margin: 0;
        padding: 0;
        background: #f8fafc;
        -webkit-print-color-adjust: exact;
        print-color-adjust: exact;
      }

      body {
        min-height: 100vh;
      }
    </style>
  </head>
  <body>${content}</body>
</html>`;
}

async function renderHtmlToPdfBuffer(html) {
    const pdfWindow = new BrowserWindow({
        show: false,
        width: 794,
        height: 1123,
        useContentSize: true,
        backgroundColor: '#ffffff',
        webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true
        }
    });

    try {
        const printableHtml = buildPrintableHtmlDocument(html);
        await pdfWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(printableHtml)}`);

        try {
            await pdfWindow.webContents.setZoomFactor(1);
        } catch (_error) {
            // Best effort only.
        }

        try {
            await pdfWindow.webContents.executeJavaScript(
                `Promise.all([
                    document.fonts ? document.fonts.ready.catch(() => null) : Promise.resolve(null),
                    Promise.all(Array.from(document.images || []).map((img) => {
                        if (img.complete) return Promise.resolve();
                        return new Promise((resolve) => {
                            img.addEventListener('load', resolve, { once: true });
                            img.addEventListener('error', resolve, { once: true });
                        });
                    }))
                ]).then(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))`,
                true
            );
        } catch (_error) {
            // Fonts are best-effort only for PDF generation.
        }

        return await pdfWindow.webContents.printToPDF({
            printBackground: true,
            preferCSSPageSize: true,
            pageSize: 'A4',
            landscape: false,
            displayHeaderFooter: false,
            marginsType: 0,
            scaleFactor: 1
        });
    } finally {
        if (!pdfWindow.isDestroyed()) {
            pdfWindow.close();
        }
    }
}

function startPdfRendererServer() {
    if (pdfRendererServer) {
        return pdfRendererServer;
    }

    pdfRendererServer = http.createServer(async (req, res) => {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        let responded = false;
        const sendJson = (statusCode, payload) => {
            if (responded || res.writableEnded) {
                return;
            }
            responded = true;
            res.writeHead(statusCode, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(payload));
        };

        if (req.method !== 'POST' || url.pathname !== '/api/render-pdf') {
            sendJson(404, { success: false, message: 'Not found' });
            return;
        }

        let body = '';
        req.on('data', (chunk) => {
            if (responded) {
                return;
            }
            body += chunk.toString('utf8');
            if (body.length > 2 * 1024 * 1024) {
                body = '';
                sendJson(413, { success: false, message: 'Payload too large' });
                req.destroy();
                return;
            }
        });

        req.on('end', async () => {
            if (responded) {
                return;
            }
            try {
                const payload = body ? JSON.parse(body) : {};
                const html = String(payload.html || '').trim();
                if (!html) {
                    sendJson(400, { success: false, message: 'html is required' });
                    return;
                }

                const pdfBuffer = await renderHtmlToPdfBuffer(html);
                sendJson(200, {
                    success: true,
                    pdfBase64: pdfBuffer.toString('base64')
                });
            } catch (error) {
                console.error('[PDF_RENDERER] Failed', error.message);
                sendJson(500, {
                    success: false,
                    message: 'Failed to render PDF',
                    error: error.message
                });
            }
        });
    });

    pdfRendererServer.on('error', (error) => {
        console.error('[PDF_RENDERER] Server failed to start', error.message);
    });

    pdfRendererServer.listen(PDF_RENDERER_PORT, '127.0.0.1', () => {
        console.log(`[PDF_RENDERER] Listening on http://127.0.0.1:${PDF_RENDERER_PORT}`);
    });

    return pdfRendererServer;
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
ipcMain.handle('kiosk:generate-sanction-letter-pdf', async (_event, params = {}) => {
    const viewUrl = String(params.viewUrl || '').trim();
    const html = String(params.html || '').trim();
    const fileName = String(params.fileName || 'sanction-letter.pdf').trim() || 'sanction-letter.pdf';

    if (!viewUrl && !html) {
        return { ok: false, reason: 'view-url-or-html-required' };
    }

    const pdfWindow = new BrowserWindow({
        show: false,
        width: 794,
        height: 1123,
        useContentSize: true,
        backgroundColor: '#ffffff',
        webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true
        }
    });

    try {
        if (viewUrl) {
            await pdfWindow.loadURL(viewUrl);
        } else {
            const htmlDocument = html.startsWith('<!doctype') ? html : `<!doctype html><html><head><meta charset="utf-8"></head><body>${html}</body></html>`;
            await pdfWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(htmlDocument)}`);
        }

        try {
            await pdfWindow.webContents.setZoomFactor(1);
        } catch (_error) {
            // Best effort only.
        }

        try {
            await pdfWindow.webContents.executeJavaScript(
                `Promise.all([
                    document.fonts ? document.fonts.ready.catch(() => null) : Promise.resolve(null),
                    Promise.all(Array.from(document.images || []).map((img) => {
                        if (img.complete) return Promise.resolve();
                        return new Promise((resolve) => {
                            img.addEventListener('load', resolve, { once: true });
                            img.addEventListener('error', resolve, { once: true });
                        });
                    }))
                ]).then(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))`,
                true
            );
        } catch (_error) {
            // Fonts and images are best-effort only for PDF generation.
        }

        const pdfBuffer = await pdfWindow.webContents.printToPDF({
            printBackground: true,
            preferCSSPageSize: true,
            pageSize: 'A4',
            landscape: false,
            displayHeaderFooter: false,
            marginsType: 0,
            scaleFactor: 1
        });

        return {
            ok: true,
            fileName,
            pdfBase64: pdfBuffer.toString('base64')
        };
    } catch (error) {
        return {
            ok: false,
            reason: error?.message || 'failed-to-render-pdf'
        };
    } finally {
        if (!pdfWindow.isDestroyed()) {
            pdfWindow.close();
        }
    }
});

app.whenReady().then(() => {
    startPdfRendererServer();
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

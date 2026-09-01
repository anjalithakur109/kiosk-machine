const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer-core');
const { createEmailService } = require('/Users/ravi/Library/Mobile Documents/com~apple~CloudDocs/projects/kiosk/kiosk-frontend/backend/services/emailService.js');

// Setup minimal env for emailService
const env = process.env;
const emailService = createEmailService({
  env,
  fs,
  uploadDir: '/tmp',
  getConfiguredPublicBaseUrl: () => 'http://localhost'
});

async function renderPdfBufferFromChrome(htmlDocument) {
    const chromePaths = [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Chromium.app/Contents/MacOS/Chromium',
        '/usr/bin/google-chrome',
        '/usr/bin/chromium-browser',
        '/usr/bin/chromium'
    ];
    let executablePath = null;
    for (const p of chromePaths) {
        try { await fs.promises.access(p); executablePath = p; break; } catch (_) {}
    }
    if (!executablePath) throw new Error('No Chrome/Chromium found for PDF rendering');

    const browser = await puppeteer.launch({
        executablePath,
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu']
    });
    try {
        const page = await browser.newPage();
        await page.setContent(htmlDocument, { waitUntil: 'domcontentloaded', timeout: 30000 });
        try { await page.evaluateHandle('document.fonts.ready'); } catch (_) {}
        await new Promise(r => setTimeout(r, 800));
        return await page.pdf({ format: 'A4', printBackground: true, margin: { top: 0, right: 0, bottom: 0, left: 0 } });
    } finally {
        await browser.close();
    }
}

function replaceAllText(html, search, replacement) {
  return String(html || '').split(String(search)).join(String(replacement));
}

function escapeHtml(unsafe) {
    return (unsafe || '').toString()
         .replace(/&/g, "&amp;")
         .replace(/</g, "&lt;")
         .replace(/>/g, "&gt;")
         .replace(/"/g, "&quot;")
         .replace(/'/g, "&#039;");
}

async function main() {
    require('/Users/ravi/Library/Mobile Documents/com~apple~CloudDocs/projects/kiosk/kiosk-frontend/backend/loadEnv.js').loadEnv();
    
    const templatePath = '/Users/ravi/Library/Mobile Documents/com~apple~CloudDocs/projects/kiosk/kiosk-frontend/backend/templates/noc_letter.html';
    let html = fs.readFileSync(templatePath, 'utf8');
    
    const d = new Date();
    const dateStr = d.toLocaleDateString('en-IN', { day: '2-digit', month: '2-digit', year: 'numeric' });
    
    html = replaceAllText(html, '{{DATE}}', dateStr);
    html = replaceAllText(html, '{{CUSTOMER_NAME}}', escapeHtml('PRABHU KUMAR SINGH'));
    html = replaceAllText(html, '{{ADDRESS}}', escapeHtml('S/O AYODHYA PRASAD SINGH KHARAUNI KHARAUNI BIHIYA KHARAUNI BHOJPUR BIHAR 802154'));
    html = replaceAllText(html, '{{LOAN_ID}}', escapeHtml('FC202608240742372736'));
    html = replaceAllText(html, '{{REPAYMENT_DATE}}', escapeHtml('05/08/2026'));
    html = replaceAllText(html, '{{SIGNATURE_IMAGE}}', ''); // We'll just rely on the text for this test
    
    console.log('Generating PDF...');
    const pdfBuffer = await renderPdfBufferFromChrome(html);
    
    console.log('Sending email...');
    await emailService.sendNocEmail('ravi@fintechcloud.com', 'FC202608240742372736', pdfBuffer);
    
    console.log('NOC Email successfully sent to ravi@fintechcloud.com');
}

main().catch(console.error);

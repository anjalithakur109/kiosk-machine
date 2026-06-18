require('dotenv').config({ path: 'backend/.env' });
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function normalizePem(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  return text.includes('\\n') ? text.replace(/\\n/g, '\n') : text;
}

const privateKeyPem = normalizePem(process.env.IDFC_JWT_PRIVATE_KEY_PEM);
const publicKeyPem = fs.readFileSync('backend/certs/idfc_public.pem', 'utf8');

try {
  const signer = crypto.createSign('RSA-SHA256');
  signer.update('test data');
  const signature = signer.sign(privateKeyPem);

  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update('test data');
  const isValid = verifier.verify(publicKeyPem, signature);

  console.log('Signature is valid:', isValid);
} catch (e) {
  console.error('Error signing/verifying:', e);
}

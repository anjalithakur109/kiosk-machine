const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

console.log("Generating new RSA 2048 key pair...");

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: {
    type: 'spki',
    format: 'pem'
  },
  privateKeyEncoding: {
    type: 'pkcs8',
    format: 'pem'
  }
});

const envPath = path.join(__dirname, '..', '.env');
let envContent = fs.readFileSync(envPath, 'utf8');

const privateKeySingleLine = privateKey.replace(/\n/g, '\\n');

// Replace the existing private key
envContent = envContent.replace(
  /IDFC_JWT_PRIVATE_KEY_PEM=.*(\n|$)/g,
  `IDFC_JWT_PRIVATE_KEY_PEM=${privateKeySingleLine}\n`
);

// Clear the old KID so they know they have to update it
envContent = envContent.replace(
  /IDFC_KID=.*(\n|$)/g,
  `IDFC_KID=\n`
);

fs.writeFileSync(envPath, envContent);

const pubKeyPath = path.join(__dirname, '..', 'certs', 'idfc_public.pem');
fs.writeFileSync(pubKeyPath, publicKey);

console.log("\n--- NEW PUBLIC KEY ---");
console.log(publicKey);
console.log("----------------------\n");
console.log("Keys generated successfully and .env updated!");

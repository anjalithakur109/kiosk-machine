const crypto = require('crypto');
const truncatedKey = "-----BEGIN PRIVATE KEY-----\nMIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQD23QPVWODrnSyA\n9XTJ+WzraVLjpPg4eTY5+6+0cwIlOzFyhbUQP2LrZJM>";
try {
  const signer = crypto.createSign('RSA-SHA256');
  signer.update('test');
  signer.sign(truncatedKey);
  console.log('Success!');
} catch(e) {
  console.error('Error:', e.message);
}
